import { CODE_TIMEOUT_MINUTES, MODEL_LABEL, PRIMARY_MAX_TOKENS, PROTOCOL } from './config.ts'
import type { ModelCallCount } from './model-activity.ts'
import type { ReportAudit } from './report-quality.ts'

const API = '/plugins/lmo/api'
const stroke = '0.5px solid var(--dsw-alias-border-l3, currentColor)'
const foreground = 'var(--dsw-alias-label-primary, inherit)'
const box = { border: stroke, borderRadius: 'var(--dsw-radius-lg, 12px)', padding: 12, margin: '8px 0' }
const flow = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }
const field = { boxSizing: 'border-box', maxWidth: '100%', minWidth: 0, minHeight: 32,
  background: 'var(--dsw-alias-bg-layer-1, transparent)', color: foreground, border: stroke,
  borderRadius: 'var(--dsw-radius-md, 8px)', padding: '4px 10px', font: 'inherit' }
const button = { ...field, background: 'transparent', minHeight: 36, padding: '0 12px', cursor: 'pointer' }
const accent = { ...button, background: 'var(--dsw-alias-button-primary-fill, #315da9)', borderColor: 'transparent',
  color: 'var(--dsw-alias-label-primary-foreground, #fff)', padding: '0 14px' }
const subtle = { color: 'var(--dsw-alias-label-secondary, inherit)', margin: '3px 0', fontSize: 12, lineHeight: '18px' }
const header = { ...flow, justifyContent: 'space-between' }
const section = { display: 'grid', gap: 10, minWidth: 0, margin: 0, padding: '12px 14px', border: 0,
  borderRadius: 'var(--dsw-radius-lg, 12px)', background: 'var(--dsw-alias-bg-module-platform, transparent)' }
const groupTitle = { fontSize: 14, fontWeight: 500 }
const modelLine = { ...flow, padding: '7px 0', borderBottom: stroke }

declare const window: Window & { __ModuleLoader__: { load(definition: object): void } }

window.__ModuleLoader__.load({
  id: '@local/dsh-lmo',
  factory(require: (key: string) => any) {
    const { createElement: h, useEffect, useState } = require('react')
    const zh = navigator.language.toLowerCase().startsWith('zh')
    const t = (chinese: string, english: string) => zh ? chinese : english
    const label: Record<string, string> = {
      queued: t('排队中', 'Queued'), running: t('执行中', 'Running'), retrying: t('正在重试', 'Retrying'),
      succeeded: t('已产出', 'Produced'), failed: t('失败', 'Failed'), cancelled: t('已取消', 'Cancelled'),
      expired: t('超时', 'Timed out'), interrupted: t('已中断', 'Interrupted'),
    }
    const phase: Record<string, string> = { review: t('等待主模型审查', 'Awaiting lead review'),
      applied: t('补丁已应用', 'Patch applied'), reverted: t('补丁已回退', 'Patch reverted'), takeover: t('主模型已接管', 'Lead takeover') }

    async function api(action: string, params: { call?: string; session?: string; turn?: number; data?: unknown; signal?: AbortSignal } = {}) {
      const query = new URLSearchParams({ action, ...(params.call ? { call: params.call } : {}),
        ...(params.session ? { session: params.session } : {}),
        ...(params.turn === undefined ? {} : { turn: String(params.turn) }) })
      const response = await fetch(`${API}?${query}`, {
        credentials: 'same-origin', cache: 'no-store', signal: params.signal,
        ...(params.data === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params.data) }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error ?? 'LMO_REQUEST_FAILED')
      return result
    }

    type LiveModel = { model: string; rate?: number; estimated: boolean }
    type ProgressFeed = { latest: LiveModel[]; listeners: Set<(models: LiveModel[]) => void>; abort: AbortController;
      timer?: ReturnType<typeof setTimeout> }
    const progressFeeds = new Map<string, ProgressFeed>()

    function watchModels(session: string, update: (models: LiveModel[]) => void) {
      const feed: ProgressFeed = progressFeeds.get(session) ?? { latest: [], listeners: new Set(), abort: new AbortController() }
      progressFeeds.set(session, feed)
      feed.listeners.add(update)
      update(feed.latest)
      const refresh = async () => {
        try {
          const result = await api('progress', { session, signal: feed.abort.signal })
          if (!feed.abort.signal.aborted) {
            feed.latest = result.models ?? []
            for (const listener of feed.listeners) listener(feed.latest)
          }
        } catch {}
        if (!feed.abort.signal.aborted) feed.timer = setTimeout(refresh, 1000)
      }
      if (feed.listeners.size === 1) void refresh()
      return () => {
        feed.listeners.delete(update)
        if (feed.listeners.size) return
        feed.abort.abort()
        clearTimeout(feed.timer)
        progressFeeds.delete(session)
      }
    }

    function useRunningModels({ sessionId, useSessionStatus }: any): LiveModel[] {
      const running = useSessionStatus((states: Map<string, { running?: boolean }>) => states.get(sessionId)?.running === true)
      const [current, setCurrent] = useState<{ session: string; models: LiveModel[] } | null>(null)
      useEffect(() => {
        setCurrent(null)
        if (running && sessionId) return watchModels(sessionId, models => setCurrent({ session: sessionId, models }))
      }, [sessionId, running])
      return running && current && current.session === sessionId ? current.models : []
    }

    const endpoint = (id: string) => ({ id, name: id, baseURL: '', protocol: PROTOCOL, key: '', found: [] })
    const modelRow = (endpoint: string, master = false) => ({ endpoint, id: '', contextWindow: 64_000, master })

    function Settings() {
      const [endpoints, setEndpoints] = useState([endpoint('internal')])
      const [models, setModels] = useState([modelRow('internal', true), modelRow('internal')])
      const [parallel, setParallel] = useState(2)
      const [adaptive, setAdaptive] = useState(true)
      const [autoRoute, setAutoRoute] = useState(true)
      const [codeTimeoutMinutes, setCodeTimeoutMinutes] = useState(CODE_TIMEOUT_MINUTES)
      const [primaryMaxTokens, setPrimaryMaxTokens] = useState(PRIMARY_MAX_TOKENS)
      const [knownKeys, setKnownKeys] = useState({})
      const [imports, setImports] = useState([])
      const [selectedImport, selectImport] = useState('')
      const [loading, setLoading] = useState(true)
      const [busy, setBusy] = useState('')
      const [message, setMessage] = useState('')
      const [error, setError] = useState('')

      useEffect(() => {
        const active = new AbortController()
        api('settings', { signal: active.signal }).then(view => {
          setImports(view.imports ?? [])
          selectImport(view.imports?.find((item: any) => item.id === 'local-model')?.id ?? view.imports?.[0]?.id ?? '')
          if (view.pool) {
            setEndpoints(view.pool.endpoints.map((value: any) => ({ ...value, key: '', found: [] })))
            setModels([{ ...view.pool.primary, master: true }, ...view.pool.workers.map((row: any) => ({ ...row, master: false }))])
            setParallel(view.pool.parallel)
            setAdaptive(view.pool.adaptive !== false)
            setAutoRoute(view.pool.autoRoute !== false)
            setCodeTimeoutMinutes(view.pool.codeTimeoutMinutes ?? CODE_TIMEOUT_MINUTES)
            setPrimaryMaxTokens(view.pool.primaryMaxTokens ?? PRIMARY_MAX_TOKENS)
            setKnownKeys(Object.fromEntries(view.pool.endpoints.map((row: any) => [
              row.id, view.credentials[row.id] ? row.baseURL : null,
            ])))
          }
        }).catch(err => { if (!active.signal.aborted) setError(err.message) })
          .finally(() => { if (!active.signal.aborted) setLoading(false) })
        return () => active.abort()
      }, [])

      const editEndpoint = (id: string, patch: object) => setEndpoints((list: any[]) =>
        list.map(row => row.id === id ? { ...row, ...patch } : row))
      const editModel = (index: number, patch: object) => setModels((list: any[]) =>
        list.map((row, number) => number === index ? { ...row, ...patch } : row))
      const input = (caption: string, attrs: object) => h('label', { style: { display: 'grid', gap: 4, minWidth: 0 } },
        h('span', { style: subtle }, caption), h('input', { style: field, ...attrs }))
      const action = (caption: string, callback: () => void, disabled = false) =>
        h('button', { type: 'button', style: button, onClick: callback, disabled: disabled || !!busy || loading }, caption)
      const toggle = (title: string, hint: string, checked: boolean, update: (value: boolean) => void) =>
        h('label', { style: { ...header, flexWrap: 'nowrap', cursor: 'pointer' } },
          h('span', null, h('span', { style: groupTitle }, title), h('span', { style: { ...subtle, display: 'block' } }, hint)),
          h('input', { type: 'checkbox', role: 'switch', 'aria-label': title, checked,
            onChange: (e: any) => update(e.target.checked) }))

      function addExisting() {
        const source = imports.find((row: any) => row.id === selectedImport)
        if (!source) return
        const matching = endpoints.find((row: any) => row.provider === source.id)
          ?? endpoints.find((row: any) => !row.provider && !row.key && row.baseURL.replace(/\/$/, '') === source.baseURL
            && models.filter((model: any) => model.endpoint === row.id && model.id)
              .every((model: any) => source.models.some((item: any) => item.id === model.id)))
        const keep = endpoints.filter((row: any) => row.baseURL || row.key || models.some((model: any) => model.endpoint === row.id && model.id))
        if (!matching && keep.length >= 8) { setError(t('最多配置 8 个 API。', 'Up to eight APIs are supported.')); return }
        const linked = { ...endpoint(matching?.id ?? 'api-' + crypto.randomUUID().slice(0, 8)),
          provider: source.id, name: source.name, baseURL: source.baseURL }
        const retained = models.filter((row: any) => row.endpoint === linked.id
          ? source.models.some((item: any) => item.id === row.id)
          : row.id || keep.some((api: any) => api.id === row.endpoint))
          .map((row: any) => row.endpoint === linked.id
            ? { ...row, contextWindow: source.models.find((item: any) => item.id === row.id).contextWindow } : row)
        const added = source.models.filter((item: any) => !retained.some((row: any) => row.endpoint === linked.id && row.id === item.id))
          .slice(0, Math.max(0, 17 - retained.length))
          .map((row: any) => ({ ...modelRow(linked.id), id: row.id, contextWindow: row.contextWindow }))
        const next = [...retained, ...added]
        if (!next.some((row: any) => row.master) && next.length) next[0] = { ...next[0], master: true }
        setEndpoints(matching ? keep.map((row: any) => row.id === linked.id ? linked : row) : [...keep, linked])
        setModels(next)
        setError('')
        setMessage(t('已导入提供商。选择主模型，移除不需要的模型，再保存。', 'Provider imported. Choose the lead, remove unused models, then save.'))
      }
      async function discover(row: any) {
        setMessage(''); setError(''); setBusy(row.id)
        try {
          const { key, found: _found, ...endpoint } = row
          const response = await api('models', { data: { endpoint, key } })
          editEndpoint(row.id, { found: response.models })
          setMessage(t('已获取模型列表', 'Model catalog loaded') + ` (${response.models.length})`)
        } catch (err: any) { setError(err.message) } finally { setBusy('') }
      }
      async function save() {
        setMessage(''); setError(''); setBusy('save')
        try {
          const { master, ...primary } = models.find((row: any) => row.master) ?? {}
          const workers = models.filter((row: any) => !row.master).map(({ master, ...row }: any) => row)
          const keys = Object.fromEntries(endpoints.filter((row: any) => row.key).map((row: any) => [row.id, row.key]))
          const pool = { endpoints: endpoints.map(({ key, found, ...row }: any) => row), primary, workers, parallel,
            adaptive, autoRoute, codeTimeoutMinutes, primaryMaxTokens }
          const result = await api('save', { data: { pool, keys } })
          setKnownKeys(Object.fromEntries(result.pool.endpoints.map((row: any) => [row.id, row.baseURL])))
          setEndpoints((rows: any[]) => rows.map(row => ({ ...row, key: '' })))
          setMessage(t(`已保存。在聊天框的模型选择器里选择 ${MODEL_LABEL}。`,
            `Saved. Select ${MODEL_LABEL} in the conversation model picker.`))
        } catch (err: any) { setError(err.message) } finally { setBusy('') }
      }
      return h('details', { style: { ...box, margin: 0, borderRadius: 'var(--dsw-radius-xl, 16px)',
        padding: '12px 14px', background: 'var(--dsw-alias-settings-card-fill, transparent)', color: foreground,
        font: 'inherit', fontSize: 14, lineHeight: '22px' }, 'aria-label': t('LMO 模型协作', 'LMO model collaboration') },
        h('summary', { style: { ...groupTitle, cursor: 'pointer' } }, t('LMO · 模型协作', 'LMO · Model collaboration')),
        h('div', { style: { display: 'grid', gap: 10, marginTop: 12 } },
          h('div', { style: section },
            h('div', { style: groupTitle }, t('导入已有提供商', 'Import a provider')),
            h('div', { style: flow },
              h('select', { 'aria-label': t('现有提供商', 'Existing provider'), style: { ...field, flex: '1 1 240px' },
                value: selectedImport, disabled: loading || !imports.length,
                onChange: (event: any) => selectImport(event.target.value) },
                !imports.length && h('option', { value: '' }, t('暂无可导入的 Chat Completions 提供商', 'No compatible Chat Completions providers')),
                ...imports.map((source: any) => h('option', { key: source.id, value: source.id },
                  `${source.name}${source.name === source.id ? '' : ` (${source.id})`} · ${source.models.length} ${t('个模型', 'models')}`))),
              action(t('导入模型', 'Import models'), addExisting, !selectedImport))),
          ...endpoints.map((row: any) => h('fieldset', { key: row.id, style: section },
            h('legend', { style: { ...groupTitle, padding: '0 4px' } }, row.name || row.id),
            row.provider ? h('div', { style: header },
              h('span', { style: subtle }, imports.find((source: any) => source.id === row.provider && source.baseURL === row.baseURL)?.configured
                ? t('使用 Harness 凭据', 'Using Harness credential')
                : t('检查来源和凭据；地址有变更时请重新导入。', 'Check the source and credential; re-import after an address change.')),
              action(t('移除提供商', 'Remove provider'), () => {
                setEndpoints((list: any[]) => list.filter(value => value.id !== row.id))
                const remaining = models.filter((model: any) => model.endpoint !== row.id)
                if (remaining.length && !remaining.some((model: any) => model.master)) remaining[0] = { ...remaining[0], master: true }
                setModels(remaining)
              })) : h('div', null, h('div', { style: flow },
              input(t('名称', 'Name'), { value: row.name, onChange: (e: any) => editEndpoint(row.id, { name: e.target.value }) }),
              input(t('API 地址', 'API URL'), { value: row.baseURL, size: 40, placeholder: 'http://gateway:4000/v1',
                onChange: (e: any) => editEndpoint(row.id, { baseURL: e.target.value, found: [], key: '' }) }),
              h('label', null, t('API 协议 ', 'API protocol '),
                h('select', { style: field, value: PROTOCOL, onChange: () => {} },
                  h('option', { value: PROTOCOL }, 'OpenAI Chat Completions'))),
              input(t('API 密钥', 'API key'), { type: 'password', value: row.key, autoComplete: 'new-password',
                placeholder: knownKeys[row.id] === row.baseURL ? t('已保存', 'Saved') : '',
                onChange: (e: any) => editEndpoint(row.id, { key: e.target.value }) })),
            h('div', { style: flow },
              action(t('获取模型', 'Get models'), () => void discover(row), !row.baseURL),
              action(t('删除 API', 'Remove API'), () => setEndpoints((list: any[]) => list.filter(value => value.id !== row.id)),
                endpoints.length < 2 || models.some((model: any) => model.endpoint === row.id)))))),
          action(t('手动添加 API', 'Add API manually'), () => setEndpoints((list: any[]) => [...list, endpoint('api-' + crypto.randomUUID().slice(0, 8))]),
            endpoints.length >= 8),
          h('div', { style: section },
            h('div', { style: groupTitle }, t('主次模型', 'Model roles')),
            h('p', { style: subtle }, t('选一个主模型。其余保留的模型作为次模型。', 'Select one lead. The other retained models are workers.')),
            ...models.map((row: any, index: number) => h('div', { key: index, style: modelLine },
              h('label', null, h('input', { type: 'radio', name: 'lmo-primary', checked: row.master,
                'aria-label': `${t('设为主模型', 'Set as lead')} ${row.id}`,
                onChange: () => setModels((list: any[]) => list.map((value, number) => ({ ...value, master: number === index }))) }),
                row.master ? t('主模型', 'Lead') : t('次模型', 'Worker')),
              endpoints.length > 1 && h('select', { 'aria-label': t('API', 'Endpoint'), style: field, value: row.endpoint,
                onChange: (e: any) => editModel(index, { endpoint: e.target.value, id: '' }) },
                ...endpoints.map((value: any) => h('option', { key: value.id, value: value.id }, value.name))),
              endpoints.find((item: any) => item.id === row.endpoint)?.provider
                ? h('select', { style: { ...field, flex: '1 1 150px' }, value: row.id, 'aria-label': t('模型 ID', 'Model ID'),
                  onChange: (event: any) => {
                    const found = imports.find((source: any) => source.id === endpoints.find((item: any) => item.id === row.endpoint)?.provider)
                      ?.models.find((item: any) => item.id === event.target.value)
                    editModel(index, { id: event.target.value, ...(found && { contextWindow: found.contextWindow }) })
                  } },
                  h('option', { value: '' }, t('选择模型', 'Choose model')),
                  ...(() => {
                    const provider = endpoints.find((item: any) => item.id === row.endpoint)?.provider
                    const catalog = imports.find((source: any) => source.id === provider)?.models ?? []
                    const options = catalog.some((item: any) => item.id === row.id) || !row.id ? catalog : [{ id: row.id, name: row.id }, ...catalog]
                    return options.map((item: any) => h('option', { key: item.id, value: item.id }, item.name))
                  })()) : input(t('模型 ID', 'Model ID'), { list: 'lmo-models-' + index, value: row.id,
                onChange: (e: any) => editModel(index, { id: e.target.value }) }),
              h('datalist', { id: 'lmo-models-' + index },
                ...(endpoints.find((value: any) => value.id === row.endpoint)?.found ?? [])
                  .map((id: string) => h('option', { key: id, value: id }))),
              endpoints.some((item: any) => item.id === row.endpoint && item.provider)
                ? h('span', { style: subtle }, `${Math.round(row.contextWindow / 1000)}K ${t('上下文', 'context')}`)
                : input(t('上下文', 'Context'), { type: 'number', min: 4096, value: row.contextWindow,
                  onChange: (e: any) => editModel(index, { contextWindow: Number(e.target.value) }) }),
              action(t('删除', 'Remove'), () => setModels((list: any[]) => list.filter((_, number) => number !== index)),
                models.length <= 2 || row.master))),
            action(t('添加模型', 'Add model'), () => setModels((list: any[]) => [...list, modelRow(endpoints[0].id, !list.length)]),
              models.length >= 17 || !endpoints.length)),
          h('div', { style: section },
            toggle(t('常规任务自动分流', 'Automatic routing'),
              t('适合的短任务交给次模型，结构清晰的报告先提炼再由主模型核对。',
                'Use the worker for routine tasks and extract report evidence before lead review.'), autoRoute, setAutoRoute),
            toggle(t('自适应调度', 'Adaptive scheduling'),
              t('按负载与限流情况调整次模型并发。', 'Adjust worker concurrency based on load and rate limits.'), adaptive, setAdaptive)),
          h('div', { style: header },
            input(t('次模型并发上限', 'Worker concurrency limit'), { type: 'number', min: 1, max: 4, value: parallel,
              onChange: (e: any) => setParallel(Number(e.target.value)) }),
            input(t('次模型代码任务最长时间（分钟）', 'Worker code task time limit (minutes)'),
              { type: 'number', min: 3, max: 60, step: 1, value: codeTimeoutMinutes,
                onChange: (e: any) => setCodeTimeoutMinutes(Number(e.target.value)) }),
            input(t('主模型单次输出上限（Token）', 'Primary output limit (tokens)'),
              { type: 'number', min: 1024, max: 32768, step: 1, value: primaryMaxTokens,
                onChange: (e: any) => setPrimaryMaxTokens(Number(e.target.value)) }),
            h('button', { type: 'button', style: accent, onClick: () => void save(),
              disabled: !!busy || loading || models.length < 2 || models.some((row: any) => !row.id)
                || !Number.isInteger(codeTimeoutMinutes) || codeTimeoutMinutes < 3 || codeTimeoutMinutes > 60
                || !Number.isInteger(primaryMaxTokens) || primaryMaxTokens < 1024 || primaryMaxTokens > 32768 },
              busy === 'save' ? t('检查连接中…', 'Checking connection…') : t('测试并保存', 'Test and save'))),
          message && h('p', { role: 'status' }, message),
          error && h('p', { role: 'alert' }, ({
            LMO_IMPORT_REFRESH_REQUIRED: t('提供商地址已变更或来源不可用。请重新导入。', 'The source moved or is unavailable. Import it again.'),
            LMO_IMPORT_MODEL_UNAVAILABLE: t('来源已移除此模型。请重新导入或选择其他模型。', 'The source removed this model. Import again or select another model.'),
            MISSING_CREDENTIAL: t('请先在提供商设置中配置 API 密钥。', 'Set the API key in the provider settings first.'),
          } as Record<string, string>)[error] ?? error)))
    }

    function ReportAuditDetails({ audit }: { audit: ReportAudit }) {
      if (!audit.evidence.length && !audit.claims.length) return null
      const matches = audit.evidence.filter(row => row.status !== 'missing').length
      const status = {
        matched: t('已匹配', 'Matched'),
        inconsistent: t('判据与原文不符', 'Criterion conflicts with the source'),
        corrected: t('本地已修正判据', 'Criterion corrected locally'),
        repaired: t('补写已匹配', 'Matched after repair'),
        missing: t('未找到对应判据', 'Criteria not found'),
      }
      return h('details', { style: { ...subtle, overflowWrap: 'anywhere' } },
        h('summary', { style: { cursor: 'pointer' } },
          t('本地验收检查', 'Local acceptance check'),
          audit.evidence.length ? ` · ${matches}/${audit.evidence.length}` : '',
          audit.claims.length ? ` · ${t('待核实表述', 'Claims to verify')} ${audit.claims.length}` : ''),
        audit.evidence.length ? h('ul', null, audit.evidence.map(row => h('li', { key: row.key },
          `${row.key} · ${t('模块', 'Module')} ${row.module} · ${row.source} · ${status[row.status]}`,
          row.reason ? h('div', null, row.reason) : null,
          row.excerpt ? h('div', null, row.excerpt) : null))) : null,
        audit.claims.length ? h('div', null,
          t('以下表述措辞较强，请对照原文核实。', 'Verify these strongly worded claims against the source.'),
          h('ul', null, audit.claims.map(claim => h('li', { key: claim }, claim)))) : null)
    }

    function TurnModel({ sessionId, turn }: any) {
      const [trace, setTrace] = useState<any>(null)
      const number = turn?.turn
      useEffect(() => {
        setTrace(null)
        if (!sessionId || !Number.isSafeInteger(number)) return
        const abort = new AbortController()
        let retry: ReturnType<typeof setTimeout> | undefined
        const load = async (remaining: number) => {
          try {
            const result = await api('turn', { session: sessionId, turn: number, signal: abort.signal })
            if (abort.signal.aborted) return
            if (result.trace) setTrace(result.trace)
            else if (remaining > 0) retry = setTimeout(() => void load(remaining - 1), 750)
          } catch {}
        }
        void load(4)
        return () => { abort.abort(); clearTimeout(retry) }
      }, [sessionId, number])
      if (!trace || trace.turn !== number) return null
      const attempt = trace.attempts?.findLast((row: any) => !['report-prep', 'report-hedge'].includes(row.phase))
      const hit = attempt?.usage?.cacheReadTokens
      const prompt = (attempt?.usage?.inputTokens ?? 0) + (hit ?? 0) + (attempt?.usage?.cacheWriteTokens ?? 0)
      const cache = hit === undefined ? t('缓存命中未上报', 'Cache hit unreported')
        : t('缓存命中', 'Cache hit') + ' ' + hit.toLocaleString() + '/' + prompt.toLocaleString()
      const reportStatus = ({
        LMO_REPORT_BODY_TIMEOUT: t('报告正文等待超时', 'Timed out waiting for report text'),
        LMO_REPORT_WORKER_COMPLETED: t('备用模型完成，主模型未复核', 'Completed by backup model without lead review'),
        LMO_REPORT_WORKER_PARTIAL: t('备用模型交付部分结果', 'Partial report from backup model'),
        LMO_REPORT_EVIDENCE_ONLY: t('报告未完成，已保留原始材料', 'Report incomplete, source material retained'),
      } as Record<string, string>)[trace.fallback]
      const remaining = trace.reportQuality?.remaining
      const qualityStatus = remaining > 0 ? ` · ${t('待完成验收项', 'Pending acceptance items')} ${remaining}` : ''
      const calls: ModelCallCount[] = trace.modelCalls ?? []
      if (calls.length) {
        const totalCalls = calls.reduce((sum, row) => sum + row.count, 0)
        const totalMs = calls.reduce((sum, row) => sum + (row.requestMs ?? NaN), 0)
        const percent = new Intl.NumberFormat(navigator.language, { style: 'percent', maximumFractionDigits: 1 })
        const speed = new Intl.NumberFormat(navigator.language, { minimumFractionDigits: 1, maximumFractionDigits: 1 })
        const share = calls.map(({ model, count, requestMs, averageRate, estimated }) => {
          const time = requestMs !== undefined && totalMs > 0 ? percent.format(requestMs / totalMs) : '—'
          const duration = requestMs === undefined ? '' : `, ${speed.format(requestMs / 1000)} s`
          const rate = averageRate === undefined ? '—' : (estimated ? '≈' : '') + speed.format(averageRate) + ' tok/s'
          return `${model} ${time} (${count}/${totalCalls}${duration}, ${t('平均', 'avg')} ${rate})`
        })
        return h('div', null, h('span', { style: subtle, 'aria-label': t('本轮模型耗时占比、次数和平均速率', 'Model time share, calls and average speed this turn'),
          title: t('按请求发出至结束的累计时间计算，并行请求分别计时。a/b 为该模型请求次数/总请求次数。≈ 表示速率估算，— 表示缺少数据。',
            'Time share uses dispatch-to-end time and counts concurrent requests separately. a/b is model calls / total calls. ≈ means estimated and — means unavailable.') },
          t('模型耗时占比', 'Model time share'), ' · ', share.join(' · '), ' · ', cache,
          reportStatus ? ' · ' + reportStatus : '', qualityStatus),
          trace.reportQuality?.audit ? h(ReportAuditDetails, { audit: trace.reportQuality.audit }) : null)
      }
      if (!attempt) return null
      const why: Record<string, string> = {
        NO_DIRECT_SLOT: t('次模型无可用路线', 'No eligible worker route'),
        RATE_LIMIT: t('次模型限流后切换', 'Switched after worker rate limit'),
        TIMEOUT: t('次模型超时后切换', 'Switched after worker timeout'),
        UPSTREAM: t('次模型服务异常后切换', 'Switched after worker service error'),
        TRANSPORT: t('次模型连接中断后切换', 'Switched after worker connection failure'),
        UNEXPECTED_TOOL: t('次模型返回工具请求后切换', 'Switched after unexpected worker tool request'),
      }
      const model = attempt.responseModel ?? attempt.requestedModel
      const workerModels = [...new Set<string>((trace.workers ?? [])
        .filter((worker: any) => worker.status === 'succeeded' && worker.model).map((worker: any) => worker.model))]
      const auxiliary = (trace.attempts ?? []).filter((row: any) => ['report-prep', 'report-hedge', 'direct'].includes(row.phase))
      const tried = [...new Set<string>([...auxiliary.filter((row: any) => row !== attempt)
        .map((row: any) => row.responseModel ?? row.requestedModel), ...(trace.workers ?? [])
        .filter((row: any) => row.attempt > 0 && row.model && row.status !== 'succeeded').map((row: any) => row.model)])]
        .filter(id => id !== trace.reportOutcome?.model && !workerModels.includes(id))
      return h('span', { style: subtle, 'aria-label': t('LMO 本轮模型', 'LMO turn model') },
        attempt.phase === 'direct' ? t('次模型直答', 'Worker direct') : t('主模型', 'Lead model'), ' · ',
        attempt.responseModel ? model : t('请求模型', 'Requested model') + ' ' + model,
        trace.reportOutcome?.model ? ' · ' + t('次模型提炼', 'Worker evidence') + ' ' + trace.reportOutcome.model : '',
        workerModels.length ? ' · ' + t('次模型参与', 'Worker participation') + ' ' + workerModels.join('、') : '',
        tried.length ? ' · ' + t('次模型尝试未采用', 'Worker attempted, result not used') + ' ' + tried.join('、') : '',
        attempt.phase !== 'direct' && !trace.reportOutcome?.model && !workerModels.length && !tried.length
          ? ' · ' + t('本轮未调用次模型', 'No worker called') : '',
        attempt.phase !== 'direct' && why[trace.fallback] ? ' · ' + why[trace.fallback] : '',
        attempt.error ? ' · ' + (attempt.error === 'CANCELLED' ? t('已取消', 'Cancelled') : t('已中断', 'Interrupted')) : '',
        ' · ', cache, reportStatus ? ' · ' + reportStatus : '', qualityStatus)
    }

    function RunningModels(props: any) {
      const models = [...new Set(useRunningModels(props).map(row => row.model))]
      if (!models.length) return null
      const names = models.join(' · ')
      return h('span', { style: subtle, title: names, 'aria-label': t('正在调用的模型', 'Models in use') }, names)
    }

    function LiveSpeed(props: any) {
      const models = useRunningModels(props)
      if (!models.length) return null
      const measurements = models.filter(row => typeof row.rate === 'number' && row.rate > 0)
      const rate = measurements.reduce((total, row) => total + (row.rate ?? 0), 0)
      const estimated = measurements.length < models.length || measurements.some(row => row.estimated)
      const reading = rate > 0 ? (estimated ? '≈' : '') + rate.toFixed(1) : '—'
      return h('span', { 'data-lmo-live-tps': true, style: { ...subtle, margin: 0, padding: '1px 8px',
        color: 'var(--dsw-alias-label-tertiary, inherit)', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums',
        fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
        lineHeight: 'calc(20px + var(--dsh-content-font-delta-secondary, 0px))' },
      title: t('活跃请求的即时输出速率，≈ 表示估算或仅收到部分模型的数据。',
        'Live output rate across active requests. ≈ indicates an estimate or partial measurements.') },
      h('style', null, '[data-composer-dock]:has([data-lmo-live-tps]) [data-composer-stat="activity"]{display:none}'),
      t('实时 ', 'Live '), reading, ' tok/s')
    }

    function Activity({ callId, phase: toolPhase }: any) {
      const [rows, setRows] = useState([])
      useEffect(() => {
        if (!callId || toolPhase === 'preparing') return
        const signal = new AbortController()
        let timer: ReturnType<typeof setTimeout>
        async function refresh() {
          let live = false
          try {
            const response = await api('activity', { call: callId, signal: signal.signal })
            if (signal.signal.aborted) return
            setRows(response.tasks)
            live = response.tasks.length === 0 || response.tasks.some((row: any) =>
              ['queued', 'running', 'retrying'].includes(row.status))
          } catch {
            // The conversation and normal tool result remain available while reconnecting.
          }
          if (!signal.signal.aborted) timer = setTimeout(refresh, live ? 650 : 4000)
        }
        void refresh()
        return () => { signal.abort(); clearTimeout(timer) }
      }, [callId, toolPhase])
      const count = rows.filter((row: any) => ['queued', 'running', 'retrying'].includes(row.status)).length
      return h('details', { style: box, 'aria-label': t('LMO 次模型活动', 'LMO worker activity') },
        h('summary', { 'aria-live': 'polite' }, 'LMO · ', t('次模型活动', 'Worker activity'),
          rows.length ? ` · ${rows.length - count}/${rows.length} ${t('已结束', 'settled')}` : ''),
        h('ul', { style: { margin: '6px 0', paddingInlineStart: 18 } },
          ...rows.map((row: any) => h('li', { key: row.id },
            row.title && h('div', null, row.title),
            h('strong', null, row.model || t('待分配', 'Awaiting assignment')),
            ` · ${label[row.status] ?? row.status}`,
            row.attempt ? ` · ${t('尝试', 'Attempt')} ${row.attempt}` : '',
            row.queueMs === undefined ? '' : ` · ${t('首次排队', 'Initial queue')} ${(row.queueMs / 1000).toFixed(1)} s`,
            row.parallelLimit === undefined ? '' : ` · ${t('并发上限', 'Concurrency limit')} ${row.parallelLimit}`,
            row.progressAt === undefined ? '' : ` · ${t('最近进展', 'Last progress')} ${new Date(row.progressAt).toLocaleTimeString()} `,
            row.progress === 'preparing' ? t('准备执行', 'Preparing')
              : row.progress === 'model' ? t('模型响应', 'Model response')
              : row.progress === 'file' ? t('完成文件操作', 'File operation finished') : '',
            row.elapsedMs === undefined ? '' : ` · ${(row.elapsedMs / 1000).toFixed(1)} s`,
            row.usage?.totalTokens === undefined ? '' : ` · ${row.usage.totalTokens.toLocaleString()} tok`,
            row.phase ? ' · ' + phase[row.phase] : '', row.error ? ' · ' + row.error : '',
            row.files?.length ? h('div', null, row.files.join(', ')) : null,
            row.rollbackId && row.phase === 'applied' ? h('div', { style: subtle },
              `${t('回退 ID', 'Rollback ID')} · ${row.rollbackId}`) : null))))
    }

    return {
      inject: ['slots'],
      apply(ctx: any) {
        ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
          name: 'settings.models.footer', id: 'lmo-settings', order: 30,
        }, Settings))
        ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail', id: 'lmo-turn-model',
        }, TurnModel))
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right', id: 'lmo-active-models',
        }, RunningModels))
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'lmo-live-speed', order: -1,
        }, LiveSpeed))
        ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
          name: 'tool.call.toolview', key: 'lmo_dispatch',
        }, Activity))
      },
    }
  },
})
