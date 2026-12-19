// Offline timing evidence for GET/POST /api/dsh-best-ip/state.
// Four configured providers each answer a credential probe after DELAY_MS.
// Run: node test/state-latency.mjs
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { createProviderAccess } from '../providers.js'
import { buildContext, stubCatalog, invokeRoute, mountBridge, fakeEngine } from './fixture.mjs'

const DELAY_MS = 50
const { ctx, calls } = buildContext({ delayMs: DELAY_MS })
const access = createProviderAccess(ctx, { catalog: stubCatalog(), env: {} })
let release
const { routes } = mountBridge(fakeEngine(), { access, refreshHosts: () => new Promise((resolve) => { release = resolve }) })
const route = routes.get('/api/dsh-best-ip/state')

const probes = () => calls.describe.length + calls.describeRecord.length
const startedCold = performance.now()
const cold = await invokeRoute(route, {})
const coldMs = performance.now() - startedCold
const coldProbes = probes()
assert.equal(cold.status, 200)
assert.equal(cold.json.value.providers.length, 4)

const startedWarm = performance.now()
const warm = await invokeRoute(route, {})
const warmMs = performance.now() - startedWarm
const warmProbes = probes()
assert.equal(warm.status, 200)
assert.equal(warm.json.value.providers.length, 4)
release?.({})

// Serial probing would need about 4 * DELAY_MS = 200 ms and awaiting the
// routing follower would add another DELAY_MS (never resolved here). Parallel,
// fire-and-forget /state must finish near a single probe delay.
assert.ok(coldMs < DELAY_MS * 3, `cold /state took ${coldMs.toFixed(1)}ms; expected parallel probes (~${DELAY_MS}ms)`)
assert.equal(coldProbes, 4, 'cold read probes each configured provider once')
assert.equal(warmProbes, coldProbes, 'warm read inside the cache window probes nothing')
assert.ok(warmMs < DELAY_MS / 2, `warm /state took ${warmMs.toFixed(1)}ms; expected cached providers`)

console.log(`fixture: 4 configured providers, ${DELAY_MS}ms per credential probe; routing follower resolves only after measurement`)
console.log(`cold /state: ${coldMs.toFixed(1)}ms (provider probes: ${coldProbes})`)
console.log(`warm /state: ${warmMs.toFixed(1)}ms (additional probes: ${warmProbes - coldProbes})`)
console.log(`serial probing would be about ${4 * DELAY_MS}ms plus the follower`)
console.log('state latency check: ok')
