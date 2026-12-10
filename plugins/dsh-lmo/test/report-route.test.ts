import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { recoveryMessages, renderRecovery, reportInput, validateDraft, waitWithReportAssist, type ReportDraft } from '../src/report-route.ts'
import { applyReportRepair, auditReport, partialReport, reportChecks, unverifiedClaims } from '../src/report-quality.ts'

const source = `请整理以下三段独立的技术说明，输出最终汇总报告：

1. 模块 A（边缘采集）：负责多路帧对齐与时间戳打标，输入为原始字节流与硬件中断节拍，输出为统一时间基的数据包。已知异常：高负载下偶发微秒级抖动，需排查中断抢占与环形缓冲区满溢。
2. 模块 B（通信总线）：负责进程间和跨节点消息分发，支持共享内存和网络传输。已知异常：突发流量下接收队列短暂积压。
3. 模块 C（状态存储）：负责任务状态、执行记录和结果快照的持久化。已知异常：高频写入时偶发锁等待。

请按以下要求完成：逐模块提炼职责，再结合三者的交互关系给出整体稳定性改进优先级。`
const draft: ReportDraft = [
  { id: 'A', responsibilities: ['多路帧对齐与时间戳打标'], inputs: ['原始字节流与硬件中断节拍'],
    outputs: ['统一时间基的数据包'], knownIssues: ['高负载下偶发微秒级抖动'], investigation: ['中断抢占', '环形缓冲区满溢'] },
  { id: 'B', responsibilities: ['进程间和跨节点消息分发'], inputs: [], outputs: [],
    knownIssues: ['突发流量下接收队列短暂积压'], investigation: [] },
  { id: 'C', responsibilities: ['任务状态、执行记录和结果快照的持久化'], inputs: [], outputs: [],
    knownIssues: ['高频写入时偶发锁等待'], investigation: [] },
]

test('recognizes the original numbered report and reserves delayed assist for reports without explicit cross-analysis', () => {
  const report = reportInput(source)!
  assert.equal(report.upfront, true)
  assert.deepEqual(report.sections.map(row => row.id), ['A', 'B', 'C'])
  assert.equal(report.sections[2].source.includes('整体稳定性'), false)
  assert.equal(reportInput(source.replace('三段独立', '下面三段').replace('三者的交互关系', '资料'))?.upfront, false)
  assert.equal(reportInput(source.replace('输出最终汇总报告', '生成 Markdown 文件作为最终汇总报告')), undefined)
  assert.equal(reportInput('请整理份技术报告。'), undefined)
})

test('accepts source quotations and rejects omissions, invented quotes and promotion of investigation directions', () => {
  const report = reportInput(source)!
  assert.deepEqual(validateDraft(report, JSON.stringify(draft)), draft)
  assert.equal(validateDraft(report, JSON.stringify(draft.slice(1))), undefined)
  const fabricated = structuredClone(draft)
  fabricated[1].knownIssues = ['确认控制帧已丢失']
  assert.equal(validateDraft(report, JSON.stringify(fabricated)), undefined)
  const promoted = structuredClone(draft)
  promoted[0].knownIssues.push('环形缓冲区满溢')
  assert.equal(validateDraft(report, JSON.stringify(promoted)), undefined)
  const suffix = reportInput(source.replace('，需排查中断抢占与环形缓冲区满溢。', '。中断抢占与环形缓冲区满溢是待排查方向。'))!
  assert.deepEqual(validateDraft(suffix, JSON.stringify(draft)), draft)
  assert.equal(validateDraft(suffix, JSON.stringify(promoted)), undefined)
})

test('recovery keeps the original request and reports only complete structured output as a backup report', () => {
  const job = { report: reportInput(source)!, draft, deadline: 0 }
  assert.deepEqual(JSON.parse(recoveryMessages(job)[1].content), { original: source, moduleIds: ['A', 'B', 'C'], evidence: draft, acceptance: [] })
  const result = {
    modules: draft.map(({ id }) => ({ id, content: '说明该模块的职责、输入输出和已知风险。' })),
    interactions: '结合时间基和状态恢复说明模块之间的依赖关系。',
    priorities: '优先核对关键控制帧和断电恢复的正确性。',
    checks: '联调中记录时序、接收队列和锁等待指标。',
  }
  const report = renderRecovery(job, JSON.stringify(result))
  assert.match(report!, /未经 DeepSeek 复核/)
  assert.match(report!, /### 模块 C/)
  assert.match(report!, /## 联调排查建议/)
  assert.equal(renderRecovery(job, JSON.stringify({ ...result, modules: result.modules.slice(1) })), undefined)
  assert.equal(renderRecovery(job, JSON.stringify({ ...result, checks: '' })), undefined)
  const markdown = ['### 模块 A\n#### 核心职责\n对齐采集帧并记录统一时间戳。',
    '### 模块 B\n支持共享内存和网络传输，关注接收积压。',
    '### 模块 C\n记录任务状态并持久化结果快照。',
    '## 模块交互关系\n观察采集抖动是否传导到接收队列。',
    '## 整体稳定性改进优先级\n先验证控制帧完整性和恢复正确性。',
    '## 联调排查建议\n统一追踪标识，对比关键帧序号。'].join('\n\n')
  assert.ok(renderRecovery(job, markdown)?.endsWith(markdown))
  assert.equal(renderRecovery(job, markdown.replace('模块 B', '模块 D')), undefined)
  assert.match(renderRecovery(job)!, /以下保留原始材料/)
})

test('finds uncovered source requirements and accepts only verified repair blocks', () => {
  const report = reportInput(source.replace('支持共享内存和网络传输。', '支持共享内存和网络传输。要求断链重连后不丢失关键控制帧，且顺序号严格递增。')
    .replace('结果快照的持久化。', '结果快照的持久化。要求异常断电后可恢复，且避免脏数据覆盖。'))!
  assert.deepEqual(reportChecks(report).map(({ module }) => module), ['B', 'B', 'C', 'C'])
  const original = '## 联调排查建议\n1. 记录模块 C 在断电恢复前后的事务。支持：已确认事务全部恢复。否定：任一已确认事务缺失。'
  const { gaps, audit } = auditReport(report, original, false)
  assert.deepEqual(gaps.map(({ key }) => key), ['R1', 'R2', 'R4'])
  assert.deepEqual(audit.evidence.map(({ status }) => status), ['missing', 'missing', 'matched', 'missing'])
  assert.match(audit.evidence[2].excerpt!, /已确认事务全部恢复/)
  const repaired = applyReportRepair(gaps, [
    '### R1\n观测断链重连前后关键控制帧 ID。支持：无丢失。否定：存在缺失帧。',
    '### R2\n需要继续检查消息顺序号是否严格递增。',
    '### R3\n这部分已经覆盖，不应重复输出这里的内容。',
  ].join('\n\n'))
  assert.equal(repaired.filled.length, 1)
  assert.match(repaired.filled[0], /模块 B/)
  assert.match(repaired.evidence[0].excerpt, /关键控制帧 ID/)
  assert.deepEqual(repaired.missing.map(({ key }) => key), ['R2', 'R4'])
  const liveFormat = [
    '## 显式正确性要求与验收判据',
    '| 编号 | 要求 | 要观测什么 | 通过判据 | 否定/失败判据 |',
    '|---|---|---|---|---|',
    '| R1 | 断链重连后不丢失关键控制帧 | 对照发送和实收集合 | 所有关键帧都收到 | 存在缺帧 |',
    '| R2 | 顺序号严格递增 | 记录接收序号序列 | 实收序号无重复、无回退 | 重复或回退 |',
    '## 联调排查建议',
    '**建议 5：断电注入矩阵**',
    '- **观测**：在写中断电，记录重启后的恢复状态。',
    '- **支持假设**：出现半写记录或无法启动。',
    '- **否定假设**：每次均恢复到一致点。',
    '**建议 6：并发覆盖测试**',
    '- **观测**：记录最终值、版本号与冲突处理日志。',
    '- **支持假设**：旧值覆盖新值或更新丢失。',
    '- **否定假设**：最终值恒为最新合法版本。',
  ].join('\n')
  assert.deepEqual(auditReport(report, liveFormat, false).gaps, [])
  assert.match(auditReport(report, liveFormat, false).audit.evidence[0].excerpt!, /对照发送和实收集合/)
  assert.deepEqual(auditReport(report, liveFormat.replace('存在缺帧 |', '待定 |'), false).gaps.map(({ key }) => key), ['R1'])
})

test('flags strong claims locally but skips explicit source text and qualified statements', () => {
  const source = '网络是管理服务的唯一通道。'
  const body = [
    '网络是管理服务的唯一通道。',
    'B 是 A 与 C 之间的唯一通道。',
    'B 可能是数据的唯一来源（待验证）。',
    '用唯一标识匹配收发帧。',
    '\x60\x60\x60text\n输出测试值必然导致故障\n\x60\x60\x60',
  ].join('\n')
  assert.deepEqual(unverifiedClaims(source, body), ['B 是 A 与 C 之间的唯一通道'])
})

test('retains closed report sections when an interrupted stream ends in an unfinished module', () => {
  const input = reportInput(source)!
  const text = '### 模块 A\n对齐多个采集帧并记录统一时间戳。\n\n### 模块 B\n以下消息发送到'
  const partial = partialReport(input, text, true)
  assert.match(partial, /模块 A[\s\S]*统一时间戳/)
  assert.doesNotMatch(partial, /模块 B|以下消息发送到/)
  assert.equal(partialReport(input, '### 模块 A\n还未结束', true), '')
})

test('keeps nested acceptance sections together and corrects only unsupported sequence constraints', () => {
  const input = reportInput(source.replace('支持共享内存和网络传输。', '支持共享内存和网络传输。要求断链重连后不丢失关键控制帧，且顺序号严格递增。'))!
  const body = [
    '## 联调排查建议',
    '### 针对 R1：断链重连后不丢失关键控制帧',
    '* **观测内容**',
    '    1. 注入唯一标识。',
    '    2. 对照接收端记录。',
    '* **支持**：所有标识均被收到。',
    '* **否定**：有已发送的标识缺失。',
    '### 针对 R2：顺序号严格递增',
    '* **观测**：记录序号。',
    '* **通过**：$N_{i+1} = N_i + 1$，无跳变、无重复。',
    '* **失败**：出现回退或跳号。',
  ].join('\n')
  const { audit, gaps } = auditReport(input, body, false)
  assert.deepEqual(audit.evidence.map(row => row.status), ['matched', 'inconsistent'])
  assert.match(audit.evidence[1].excerpt!, /N_\{i\+1\}/)
  const repaired = applyReportRepair(gaps, '')
  assert.equal(repaired.filled.length, 0)
  assert.equal(repaired.missing.length, 0)
  assert.equal(repaired.evidence[0].status, 'corrected')
  assert.match(repaired.corrected[0], /每一项都大于上一项，允许跳号/)
  const consecutive = reportInput(input.text.replace('且顺序号严格递增。', '且顺序号严格递增且不得跳号。'))!
  assert.equal(auditReport(consecutive, body, false).gaps.length, 0)
})

async function collect<T>(iterator: AsyncGenerator<T, ReportDraft | undefined>) {
  const chunks: T[] = []
  while (true) {
    const next = await iterator.next()
    if (next.done) return { chunks, draft: next.value }
    chunks.push(next.value)
  }
}

test('a delayed complete draft can replace an acknowledgement before the report is emitted', async () => {
  let stopped = false
  const result = await collect(waitWithReportAssist(async function* (signal) {
    try {
      yield { type: 'reasoning-delta', text: 'preparing' }
      yield { type: 'text-delta', text: '我会先整理三段说明。' }
      await delay(100, undefined, { signal })
      yield { type: 'text-delta', text: '## Report' }
    } finally { stopped = signal.aborted }
  }, async signal => { signal.throwIfAborted(); return draft }, undefined, 5))
  assert.deepEqual(result, { chunks: [], draft })
  assert.equal(stopped, true)
})

test('substantive output keeps the original stream and cancels an already running auxiliary request', async () => {
  let started = false, stopped = false
  const result = await collect(waitWithReportAssist(async function* () {
    await delay(20)
    yield { type: 'text-delta', text: '## 模块 A' }
    yield { type: 'finish' }
  }, async signal => {
    started = true
    try { await delay(200, undefined, { signal }); return draft }
    catch { stopped = signal.aborted; return undefined }
  }, undefined, 5))
  assert.equal(started && stopped, true)
  assert.equal(result.draft, undefined)
  assert.deepEqual(result.chunks.map(row => row.type), ['text-delta', 'finish'])
})

test('missing auxiliary results do not restart the lead and cancellation terminates both streams', async () => {
  const result = await collect(waitWithReportAssist(async function* () {
    await delay(15)
    yield { type: 'text-delta', text: '# Original answer' }
  }, async () => undefined, undefined, 5))
  assert.deepEqual(result.chunks, [{ type: 'text-delta', text: '# Original answer' }])
  const cancel = new AbortController()
  let workerStopped = false
  const timer = setTimeout(() => cancel.abort(), 20)
  try {
    await assert.rejects(collect(waitWithReportAssist(async function* (signal) {
      await delay(200, undefined, { signal })
      yield { type: 'finish' }
    }, async signal => {
      try { await delay(200, undefined, { signal }); return draft }
      catch { workerStopped = signal.aborted; return undefined }
    }, cancel.signal, 5)), { name: 'AbortError' })
    assert.equal(workerStopped, true)
  } finally { clearTimeout(timer) }
})
