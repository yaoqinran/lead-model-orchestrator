import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

const [cli, primary, lmo, repeated = '1', gap = '25000', samplePath] = process.argv.slice(2)
const repeat = Number(repeated)
const intervalMs = Number(gap)
if (!cli || !primary || !lmo || !Number.isInteger(repeat) || repeat < 1 || !Number.isFinite(intervalMs) || intervalMs < 0) {
  console.error('Usage: node bench/pilot.mjs <dsh bin.js> <primary patch> <LMO patch> [repeats] [interval ms] [samples.json]')
  process.exit(2)
}
const samples = JSON.parse(await readFile(samplePath ?? new URL('./samples.json', import.meta.url), 'utf8'))
const modes = { primary: resolve(primary), lmo: resolve(lmo) }
const results = []

async function run(mode, sample) {
  const launched = performance.now()
  let started, firstTokenMs, elapsedMs, totalTokens = 0, metered = false, rateLimits = 0, answer, finished
  let workerDispatches = 0
  const child = spawn(process.execPath, [resolve(cli), '--patch', modes[mode], '--profile', 'headless', '--json', sample.prompt], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], signal: AbortSignal.timeout(180_000),
  })
  const exit = new Promise(resolve => {
    child.on('error', () => resolve(-1))
    child.on('close', resolve)
  })
  const output = createInterface({ input: child.stdout })
  const errors = createInterface({ input: child.stderr })
  errors.on('line', line => { if (/\b429\b|\bRATE_LIMIT\b/.test(line)) rateLimits++ })
  for await (const line of output) {
    let event
    try { event = JSON.parse(line) } catch { continue }
    const now = performance.now()
    if (event.phase === 'turn_start') started = now
    if (event.type === 'text' && event.text.trim() && firstTokenMs === undefined) firstTokenMs = now - (started ?? launched)
    if (event.phase === 'step_end' && Number.isFinite(event.usage?.totalTokens)) {
      metered = true
      totalTokens += event.usage.totalTokens
    }
    if (event.phase === 'turn_end') elapsedMs = now - (started ?? launched)
    if (event.type === 'final') {
      answer = event.text
      finished = event.reason?.kind === 'completed'
    }
    if (event.type === 'tool_call' && event.tool === 'lmo_dispatch') workerDispatches++
    if (/\b429\b|\bRATE_LIMIT\b/.test(JSON.stringify(event.error ?? event.reason ?? null))) rateLimits++
  }
  const code = await exit
  const normalized = answer?.replace(/[\s`]/g, '').replaceAll('，', ',')
  return { mode, sample: sample.id, accepted: code === 0 && finished && normalized === sample.expected,
    firstTokenMs: firstTokenMs === undefined ? null : Math.round(firstTokenMs),
    elapsedMs: Math.round(elapsedMs ?? (performance.now() - (started ?? launched))),
    primaryTokens: metered ? totalTokens : null, rateLimitEvents: rateLimits, workerDispatches }
}

let lastStart = -Infinity
for (let pass = 0; pass < repeat; pass++) {
  for (const [index, sample] of samples.entries()) {
    const order = (index + pass) % 2 ? ['lmo', 'primary'] : ['primary', 'lmo']
    for (const mode of order) {
      await delay(Math.max(0, intervalMs - (performance.now() - lastStart)))
      lastStart = performance.now()
      const result = await run(mode, sample)
      results.push(result)
      process.stderr.write(JSON.stringify(result) + '\n')
    }
  }
}
function percentile(values, p) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
  return sorted[Math.ceil(sorted.length * p) - 1] ?? null
}
const summary = Object.fromEntries(Object.keys(modes).map(mode => {
  const rows = results.filter(row => row.mode === mode)
  const accepted = rows.filter(row => row.accepted)
  const primaryTokens = rows.some(row => row.primaryTokens === null) ? null : rows.reduce((sum, row) => sum + row.primaryTokens, 0)
  return [mode, { attempted: rows.length, accepted: accepted.length,
    firstTokenP95Ms: percentile(accepted.map(row => row.firstTokenMs), .95),
    deliveryP95Ms: percentile(accepted.map(row => row.elapsedMs), .95),
    primaryTokens, primaryTokensPerAccepted: primaryTokens === null || !accepted.length ? null : primaryTokens / accepted.length,
    rateLimitEvents: rows.reduce((sum, row) => sum + row.rateLimitEvents, 0) }]
}))
const sampleDigest = createHash('sha256').update(JSON.stringify(samples)).digest('hex')
console.log(JSON.stringify({ intervalMs, repeat, sampleDigest, summary, results }, null, 2))
