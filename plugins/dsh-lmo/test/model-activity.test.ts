import assert from 'node:assert/strict'
import { test } from 'node:test'
import { usageFrom } from '../src/gateway.ts'
import { ModelActivity } from '../src/model-activity.ts'
import { eligibleTurnText } from '../src/direct-route.ts'

test('accepts a single unchanged user message alongside desktop host context', () => {
  const prompt = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '提取姓名：王明' }] }
  const hostRows = ['runtime-context', 'skill-catalog', 'time-context'].map(kind => ({ ...prompt, source: { kind } }))
  assert.equal(eligibleTurnText([prompt, ...hostRows], [{ ...prompt }, ...hostRows]), '提取姓名：王明')
  assert.equal(eligibleTurnText([prompt], [{ ...prompt, content: [{ type: 'text', text: 'other' }] }, ...hostRows]), undefined)
  assert.equal(eligibleTurnText([prompt], [prompt, { ...prompt, source: { kind: 'injected' } }]), undefined)
})

test('keeps unreported cache fields distinct from an explicit zero and uses disjoint token buckets', () => {
  assert.deepEqual(usageFrom({ prompt_tokens: 120, completion_tokens: 3 }),
    { inputTokens: 120, outputTokens: 3, totalTokens: 123 })
  assert.deepEqual(usageFrom({ prompt_tokens: 120, completion_tokens: 3, prompt_cache_hit_tokens: 0,
    prompt_cache_miss_tokens: 120 }), { inputTokens: 120, outputTokens: 3, cacheReadTokens: 0, totalTokens: 123 })
  assert.deepEqual(usageFrom({ prompt_tokens: 120, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 75 },
    prompt_cache_write_tokens: 10 }), { inputTokens: 35, outputTokens: 3, cacheReadTokens: 75, cacheWriteTokens: 10, totalTokens: 123 })
})

test('streams per-session rate with an estimate until the gateway provides cumulative counts', () => {
  let now = 0
  const activity = new ModelActivity(() => now)
  const lead = activity.begin('a', 'lead', 'deepseek')
  const worker = activity.begin('a', 'worker', 'qwen')
  const other = activity.begin('b', 'standalone', 'qwen')
  lead.dispatched()
  worker.dispatched()
  other.dispatched()
  lead.observe({ choices: [{ delta: { reasoning_content: '首次输出' } }] })
  worker.observe({ usage: { prompt_tokens: 100, completion_tokens: 0 } })
  now = 1000
  lead.observe({ model: 'deepseek-actual', choices: [{ delta: { content: '新增正文' } }] })
  worker.observe({ usage: { prompt_tokens: 100, completion_tokens: 10, cached_tokens: 20 } })
  assert.deepEqual(activity.forSession('a'), [
    { role: 'lead', model: 'deepseek-actual', rate: 4, estimated: true },
    { role: 'worker', model: 'qwen', rate: 10, estimated: false },
  ])
  assert.equal(activity.forSession('b')[0].rate, undefined)
  assert.equal(worker.end()?.cacheReadTokens, 20)
  now = 4200
  assert.equal(activity.forSession('a')[0].rate, undefined)
  lead.end()
  other.end()
  assert.deepEqual(activity.forSession('a'), [])
})

test('counts only dispatched requests, preserves retries, and groups by the gateway model', () => {
  let now = 0
  const activity = new ModelActivity(() => now)
  activity.startTurn('session', 4)
  const neverSent = activity.begin('session', 'worker', 'reserved')
  neverSent.end()
  const failed = activity.begin('session', 'lead', 'deepseek')
  failed.dispatched()
  failed.dispatched()
  now = 400
  failed.end()
  activity.startTurn('session', 4)
  const retry = activity.begin('session', 'lead', 'deepseek')
  retry.dispatched()
  retry.observe({ model: 'deepseek' })
  now = 1000
  retry.end()
  const worker = activity.begin('session', 'worker', 'qwen-route')
  worker.dispatched()
  worker.observe({ model: 'qwen' })
  now = 1600
  assert.deepEqual(activity.finishTurn('session', 3), [])
  assert.deepEqual(activity.finishTurn('session', 4), [
    { model: 'deepseek', count: 2, requestMs: 1000 }, { model: 'qwen', count: 1, requestMs: 600 },
  ])
  assert.deepEqual(activity.finishTurn('session', 4), [])
  worker.end()
})

test('weights per-model speed by output time and keeps unmeasurable requests in the call count', () => {
  let now = 0
  const activity = new ModelActivity(() => now)
  activity.startTurn('session', 5)
  function begin(role: 'lead' | 'worker', model: string) {
    const request = activity.begin('session', role, model)
    request.dispatched()
    return request
  }
  const output = { choices: [{ delta: { content: '测试内容' } }] }
  const lead = begin('lead', 'deepseek')
  const worker = begin('worker', 'qwen')
  begin('worker', 'empty').end()
  now = 10_000
  lead.observe(output)
  worker.observe(output)
  now = 11_000
  lead.observe(output)
  worker.observe(output)
  lead.observe({ usage: { completion_tokens: 30 } })
  lead.end()
  worker.end()
  const retry = begin('lead', 'deepseek')
  now = 20_000
  retry.observe(output)
  now = 23_000
  retry.observe(output)
  now = 24_000
  retry.observe({ usage: { completion_tokens: 50 } })
  retry.end()
  assert.deepEqual(activity.finishTurn('session', 5), [
    { model: 'deepseek', count: 2, requestMs: 24_000, averageRate: 20, estimated: false },
    { model: 'qwen', count: 1, requestMs: 11_000, averageRate: 8, estimated: true },
    { model: 'empty', count: 1, requestMs: 0 },
  ])
})
