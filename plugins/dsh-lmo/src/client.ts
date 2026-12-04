import { CODE_TIMEOUT_MINUTES, PRIMARY_MAX_TOKENS, PROTOCOL } from './config.ts'

const API = '/plugins/lmo/api'
const box = { border: '1px solid var(--dsw-alias-border, #64748b66)', borderRadius: 10, padding: 12, margin: '8px 0' }
const flow = { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', margin: '6px 0' }
const field = { background: 'var(--dsw-alias-surface, transparent)', color: 'inherit', border: '1px solid #64748b88',
  borderRadius: 6, padding: '5px 8px', minWidth: 0 }
const button = { ...field, cursor: 'pointer' }
const accent = { ...button, background: 'var(--dsw-alias-primary, #315da9)', borderColor: 'transparent', color: '#fff',
  padding: '8px 14px', fontWeight: 600 }
const subtle = { opacity: 0.72, margin: '3px 0', fontSize: 12 }
const header = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }
const section = { ...box, borderRadius: 12, padding: 14 }
const modelLine = { ...flow, padding: '8px 0', borderBottom: '1px solid var(--dsw-alias-border, #64748b44)' }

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

    async function api(action: string, params: { call?: string; data?: unknown; signal?: AbortSignal } = {}) {
      const query = new URLSearchParams({ action, ...(params.call ? { call: params.call } : {}) })
      const response = await fetch(`${API}?${query}`, {
        credentials: 'same-origin', cache: 'no-store', signal: params.signal,
        ...(params.data === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params.data) }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error ?? 'LMO_REQUEST_FAILED')
      return result
    }

    const endpoint = (id: string) => ({ id, name: id, baseURL: '', protocol: PROTOCOL, key: '', found: [] })
    const modelRow = (endpoint: string, master = false) => ({ endpoint, id: '', contextWindow: 64_000, master })

    function Settings() {
      const [endpoints, setEndpoints] = useState([endpoint('internal')])
      const [models, setModels] = useState([modelRow('internal', true), modelRow('internal')])
      const [parallel, setParallel] = useState(2)
      const [adaptive, setAdaptive] = useState(true)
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
      const input = (caption: string, attrs: object) => h('label', { style: { display: 'grid', gap: 3 } },
        h('span', null, caption), h('input', { style: field, ...attrs }))
      const action = (caption: string, callback: () => void, disabled = false) =>
        h('button', { type: 'button', style: button, onClick: callback, disabled: disabled || !!busy || loading }, caption)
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
            adaptive, codeTimeoutMinutes, primaryMaxTokens }
          const result = await api('save', { data: { pool, keys } })
          setKnownKeys(Object.fromEntries(result.pool.endpoints.map((row: any) => [row.id, row.baseURL])))
          setEndpoints((rows: any[]) => rows.map(row => ({ ...row, key: '' })))
          setMessage(t('已保存。在聊天框的模型选择器里选择 LMO。', 'Saved. Select LMO in the conversation model picker.'))
        } catch (err: any) { setError(err.message) } finally { setBusy('') }
      }
      return h('details', { style: { ...section, padding: 16 }, 'aria-label': t('LMO 模型协作', 'LMO model collaboration') },
        h('summary', { style: { cursor: 'pointer', fontSize: 15, fontWeight: 650 } }, t('LMO · 模型协作', 'LMO · Model collaboration')),
        h('div', { style: { marginTop: 10 } },
          h('div', { style: { ...section, background: 'var(--dsw-alias-surface, #64748b12)' } },
            h('strong', null, t('导入已有提供商', 'Import a provider')),
            h('p', { style: subtle }, t('复用 Harness 里已有的 API、模型和凭据。', 'Reuse an API, model catalog and credential from Harness.')),
            h('div', { style: flow },
              h('select', { 'aria-label': t('现有提供商', 'Existing provider'), style: { ...field, flex: '1 1 240px' },
                value: selectedImport, disabled: loading || !imports.length,
                onChange: (event: any) => selectImport(event.target.value) },
                !imports.length && h('option', { value: '' }, t('暂无可导入的 Chat Completions 提供商', 'No compatible Chat Completions providers')),
                ...imports.map((source: any) => h('option', { key: source.id, value: source.id },
                  `${source.name}${source.name === source.id ? '' : ` (${source.id})`} · ${source.models.length} ${t('个模型', 'models')}`))),
              action(t('导入模型', 'Import models'), addExisting, !selectedImport))),
          ...endpoints.map((row: any) => h('fieldset', { key: row.id, style: section },
            h('legend', null, row.name || row.id),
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
            h('strong', null, t('主次模型', 'Model roles')),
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
          h('div', { style: header },
            input(t('次模型并发上限', 'Worker concurrency limit'), { type: 'number', min: 1, max: 4, value: parallel,
              onChange: (e: any) => setParallel(Number(e.target.value)) }),
            input(t('次模型代码任务最长时间（分钟）', 'Worker code task time limit (minutes)'),
              { type: 'number', min: 3, max: 60, step: 1, value: codeTimeoutMinutes,
                onChange: (e: any) => setCodeTimeoutMinutes(Number(e.target.value)) }),
            input(t('主模型单次输出上限（Token）', 'Primary output limit (tokens)'),
              { type: 'number', min: 1024, max: 32768, step: 1, value: primaryMaxTokens,
                onChange: (e: any) => setPrimaryMaxTokens(Number(e.target.value)) }),
            h('label', null, h('input', { type: 'checkbox', checked: adaptive,
              onChange: (e: any) => setAdaptive(e.target.checked) }), ' ', t('自适应调度', 'Adaptive scheduling')),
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
        ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
          name: 'tool.call.toolview', key: 'lmo_dispatch',
        }, Activity))
      },
    }
  },
})
