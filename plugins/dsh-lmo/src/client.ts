import { PROTOCOL } from './config.ts'

const API = '/plugins/lmo/api'
const box = { border: '1px solid var(--dsw-alias-border, #64748b66)', borderRadius: 10, padding: 12, margin: '8px 0' }
const flow = { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', margin: '6px 0' }
const field = { background: 'var(--dsw-alias-surface, transparent)', color: 'inherit', border: '1px solid #64748b88',
  borderRadius: 6, padding: '5px 8px', minWidth: 0 }
const button = { ...field, cursor: 'pointer' }

declare const window: Window & { __ModuleLoader__: { load(definition: object): void } }

window.__ModuleLoader__.load({
  id: '@local/dsh-lmo',
  factory(require: (key: string) => any) {
    const { createElement: h, useEffect, useState } = require('react')
    const zh = navigator.language.toLowerCase().startsWith('zh')
    const t = (chinese: string, english: string) => zh ? chinese : english
    const label: Record<string, string> = {
      queued: t('排队中', 'Queued'), running: t('执行中', 'Running'), retrying: t('正在重试', 'Retrying'),
      succeeded: t('已完成', 'Completed'), failed: t('失败', 'Failed'), cancelled: t('已取消', 'Cancelled'),
      expired: t('超时', 'Timed out'), interrupted: t('已中断', 'Interrupted'),
    }
    const phase: Record<string, string> = { review: t('等待主模型审查', 'Awaiting lead review'),
      applied: t('补丁已应用', 'Patch applied'), takeover: t('主模型已接管', 'Lead takeover') }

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
      const [knownKeys, setKnownKeys] = useState({})
      const [loading, setLoading] = useState(true)
      const [busy, setBusy] = useState('')
      const [message, setMessage] = useState('')
      const [error, setError] = useState('')

      useEffect(() => {
        const active = new AbortController()
        api('settings', { signal: active.signal }).then(view => {
          if (view.pool) {
            setEndpoints(view.pool.endpoints.map((value: any) => ({ ...value, key: '', found: [] })))
            setModels([{ ...view.pool.primary, master: true }, ...view.pool.workers.map((row: any) => ({ ...row, master: false }))])
            setParallel(view.pool.parallel)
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
          const pool = { endpoints: endpoints.map(({ key, found, ...row }: any) => row), primary, workers, parallel }
          const result = await api('save', { data: { pool, keys } })
          setKnownKeys(Object.fromEntries(result.pool.endpoints.map((row: any) => [row.id, row.baseURL])))
          setEndpoints((rows: any[]) => rows.map(row => ({ ...row, key: '' })))
          setMessage(t('已保存。在聊天框的模型选择器里选择 LMO。', 'Saved. Select LMO in the conversation model picker.'))
        } catch (err: any) { setError(err.message) } finally { setBusy('') }
      }
      return h('details', { style: box },
        h('summary', null, 'LMO'),
        h('div', { style: { marginTop: 10 } },
          ...endpoints.map((row: any) => h('fieldset', { key: row.id, style: box },
            h('legend', null, row.name || row.id),
            h('div', { style: flow },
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
                endpoints.length < 2 || models.some((model: any) => model.endpoint === row.id))))),
          action(t('添加 API', 'Add API'), () => setEndpoints((list: any[]) => [...list, endpoint('api-' + crypto.randomUUID().slice(0, 8))]),
            endpoints.length >= 8),
          h('div', { style: box },
            ...models.map((row: any, index: number) => h('div', { key: index, style: flow },
              h('label', null, h('input', { type: 'radio', name: 'lmo-primary', checked: row.master,
                onChange: () => setModels((list: any[]) => list.map((value, number) => ({ ...value, master: number === index }))) }),
                t('主模型', 'Lead')),
              h('select', { 'aria-label': t('API', 'Endpoint'), style: field, value: row.endpoint,
                onChange: (e: any) => editModel(index, { endpoint: e.target.value, id: '' }) },
                ...endpoints.map((value: any) => h('option', { key: value.id, value: value.id }, value.name))),
              input(t('模型 ID', 'Model ID'), { list: 'lmo-models-' + index, value: row.id,
                onChange: (e: any) => editModel(index, { id: e.target.value }) }),
              h('datalist', { id: 'lmo-models-' + index },
                ...(endpoints.find((value: any) => value.id === row.endpoint)?.found ?? [])
                  .map((id: string) => h('option', { key: id, value: id }))),
              input(t('上下文', 'Context'), { type: 'number', min: 4096, value: row.contextWindow,
                onChange: (e: any) => editModel(index, { contextWindow: Number(e.target.value) }) }),
              action(t('删除', 'Remove'), () => setModels((list: any[]) => list.filter((_, number) => number !== index)),
                models.length <= 2 || row.master))),
            action(t('添加模型', 'Add model'), () => setModels((list: any[]) => [...list, modelRow(endpoints[0].id)]),
              models.length >= 17)),
          h('div', { style: flow },
            input(t('次模型并发', 'Worker concurrency'), { type: 'number', min: 1, max: 4, value: parallel,
              onChange: (e: any) => setParallel(Number(e.target.value)) }),
            action(busy === 'save' ? t('检查连接中…', 'Checking connection…') : t('测试并保存', 'Test and save'),
              () => void save(), models.some((row: any) => !row.id))),
          message && h('p', { role: 'status' }, message),
          error && h('p', { role: 'alert' }, error)))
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
            row.elapsedMs === undefined ? '' : ` · ${(row.elapsedMs / 1000).toFixed(1)} s`,
            row.phase ? ' · ' + phase[row.phase] : '', row.error ? ' · ' + row.error : '',
            row.files?.length ? h('div', null, row.files.join(', ')) : null))))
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
