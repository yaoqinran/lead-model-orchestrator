import type { ReportInput } from './report-route.ts'

const chapterPatterns = {
  interactions: /交互关系|交互分析|interactions/i,
  priorities: /优先级|priorit(?:y|ies)/i,
  checks: /联调|integration checks/i,
}

const requirements = [
  /(?=.*(?:断链|断线|重连|reconnect))(?=.*(?:控制帧|关键帧|control frames?|critical frames?))(?=.*(?:丢失|丢弃|丢帧|漏帧|缺失|实收|loss|missing|丢包))/i,
  /(?=.*(?:顺序号|序列号|序号|sequence numbers?))(?=.*(?:严格递增|单调递增|回退|倒退|strictly increas))/i,
  /(?=.*(?:断电|掉电|power loss))(?=.*(?:恢复|回放|recover))/i,
  /脏数据覆盖|旧(?:值|版本|快照).*覆盖|陈旧写入覆盖|stale (?:data|write|version).*overwrit/i,
]

export type ReportCheck = { key: string; module: string; source: string; requiresConsecutive?: true }
export type ReportGap = { key: string; title: string; check?: ReportCheck; reason?: string }
export type ReportEvidence = ReportCheck & {
  status: 'matched' | 'missing' | 'inconsistent' | 'corrected' | 'repaired'; excerpt?: string; reason?: string
}
export type ReportAudit = { evidence: ReportEvidence[]; claims: string[]; localMs: number }

const excerpt = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 480)
const consecutive = /必须连续|(?<!不)要求连续|连续编号|不得跳号|不能跳号|无跳号|无跳变|increments? by (?:one|1)|no gaps/i

export function reportChecks(input: ReportInput): ReportCheck[] {
  const checks: ReportCheck[] = []
  for (const { id, source } of input.sections) {
    const clauses = [...source.matchAll(/(?:^|[。；;：:\n.]\s*|[，,]\s*)(?:要求|必须|须确保|应保证|must\s+|shall\s+)([^。；;\r\n]+)/gim)]
    const explicitlyConsecutive = clauses.some(([, clause]) => consecutive.test(clause))
    for (const [, clause] of clauses) {
      for (const item of clause.split(/[,，]\s*(?:且|并且|并)\s*/)) {
        const value = item.trim().replace(/[.。]+$/, '')
        if (value.length < 5 || checks.some(check => check.module === id && check.source === value)) continue
        checks.push({ key: 'R' + (checks.length + 1), module: id, source: value,
          ...(explicitlyConsecutive && requirements[1].test(value) ? { requiresConsecutive: true as const } : {}) })
      }
    }
  }
  return checks
}

export function markdownSections(text: string) {
  const headings = [...text.matchAll(/^(#{1,6})[\t ]+(.+)$/gm)]
  return headings.map((heading, index) => ({
    title: heading[2].trim(),
    body: text.slice(heading.index! + heading[0].length,
      headings.find((next, i) => i > index && next[1].length <= heading[1].length)?.index).trim(),
  })).filter(({ body }) => body.length >= 12)
}

function moduleId(title: string) {
  return /(?:模块|\bModule)\s*([a-z0-9]+)\b/i.exec(title)?.[1]?.toLowerCase()
}

export function reportChinese(input: ReportInput) { return /[\u3400-\u9fff]/u.test(input.text) }

function chapterGaps(input: ReportInput, sections: ReturnType<typeof markdownSections>): ReportGap[] {
  const zh = reportChinese(input)
  const modules = input.sections.filter(({ id }) => !sections.some(section => moduleId(section.title) === id.toLowerCase()))
    .map(({ id }, index) => ({ key: 'M' + (index + 1), title: (zh ? '模块 ' : 'Module ') + id }))
  const titles = zh ? ['模块交互关系', '整体稳定性改进优先级', '联调排查建议']
    : ['Module interactions', 'Stability priorities', 'Integration checks']
  return [...modules, ...Object.entries(chapterPatterns).flatMap(([key, pattern], index) =>
    sections.some(({ title }) => pattern.test(title)) ? [] : [{ key, title: titles[index] }])]
}

const observation = /观测|记录|对照|比较|测量|采集|observe|observation|record|measure|compare/i
const passes = /(?<!不)支持|(?<![不未])通过|(?<!不)满足|\bpass(?:es)?\b|\bsupports?\b/i
const fails = /否定|失败|未通过|不通过|\bfail(?:s|ure)?\b|reject|refute/i

function coversTopic(check: ReportCheck, text: string) {
  const pattern = requirements.find(pattern => pattern.test(check.source))
  const content = text.replace(/\s+/g, ' ')
  return pattern ? pattern.test(content) : content.replace(/ /g, '').includes(check.source.replace(/\s+/g, ''))
}

function coversCheck(check: ReportCheck, text: string) {
  return coversTopic(check, text) && observation.test(text) && passes.test(text) && fails.test(text)
}

function sequenceConflict(check: ReportCheck, text: string) {
  const increment = /[=＝](?:[\w{}\[\]\p{Script=Han}]+)\+1\b/u
  if (!requirements[1].test(check.source) || check.requiresConsecutive) return
  return text.split(/[\n。；;]+/).find(line => {
    if (/不要求连续|无需连续|允许跳号|跳号(?:本身)?(?:不构成|不属于|不判失败)|(?:need not|does not have to be) consecutive|gaps? (?:are|is) allowed/i.test(line)) return false
    const compact = line.replace(/[\s$\\]/g, '')
    return consecutive.test(line) || increment.test(compact)
      || fails.test(line) && /出现[^。；;]*(?:跳号|缺号|跳跃)|(?:fail|failure)[^.!?]*\bgaps?\b/i.test(line)
  })
}

function checkBlocks(body: string) {
  // A criterion's subheading and its nested observations belong to the same check.
  return body.split(/\n(?=(?:\d+[.)、][ \t]+|#{1,6}[ \t]+(?!观测|通过|支持|失败|否定|Observ|Pass|Fail)|(?:[-*][ \t]+)?\*\*(?:建议|检查|验收|check |test )))/i)
}

function acceptanceRows(text: string) {
  const rows: { subject: string; excerpt: string }[] = []
  const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim())
  let columns: number[] = []
  let requirementColumn = -1
  let inTable = false
  for (const line of text.split(/\r?\n/)) {
    if (!/^\s*\|/.test(line)) {
      inTable = false
      continue
    }
    const parts = cells(line)
    if (!inTable) {
      columns = [observation, passes, fails].map(pattern => parts.findIndex(part => pattern.test(part)))
      requirementColumn = parts.findIndex(part => /^(?:验收)?要求$|^验收项$|^requirement$|^criterion$/i.test(part))
      inTable = true
    } else if (new Set(columns).size === columns.length && columns.every(index => index >= 0)
      && columns.every(index => parts[index] && !/^[: -]+$|^(?:N\/?A|未明确|待定)$/i.test(parts[index]))) {
      rows.push({ subject: requirementColumn >= 0 ? parts[requirementColumn] ?? '' : parts.join(' '), excerpt: line })
    }
  }
  return rows
}

export function unverifiedClaims(source: string, text: string) {
  const original = source.replace(/[\s*\x60]/g, '')
  const absolute = /唯一(?:的)?(?:通道|路径|渠道|途径|来源|原因|解释)|必然(?:会)?导致|一定会导致|\b(?:the only (?:channel|path|source|cause)|inevitably causes?)\b/i
  const qualified = /待验证|假设|可能|未确认|尚未|并非唯一|并不必然|不一定|如果|\b(?:if|may|might|hypothesis|unverified|not the only)\b/i
  const claims = new Set<string>()
  for (const part of text.replace(/^\x60{3}[^\n]*\n[\s\S]*?^\x60{3}[^\n]*$/gm, '').split(/[\n。！？；;]+/)) {
    const claim = excerpt(part)
    if (absolute.test(claim) && !qualified.test(claim) && !original.includes(claim.replace(/[\s*\x60]/g, ''))) claims.add(claim)
    if (claims.size === 5) break
  }
  return [...claims]
}

export function auditReport(input: ReportInput, text: string, includeChapters: boolean) {
  const started = performance.now()
  const sections = markdownSections(text)
  const checks = sections.filter(({ title }) => chapterPatterns.checks.test(title))
    .flatMap(({ body }) => checkBlocks(body))
  const tableRows = acceptanceRows(text)
  const gaps = includeChapters ? chapterGaps(input, sections) : []
  const language = reportChinese(input) ? '模块 ' : 'Module '
  const evidence: ReportEvidence[] = reportChecks(input).map(check => {
    const covered = [...tableRows.filter(row => coversTopic(check, row.subject)).map(row => row.excerpt),
      ...checks.filter(block => coversCheck(check, block))]
    for (const block of covered) {
      const conflict = sequenceConflict(check, block)
      if (conflict) {
        const reason = language === '模块 '
          ? '原文只要求严格递增。应检查后一序号大于前一序号，跳号本身不构成失败。'
          : 'The source requires strict increase. Each value must exceed the previous one; a gap alone is not a failure.'
        gaps.push({ key: check.key, title: language + check.module + ' · ' + check.source, check, reason })
        return { ...check, status: 'inconsistent', excerpt: excerpt(conflict), reason }
      }
    }
    if (covered.length) return { ...check, status: 'matched', excerpt: excerpt(covered[0]) }
    gaps.push({ key: check.key, title: language + check.module + ' · ' + check.source, check })
    return { ...check, status: 'missing' }
  })
  const claims = unverifiedClaims(input.text, text)
  return { gaps, audit: { evidence, claims, localMs: performance.now() - started } }
}

export function reportRepairMessages(input: ReportInput, gaps: ReportGap[]) {
  return [{ role: 'system' as const, content:
    'Fill only the requested gaps in the language of the original input. Use one Markdown heading "### <key>" '
    + 'per gap, exactly matching its key. Do not repeat other sections. For acceptance checks explicitly give '
    + 'what to observe, which result supports or passes the requirement, and which result refutes or fails it. '
    + 'Strictly increasing numbers may have gaps unless the source explicitly requires consecutive numbers. '
    + 'Separate hypotheses from source facts. Rank confirmed correctness requirements ahead of unverified performance hypotheses.' },
  { role: 'user' as const, content: JSON.stringify({ original: input.text, gaps }) }]
}

export function applyReportRepair(gaps: ReportGap[], text: string) {
  const sections = markdownSections(text)
  const filled: string[] = []
  const corrected: string[] = []
  const evidence: { key: string; excerpt: string; status: 'corrected' | 'repaired' }[] = []
  const missing: ReportGap[] = []
  for (const gap of gaps) {
    if (gap.reason) {
      const body = /[\u3400-\u9fff]/u.test(gap.title)
        ? '> 本条替换正文中对应的验收判据。\n\n- 观测：按原文要求覆盖的消息流记录接收顺序号。\n'
          + '- 通过：每一项都大于上一项，允许跳号。\n- 失败：出现重复或回退。关键帧丢失应按控制帧完整性要求另行验证。'
        : '> This replaces the corresponding criterion in the report.\n\n- Observe: record received sequence numbers for the relevant stream.\n'
          + '- Pass: every number is greater than its predecessor; gaps are allowed.\n- Fail: a duplicate or a decrease. Verify missing control frames separately.';
      corrected.push('### ' + gap.title + '\n\n' + body)
      evidence.push({ key: gap.key, excerpt: excerpt(body), status: 'corrected' })
      continue
    }
    const body = sections.find(section => section.title === gap.key)?.body
    if (body && (!gap.check || coversCheck(gap.check, body) && !sequenceConflict(gap.check, body))) {
      filled.push('### ' + gap.title + '\n\n' + body)
      if (gap.check) evidence.push({ key: gap.key, excerpt: excerpt(body), status: 'repaired' })
    } else missing.push(gap)
  }
  return { filled, corrected, missing, evidence }
}

export function partialReport(input: ReportInput, text: string, interrupted = false) {
  const recognized = (title: string) => input.sections.some(({ id }) => moduleId(title) === id.toLowerCase())
    || Object.values(chapterPatterns).some(pattern => pattern.test(title))
  if (interrupted) {
    // The last report section has no following boundary, so it may have been cut mid-paragraph.
    const last = [...text.matchAll(/^#{1,6}[\t ]+(.+)$/gm)].findLast(heading => recognized(heading[1]))
    if (!last) return ''
    text = text.slice(0, last.index)
  }
  return markdownSections(text)
    .filter(({ title }) => recognized(title))
    .map(({ title, body }) => '### ' + title + '\n\n' + body).join('\n\n')
}
