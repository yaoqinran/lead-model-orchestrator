import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const minRuns = 20
const parallelValid = value => Number.isInteger(value) && value >= 1 && value <= 4

function measuredSubset(report) {
  const rows = report.results?.filter(row => row.mode === 'lmo')
  if (!rows || rows.length < minRuns || rows.some(row => typeof row.sample !== 'string'
    || typeof row.accepted !== 'boolean'
    || ![row.primaryTokens, row.elapsedMs, row.rateLimitEvents].every(value => Number.isFinite(value) && value >= 0))) {
    throw new Error('Each policy needs at least 20 measured LMO runs with complete usage, latency and acceptance.')
  }
  return rows
}

const percentile95 = values => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.ceil(sorted.length * 0.95) - 1]
}

function summarize(rows, deliveryTimes) {
  const accepted = rows.filter(row => row.accepted).length
  if (!accepted) throw new Error('Report has no accepted deliveries.')
  return { runs: rows.length, accepted, deliveryP95Ms: percentile95(deliveryTimes),
    primaryTokensPerAccepted: rows.reduce((sum, row) => sum + row.primaryTokens, 0) / accepted,
    rateLimits: rows.reduce((sum, row) => sum + row.rateLimitEvents, 0) }
}

export function compareReports(baseline, candidate) {
  const base = measuredSubset(baseline)
  const trial = measuredSubset(candidate)
  if (base.length !== trial.length || baseline.intervalMs !== candidate.intervalMs
    || baseline.repeat !== candidate.repeat || baseline.sampleDigest !== candidate.sampleDigest
    || base.some((row, index) => row.sample !== trial[index].sample)) {
    throw new Error('Replays must use the same samples, order, repeat count and launch interval.')
  }
  const comparable = base.map((row, index) => row.accepted ? index : -1).filter(index => index >= 0)
  const control = summarize(base, comparable.map(index => base[index].elapsedMs))
  if (comparable.some(index => !trial[index].accepted)) return { eligible: false, reason: 'acceptance_regression', control }
  const result = summarize(trial, comparable.map(index => trial[index].elapsedMs))
  const eligible = result.primaryTokensPerAccepted < control.primaryTokensPerAccepted
    && result.deliveryP95Ms <= control.deliveryP95Ms && result.rateLimits <= control.rateLimits
  return { eligible, control, result }
}

async function main([current, baselinePath, ...replays]) {
  const parallel = Number(current)
  if (!parallelValid(parallel) || !baselinePath || !replays.length) {
    throw new Error('Usage: node bench/recommend.mjs <current cap> <baseline.json> <candidate-cap=pilot.json> [...]')
  }
  const load = async file => JSON.parse(await readFile(file, 'utf8'))
  const baseline = await load(baselinePath)
  const candidates = []
  for (const replay of replays) {
    const match = /^([1-4])=(.+)$/.exec(replay)
    if (!match || Number(match[1]) === parallel || candidates.some(row => row.parallel === Number(match[1]))) {
      throw new Error('Supply a unique tested concurrency cap between 1 and 4 for each candidate.')
    }
    candidates.push({ parallel: Number(match[1]), ...compareReports(baseline, await load(match[2])) })
  }
  const eligible = candidates.filter(row => row.eligible)
  if (!eligible.length) {
    console.log(JSON.stringify({ parallel, candidates, modelCalled: false }, null, 2))
    return
  }

  const { LMO_TUNER_BASE_URL: address, LMO_TUNER_MODEL: model, LMO_TUNER_API_KEY: key } = process.env
  if (!address || !model || !key) throw new Error('Configure LMO_TUNER_BASE_URL, LMO_TUNER_MODEL and LMO_TUNER_API_KEY locally.')
  const base = new URL(address)
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error('Invalid tuner base URL.')
  }
  const response = await fetch(base.href.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, max_tokens: 512, messages: [
      { role: 'system', content: 'Choose one tested concurrency cap, or keep the current cap if benefits are weak. '
        + 'Prioritize primary tokens per accepted delivery, then p95 and rate limits. Return only JSON with integer parallel and short string reason.' },
      { role: 'user', content: JSON.stringify({ current: parallel, eligible }) },
    ] }),
  })
  if (!response.ok) throw new Error(`Tuner returned HTTP ${response.status}.`)
  const completion = await response.json()
  const output = completion.choices?.[0]?.message?.content
  if (typeof output !== 'string' || output.length > 4096) throw new Error('Invalid tuner response.')
  let recommendation
  try { recommendation = JSON.parse(output) } catch { throw new Error('Tuner response must be JSON.') }
  if (recommendation?.parallel !== parallel && !eligible.some(row => row.parallel === recommendation?.parallel)) {
    throw new Error('Tuner selected a cap without a passing replay.')
  }
  if (typeof recommendation.reason !== 'string' || recommendation.reason.length > 1000) {
    throw new Error('Tuner response needs a short explanation.')
  }
  console.log(JSON.stringify({ parallel: recommendation.parallel, reason: recommendation.reason, modelCalled: true,
    tunerTokens: completion.usage?.total_tokens ?? null, candidates }, null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
