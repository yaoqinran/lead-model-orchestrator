import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const categories = ['routine', 'reasoning', 'delegation']
const names = ['primary', 'lmo', 'auto']
const percentile = (values, p) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
  return sorted[Math.ceil(sorted.length * p) - 1] ?? null
}
const normal = text => text.replace(/[\s\p{Cf}]/gu, '').replaceAll(',', '，')
const sum = values => values.reduce((total, value) => total + (value ?? 0), 0)

export function summarize(rows, windowMs) {
  const accepted = rows.filter(row => row.accepted)
  const attempts = rows.flatMap(row => row.trace.attempts)
  const primaryAttempts = attempts.filter(row => ['primary', 'after-collect', 'after-report', 'final-resume'].includes(row.phase))
  const workers = rows.flatMap(row => row.trace.workers)
  const audits = rows.flatMap(row => row.trace.reportQuality?.audit ?? [])
  const evidence = audits.flatMap(audit => audit.evidence)
  return {
    attempted: rows.length, accepted: accepted.length,
    firstTextP95Ms: percentile(rows.map(row => row.firstTextMs), .95),
    firstSubstantiveP95Ms: percentile(rows.filter(row => Number.isFinite(row.trace.firstSubstantiveMs))
      .map(row => row.driverQueueMs + row.trace.firstSubstantiveMs), .95),
    deliveryP95Ms: percentile(accepted.map(row => row.elapsedMs), .95),
    acceptedPerMinute: accepted.length * 60_000 / Math.max(1, windowMs),
    deepSeekCalls: primaryAttempts.length,
    primaryFirstReasoningP95Ms: percentile(primaryAttempts.map(row => row.firstReasoningMs), .95),
    primaryReasoningToTextP95Ms: percentile(primaryAttempts
      .filter(row => Number.isFinite(row.firstReasoningMs) && row.firstTextMs >= row.firstReasoningMs)
      .map(row => row.firstTextMs - row.firstReasoningMs), .95),
    directCalls: attempts.filter(row => row.phase === 'direct').length,
    reportPrepCalls: attempts.filter(row => row.phase === 'report-prep').length,
    reportHedgeCalls: attempts.filter(row => row.phase === 'report-hedge').length,
    reportReviewCalls: attempts.filter(row => row.phase === 'after-report').length,
    reportRepairCalls: attempts.filter(row => row.phase === 'report-repair').length,
    reportAcceptanceCoverage: evidence.length ? evidence.filter(check => check.status !== 'missing').length / evidence.length : null,
    reportAcceptanceMatched: evidence.length
      ? evidence.filter(check => ['matched', 'corrected', 'repaired'].includes(check.status)).length / evidence.length : null,
    reportLocalCorrections: evidence.filter(check => check.status === 'corrected').length,
    reportLocalCheckP95Ms: percentile(audits.map(audit => audit.localMs), .95),
    rateLimits: attempts.filter(row => row.error === 'RATE_LIMIT').length + sum(workers.map(row => row.rateLimits)),
    timeouts: attempts.filter(row => row.error === 'TIMEOUT').length + sum(workers.map(row => row.timeouts)),
    primaryFirstStepP95Ms: percentile(rows.map(row => row.trace.attempts.find(attempt => attempt.phase === 'primary')?.elapsedMs), .95),
    primaryAfterCollectP95Ms: percentile(rows.flatMap(row => {
      const afterCollect = row.trace.attempts.filter(attempt => ['after-collect', 'after-report', 'final-resume'].includes(attempt.phase))
      return afterCollect.length ? [sum(afterCollect.map(attempt => attempt.elapsedMs))] : []
    }), .95),
    workerQueueP95Ms: percentile(workers.map(row => row.queueMs), .95),
    workerExecutionP95Ms: percentile(workers.map(row => row.executionMs), .95),
    workerBatchWallP95Ms: percentile(rows.flatMap(row => row.trace.batches.map(batch => batch.wallMs)), .95),
  }
}

async function readTrace(stateDirectory, session, turn) {
  const scope = createHash('sha256').update(session).digest('hex')
  const path = resolve(stateDirectory, 'turns', scope, String(turn) + '.json')
  for (let retry = 0; retry < 100; retry++) {
    try { return JSON.parse(await readFile(path, 'utf8')) }
    catch (error) {
      if (error.code !== 'ENOENT') throw error
      await delay(30)
    }
  }
  throw new Error('Missing LMO trace. Check mode.stateDirectory, plugin loading, and observeBaseline for primary.')
}

async function runCell(Harness, config, mode, samples, limit, intervalMs) {
  const { stateDirectory, ...options } = mode
  const harness = new Harness({ ...config, ...options })
  try {
    await harness.start()
    const started = performance.now()
    let next = 0
    const results = Array(samples.length)
    const run = async () => {
      while (next < samples.length) {
        const index = next++
        const sample = samples[index]
        const arrival = started + index * intervalMs
        const wait = arrival - performance.now()
        if (wait > 0) await delay(wait)
        const sessionId = 'lmo-bench-' + randomUUID()
        const launched = performance.now()
        const result = await harness.run(sample.prompt, { sessionId })
        const settled = performance.now()
        const turn = result.events.find(event => event.type === 'turn/start')?.data?.turn
        results[index] = { sample: sample.id, category: sample.category,
          accepted: result.finishReason === 'completed' && normal(result.finalResponse) === normal(sample.expected),
          elapsedMs: Math.max(0, settled - arrival), driverQueueMs: Math.max(0, launched - arrival),
          settled, sessionId: result.sessionId, turn: turn ?? 1 }
      }
    }
    const completed = Promise.all(Array.from({ length: Math.min(limit, samples.length) }, run))
    const timeout = AbortSignal.timeout(180_000 * Math.ceil(samples.length / limit) + samples.length * intervalMs)
    let onTimeout
    try {
      await Promise.race([completed, new Promise((_, reject) => {
        onTimeout = () => reject(new Error('Benchmark cell exceeded its time budget'))
        timeout.addEventListener('abort', onTimeout, { once: true })
      })])
    } finally {
      timeout.removeEventListener('abort', onTimeout)
    }
    const windowMs = Math.max(...results.map(row => row.settled)) - started
    const rows = []
    for (const { settled, sessionId, turn, ...row } of results) {
      const trace = await readTrace(stateDirectory, sessionId, turn)
      rows.push({ ...row, firstTextMs: trace.firstTextMs === undefined ? null : row.driverQueueMs + trace.firstTextMs, trace })
    }
    const groups = Object.fromEntries(categories.map(key =>
      [key, summarize(rows.filter(row => row.category === key), windowMs)]))
    const publicRows = rows.map(row => {
      const quality = row.trace.reportQuality
      if (!quality?.audit) return row
      const { audit, ...counts } = quality
      return { ...row, trace: { ...row.trace, reportQuality: { ...counts, localMs: audit.localMs } } }
    })
    return { windowMs, summary: summarize(rows, windowMs), categories: groups, results: publicRows }
  } finally {
    await harness.close()
  }
}

export async function benchmark(Harness, config, samples) {
  const { modes, repeat = 8, intervalMs = 250, levels = [1, 2, 4, 8], ...options } = config
  if (!Number.isSafeInteger(repeat) || repeat < 1 || !Number.isSafeInteger(intervalMs) || intervalMs < 0
    || !Array.isArray(levels) || !levels.length || levels.some(level => !Number.isSafeInteger(level) || level < 1)
    || names.some(name => typeof modes?.[name]?.stateDirectory !== 'string')
    || !Array.isArray(samples) || !samples.length || samples.some(row => !categories.includes(row.category)
      || [row.id, row.prompt, row.expected].some(value => typeof value !== 'string' || !value.length))) {
    throw new Error('Invalid benchmark config or sample list')
  }
  const workload = Array.from({ length: repeat }, () => samples).flat()
  const cells = {}
  for (const [index, level] of levels.entries()) {
    const byMode = {}
    for (const name of [...names.slice(index % names.length), ...names.slice(0, index % names.length)]) {
      process.stderr.write('Starting ' + name + ' at ' + level + ' concurrent sessions\n')
      byMode[name] = await runCell(Harness, options, modes[name], workload, level, intervalMs)
    }
    cells[level] = byMode
  }
  const trial = Object.fromEntries(levels.filter(level => level >= 4).map(level => {
    const { lmo, auto } = cells[level]
    const before = lmo.summary, after = auto.summary
    const qualityPassed = lmo.results.every((row, index) => !row.accepted || auto.results[index].accepted)
      && auto.results.every(row => row.category !== 'reasoning' || row.accepted)
    const p95Improvement = before.deliveryP95Ms && after.deliveryP95Ms !== null
      ? 1 - after.deliveryP95Ms / before.deliveryP95Ms : null
    const throughputImprovement = before.acceptedPerMinute > 0
      ? after.acceptedPerMinute / before.acceptedPerMinute - 1 : null
    const passed = qualityPassed && auto.categories.routine.directCalls > 0
      && ((p95Improvement >= .2 && throughputImprovement >= 0)
        || (throughputImprovement >= .2 && p95Improvement >= 0))
      && p95Improvement !== null && throughputImprovement !== null
    return [level, { qualityPassed, p95Improvement, throughputImprovement, passed }]
  }))
  return { intervalMs, repeat, levels, cells, trial }
}

async function main(configPath, samplePath = new URL('./concurrent-samples.json', import.meta.url)) {
  if (!configPath) throw new Error('Usage: node bench/concurrent.mjs <config.json> [samples.json]')
  const config = JSON.parse(await readFile(configPath, 'utf8'))
  const { sdkEntry, ...options } = config
  const dshBin = resolve(options.dshBin)
  const require = createRequire(dshBin)
  const sdk = sdkEntry ? resolve(sdkEntry) : require.resolve('@deepseek-ai/dsh-sdk-client')
  const { DeepSeekHarness } = await import(pathToFileURL(sdk).href)
  const samples = JSON.parse(await readFile(samplePath, 'utf8'))
  console.log(JSON.stringify(await benchmark(DeepSeekHarness, options, samples), null, 2))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv[2], process.argv[3])
}
