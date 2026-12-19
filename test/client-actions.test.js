// Behavioural helper tests plus source-level UI contracts for the DSH 0.3
// multi-provider settings client. No browser, network or native module needed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const en = JSON.parse(fs.readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8'))
const zh = JSON.parse(fs.readFileSync(new URL('../locale/zh.json', import.meta.url), 'utf8'))

function helper(name, dependencies = {}) {
  const declaration = new RegExp(`(^|\\n)( *)function ${name}\\(`).exec(source)
  assert.ok(declaration, `${name} must exist`)
  const start = declaration.index + declaration[1].length
  const ending = `\n${declaration[2]}}`
  const end = source.indexOf(`${ending}\n`, start) + ending.length
  assert.ok(end > start)
  // Isolated helpers may call sibling display-only helpers from the same factory.
  const siblings = name === 'ipValue' ? {} : { ipValue: helper('ipValue') }
  if (['sampleValues', 'sampleDetails'].includes(name)) siblings.sampleSlots = helper('sampleSlots')
  return new Function(...Object.keys({ ...siblings, ...dependencies }), `${source.slice(start, end)}; return ${name}`)(...Object.values({ ...siblings, ...dependencies }))
}

const t = (key) => key
const templates = {
  benchmarkCostAllSummary: '全部最多约 {compactTotal} token',
  benchmarkCostLimitSummary: '{count} 个最多约 {compactTotal} token',
  benchmarkCostHint: '按 {count} 个有效 IP × 每 IP {runs} 次 × 每次最多 {tokens} 输出 token 估算：约 {total} 输出 token 预算，另计输入 token。',
  benchmarkCostAllHint: '“全部”以额外扫描上限 {count} 个 IP 为例。',
}

test('benchmark budget helper uses the configured scan budget and compact Chinese amount', () => {
  const cost = helper('describeBenchmarkCost')
  const state = { maxCandidates: 160, benchmarkRuns: 3, benchmarkMaxTokens: 256 }
  const all = cost(state, 0, (key) => templates[key])
  assert.equal(all.summary, '全部最多约 12.3 万 token')
  assert.match(all.details, /按 160 个有效 IP × 每 IP 3 次/)
  assert.match(all.details, /122,880 输出 token/)
  assert.match(all.details, /额外扫描上限 160/)
  const limited = cost(state, 10, (key) => templates[key])
  assert.equal(limited.summary, '10 个最多约 7,680 token')
  assert.doesNotMatch(limited.details, /额外扫描上限/)
})

test('loading errors map to localized, actionable messages and never leak raw fetch text', () => {
  const describe = helper('describeLoadError')
  assert.equal(describe({ load: true, status: 401 }, t), 'loadAuthExpired')
  assert.equal(describe({ load: true, status: 403 }, t), 'loadAuthExpired')
  assert.equal(describe({ load: true, status: 404 }, t), 'loadUnavailable')
  assert.equal(describe({ load: true, status: 503 }, (key) => key === 'loadServerError' ? 'server {status} unavailable' : key), 'server 503 unavailable')
  assert.equal(describe({ load: true, code: 'NETWORK', detail: 'Failed to fetch' }, t), 'loadNetworkError')
  assert.equal(describe({ load: true, status: 418 }, (key) => key === 'loadHttpError' ? 'HTTP {status}' : key), 'HTTP 418')
  assert.equal(describe({ detail: 'offline' }, (key) => key === 'loadFailed' ? 'failed' : key), 'failed: offline')
  assert.equal(describe('already localized', t), 'already localized')
})

test('resolver failures become short labels instead of raw errno dumps', () => {
  const label = helper('resolverErrorLabel')
  assert.equal(label('ETIMEOUT', t), 'resolverTimeout')
  assert.equal(label('i/o timeout', t), 'resolverTimeout')
  assert.equal(label('ESERVFAIL', t), 'resolverTimeout')
  assert.equal(label('connect: connection refused', t), 'resolverRefused')
  assert.equal(label('ECONNREFUSED', t), 'resolverRefused')
  assert.equal(label('NXDOMAIN', t), 'resolverNoAnswer')
  assert.equal(label('ENOTFOUND', t), 'resolverNoAnswer')
  assert.equal(label('something else', t), 'resolverQueryFailed')
  assert.equal(label(undefined, t), 'resolverQueryFailed')
})

test('sample helpers keep real attempt order and show skipped or pending slots as display-only', () => {
  const values = helper('sampleValues')
  const details = helper('sampleDetails')
  const bench = {
    scoringVersion: 2,
    samples: [{ tps: 146.8, outputTokens: 95, decodeMs: 647 }, { tps: 149.9, outputTokens: 121, decodeMs: 807, flags: ['high-capped'] }],
    plannedRuns: 4, skippedRuns: 1, skippedReason: 'tail pruned', pendingRuns: 1,
  }
  assert.equal(values(bench, t), '(146.8, 149.9⚠, sampleSkipped, sampleMissing)')
  const detail = details(bench, t)
  assert.match(detail, /^run1: 146\.8 TPS; 95 tokens; 647 ms/)
  assert.match(detail, /run2: .*149\.9 TPS; 121 tokens; 807 ms; sampleReasons\.high-capped/)
  assert.match(detail, /run3: sampleSkipped; tail pruned/)
  assert.match(detail, /run4: sampleMissing/)
  assert.equal(values({ samples: 'legacy' }, t), 'sampleLegacy')
})

test('sample helpers mark cancelled and failed attempts without inventing TPS badges', () => {
  const values = helper('sampleValues')
  const details = helper('sampleDetails')
  const bench = { samples: [{ cancelled: true, tps: 999 }, { error: 'HTTP 429' }, { outputTokens: 12 }, { tps: 88, scoredTps: 44, timeoutMs: 30000 }], plannedRuns: 4 }
  assert.equal(values(bench, t), '(sampleStopped, sampleFailed, sampleUnmeasurable, 88.0)')
  const detail = details(bench, t)
  assert.match(detail, /run1: sampleStopped;/)
  assert.match(detail, /run2: sampleFailed;/)
  assert.match(detail, /run4: 88 TPS; - tokens; - ms; scoredTps: 44; timeoutBudget: 30000 ms/)
})

test('candidate ordering pins ranked v2 results ahead of untested and eliminated rows', () => {
  const ordered = helper('orderedCandidates')
  const candidates = [{ ip: '10.0.0.3', rtt: 5 }, { ip: '10.0.0.4', rtt: 1 }, { ip: '10.0.0.1', rtt: 30 }, { ip: '10.0.0.2', rtt: 20 }, { ip: '10.0.0.5', rtt: 2 }]
  const bench = {
    '10.0.0.1': { scoringVersion: 2, stabilityScore: 120, reliableRuns: 3, effectiveTps: 180, samples: [{ tps: 180 }] },
    '10.0.0.2': { scoringVersion: 2, stabilityScore: 140, reliableRuns: 3, effectiveTps: 150, samples: [{ tps: 150 }] },
    '10.0.0.3': { scoringVersion: 2, stabilityScore: 90, reliableRuns: 3, eliminated: true, samples: [{ tps: 10 }] },
    '10.0.0.4': { scoringVersion: 2, stabilityScore: 130, reliableRuns: 1, effectiveTps: 160, samples: [{ tps: 200 }] },
    '10.0.0.5': { scoringVersion: 1, tps: 150, samples: [{ tps: 150 }] },
  }
  assert.deepEqual(ordered(candidates, bench).map((row) => row.ip), ['10.0.0.2', '10.0.0.4', '10.0.0.1', '10.0.0.3', '10.0.0.5'])
})

test('resolver set sorting is numeric, stable and leaves IPv6 last', () => {
  const sort = helper('sortAddresses')
  assert.deepEqual(sort(['172.67.210.105', '104.21.45.58', '104.16.0.9', '2001:db8::1']), ['104.16.0.9', '104.21.45.58', '172.67.210.105', '2001:db8::1'])
  assert.deepEqual(sort(undefined), [])
})

test('age labels are short and localized; unknown ages say never', () => {
  const ago = helper('ago')
  const labels = (key) => ({ never: '从未', seconds: '秒前', minutes: '分钟前', hours: '小时前' }[key] ?? key)
  assert.equal(ago(undefined, labels), '从未')
  assert.equal(ago(42, labels), '42秒前')
  assert.equal(ago(300, labels), '5分钟前')
  assert.equal(ago(7200, labels), '2小时前')
})

test('selection source labels hide unknown enum values', () => {
  const label = helper('selectedSourceLabel')
  const translate = (key) => `label:${key}`
  assert.equal(label('manual', translate), 'label:selectedSourceManual')
  assert.equal(label('benchmark', translate), 'label:selectedSourceBenchmark')
  assert.equal(label('rtt', translate), 'label:selectedSourceRtt')
  assert.equal(label('none', translate), 'label:selectedSourceNone')
  assert.equal(label('manual', t), '', 'missing translations are hidden instead of leaking key names')
  assert.equal(label('mystery', t), '')
  assert.equal(label(undefined, t), '')
})

test('progress and terminal errors keep measured/skipped budget and failure reasons', () => {
  const progress = helper('describeProgress')
  assert.equal(progress(null, t), 'stepProbe')
  assert.match(progress({ stage: 'timing', timing: 2, skipped: 0, timingTotal: 3, round: 1, rounds: 2, leading: '10.0.0.1' }, t), /stepBenchmark.*2 measured \+ 0 skipped \/ 3 budget.*round 1\/2.*leading: 10\.0\.0\.1/)
  assert.equal(progress({ stage: 'failed', message: 'HTTP 429' }, t), 'HTTP 429')
  const runError = helper('describeRunError')
  assert.equal(runError({ stage: 'failed', reasonCode: 'NO_USABLE_IP' }, t), 'noValidIp')
  assert.equal(runError({ stage: 'done' }, t), null)
  assert.equal(runError({ stage: 'failed', message: 'boom', saveError: 'disk full' }, t), 'boom\ndisk full')
})

test('panel loading and error states have a title, skeleton or localized retry, not a bare ellipsis', () => {
  assert.match(source, /t\('loadingState'\)/)
  assert.match(source, /S\.skeleton/)
  assert.match(source, /t\('retry'\)/)
  assert.match(source, /describeLoadError\(error, t\)/)
  assert.match(source, /role: 'alert'/)
  assert.doesNotMatch(source, /return h\('div',[^\n]*…/)
})

test('result lists avoid nested scroll and switch table/cards by the 499px results container', () => {
  assert.match(source, /containerName: 'dsh-best-ip-results'/)
  assert.match(source, /499px/)
  assert.match(source, /\.dsh-best-ip-results-wide/)
  assert.match(source, /\.dsh-best-ip-results-cards/)
  const resultViewport = /resultViewport: \{([^}]*)\}/.exec(source)
  assert.ok(resultViewport)
  assert.doesNotMatch(resultViewport[1], /maxHeight|overflowY|overflow:\s*['"]auto/)
})

test('compact rows keep diagnostics in titles or phone details and show only non-confirmed status', () => {
  assert.match(source, /title: title \|\| undefined/)
  assert.match(source, /detailIp/)
  assert.match(source, /t\('hideDetails'\) : t\('details'\)/)
  assert.match(source, /status !== 'confirmed'/)
  assert.match(source, /fewSamples/)
  assert.match(source, /volatileSamples/)
})

test('row and card confirmation waits for explicit confirm and cannot apply untested addresses', () => {
  assert.match(source, /confirmApply === row\.ip/)
  assert.match(source, /colSpan: 5/)
  assert.match(source, /hideQuestion: true, quietStatus: true/)
  assert.match(source, /if \(bench === undefined\) return/)
  assert.match(source, /askApply/)
})

test('DNS draft has one save surface and disclosed raw resolver output', () => {
  assert.match(source, /dirty && !showResolvers \? h\('button'/)
  assert.match(source, /saveAll/)
  assert.match(source, /showResolverDump/)
  assert.match(source, /resolverSummary/)
  assert.match(source, /display: 'inline-flex',[^\n]*benchmarkCost|t\('benchmarkCostDetails'\)/)
})

test('phones keep toggle switches on the label row and touch targets at least 44px', () => {
  assert.match(source, /flexWrap: 'nowrap', alignItems: 'center'/)
  assert.match(source, /flex: '1 1 0', minWidth: 0/)
  assert.match(source, /switchHit: \{\s*width: 44,\s*height: 44/)
  assert.match(source, /button:disabled \{ opacity: 0\.45/)
  assert.match(source, /:focus-visible/)
})

test('reduced-motion progress keyframes are scoped behind the media query', () => {
  assert.match(source, /prefers-reduced-motion: no-preference[\s\S]*@keyframes dsh-best-ip-slide/)
  assert.ok(source.indexOf('@keyframes dsh-best-ip-slide') >= 0)
})

test('shipped locale metadata carries the same non-empty title and description keys', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
  for (const locale of [en, zh]) {
    assert.deepEqual(Object.keys(locale).sort(), ['meta'])
    assert.deepEqual(Object.keys(locale.meta).sort(), ['description', 'title'])
    for (const value of Object.values(locale.meta)) assert.ok(typeof value === 'string' && value.trim().length > 0)
  }
  assert.match(source, /benchmarkCostAllSummary: 'All: up to about \{compactTotalEn\} tokens'/)
  assert.match(source, /benchmarkCostAllSummary: '全部最多约 \{compactTotal\} token'/)
  assert.match(source, /serversDraft: 'DNS servers \(save to apply\)'/)
  assert.match(source, /saveAll: 'Save all changes'/)
})
