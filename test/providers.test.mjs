// Offline behaviour tests for dsh-best-ip's provider resolution, /state bridge
// and legacy-record handling. They use only stubs: no DSH process, no network,
// no credentials and no real state file are touched.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createProviderAccess, createDefaultFollower } from '../providers.js'
import { createResolver, normalizeConfig } from '../index.js'
import { buildContext, stubCatalog, invokeRoute, mountBridge, mountTools, fakeEngine, makeProviders, wait } from './fixture.mjs'

const configured = (ctx) => createProviderAccess(ctx, { catalog: stubCatalog(), env: {} })
const noLogger = { info() {}, warn() {}, error() {} }
const noNetwork = { inspectAll: async () => [], measureStream: async () => ({}) }
const stateOf = () => ({ hosts: {} })
const discard = () => {}

test('readProviderProfiles lists only providers configured in pi-ai rows', () => {
  const { ctx } = buildContext()
  const access = configured(ctx)
  const profiles = access.readProviderProfiles()
  assert.deepEqual([...profiles.keys()].sort(), ['commandcode', 'opendesign', 'qwen', 'zai-coding-cn'])
  // Builtin adapter directory entries (openrouter, together, xai, xiaomi) are
  // metadata only and must never appear as selectable providers.
  assert.equal(profiles.has('openrouter'), false)
  assert.equal(profiles.has('together'), false)
  assert.equal(profiles.has('xai'), false)
  assert.deepEqual(profiles.get('qwen').models, ['deepseek-v4.1-flash-1214'])
  assert.deepEqual(profiles.get('zai-coding-cn').models, ['glm-5.3', 'glm-5.3-flash'])
  assert.equal(profiles.get('qwen').model, undefined, 'non-default providers do not inherit the default model')
  assert.equal(profiles.get('commandcode').model, 'deepseek/deepseek-v4.1-flash')
})

test('readProviderProfiles excludes null and empty placeholders but keeps other valid pi-ai profile fields', () => {
  const providers = makeProviders()
  providers.disabled = null
  providers.empty = {}
  // Both keys are legitimate pi-ai profile fields: a provider configured only
  // with them (and a stored credential record) must stay selectable.
  providers['headers-only'] = { displayName: 'headers only', headers: { 'x-test': '1' }, compat: { supportsStore: false } }
  const { ctx } = buildContext({ providers })
  const profiles = configured(ctx).readProviderProfiles()
  const ids = [...profiles.keys()].sort()
  assert.deepEqual(ids, ['commandcode', 'headers-only', 'opendesign', 'qwen', 'zai-coding-cn'])
  assert.equal(profiles.has('disabled'), false)
  assert.equal(profiles.has('empty'), false)
  assert.equal(profiles.get('headers-only').displayName, 'headers only')
})

test('native catalog metadata resolves endpoint and protocol for a configured provider', () => {
  const { ctx } = buildContext()
  const profile = configured(ctx).readProviderProfiles().get('zai-coding-cn')
  assert.equal(profile.baseURL, 'https://zai.example.test/api/coding/paas/v4')
  assert.equal(profile.api, 'openai-completions')
  assert.equal(profile.benchmarkError, undefined)
})

test('availability is supported for every configured provider with credentials', async () => {
  const { ctx } = buildContext()
  const access = configured(ctx)
  const availability = await Promise.all([...access.readProviderProfiles().values()].map((profile) => access.describeBenchmark(profile, profile.model ?? profile.models[0])))
  assert.deepEqual(availability, [
    { supported: true, authType: 'api-key' },
    { supported: true, authType: 'api-key' },
    { supported: true, authType: 'api-key' },
    { supported: true, authType: 'api-key' },
  ])
})

test('describeAuth caches verdicts until flushAuthCache', async () => {
  const { ctx, calls } = buildContext()
  const access = configured(ctx)
  const profile = access.readProviderProfiles().get('qwen')
  const first = await access.describeAuth(profile)
  const second = await access.describeAuth(profile)
  assert.deepEqual(first, second)
  assert.equal(calls.describe.filter((ref) => ref === 'QWEN_API_KEY').length, 1)
  access.flushAuthCache()
  await access.describeAuth(profile)
  assert.equal(calls.describe.filter((ref) => ref === 'QWEN_API_KEY').length, 2)
})

test('follower binds the default provider and any non-default provider with an applied selection', async () => {
  const { ctx } = buildContext()
  const access = configured(ctx)
  let captured
  const engine = {
    findings: () => [{ provider: 'qwen', hostname: 'qwen.example.test', selected: '47.1.2.3' }],
    setHosts(hosts, bindings) { captured = { hosts, bindings } },
    busy: () => false,
    progress: () => undefined,
    stop() {},
  }
  const follower = createDefaultFollower(engine, access, () => ({}))
  const hosts = await follower.refresh()
  assert.ok(hosts.includes('commandcode.example.test'))
  assert.deepEqual(captured.bindings.get('commandcode.example.test'), ['commandcode'])
  assert.ok(hosts.includes('qwen.example.test'))
  assert.deepEqual(captured.bindings.get('qwen.example.test'), ['qwen'])
})

test('a legacy pin without provider id is still active while the default provider is bound', () => {
  const state = {
    hosts: {
      '["", "api.foo.com"]': {
        hostname: 'api.foo.com', selected: '1.1.1.1', selectedSource: 'manual', probedAt: 1,
        candidates: [{ ip: '1.1.1.1', colo: 'test', rtt: 10 }], benchmarks: {},
      },
    },
  }
  const engine = createResolver(normalizeConfig({}), null, {
    ...noNetwork, readState: () => state, writeState: discard,
  })
  engine.setHosts(['api.foo.com'], new Map([['api.foo.com', ['default-p']]]))
  assert.equal(engine.activeAddressFor('api.foo.com'), '1.1.1.1')
})

test('a legacy pin is attributed to the default provider at activation', () => {
  const state = {
    hosts: {
      '["", "api.foo.com"]': {
        hostname: 'api.foo.com', selected: '1.1.1.1', selectedSource: 'manual', probedAt: 1,
        candidates: [{ ip: '1.1.1.1', colo: 'test', rtt: 10 }], benchmarks: {},
      },
    },
  }
  const engine = createResolver(normalizeConfig({}), null, {
    ...noNetwork, readState: () => state, writeState: discard, defaultProviderId: () => 'default-p',
  })
  engine.setHosts(['api.foo.com'], new Map([['api.foo.com', ['default-p']]]))
  assert.equal(engine.findings()[0].provider, 'default-p')
  assert.equal(engine.activeAddressFor('api.foo.com'), '1.1.1.1')
})

test('conflicting selections of two bound providers stay on system DNS', () => {
  const state = {
    hosts: {
      '["a", "api.foo.com"]': { provider: 'a', hostname: 'api.foo.com', selected: '1.1.1.1', probedAt: 1, candidates: [], benchmarks: {} },
      '["b", "api.foo.com"]': { provider: 'b', hostname: 'api.foo.com', selected: '2.2.2.2', probedAt: 1, candidates: [], benchmarks: {} },
    },
  }
  const engine = createResolver(normalizeConfig({}), null, { ...noNetwork, readState: () => state, writeState: discard })
  engine.setHosts(['api.foo.com'], new Map([['api.foo.com', ['a', 'b']]]))
  assert.equal(engine.activeAddressFor('api.foo.com'), undefined)
})

test('a bound provider without its own record does not disable another provider\'s pin', () => {
  const state = {
    hosts: {
      '["a", "api.foo.com"]': { provider: 'a', hostname: 'api.foo.com', selected: '1.1.1.1', probedAt: 1, candidates: [], benchmarks: {} },
    },
  }
  const engine = createResolver(normalizeConfig({}), null, { ...noNetwork, readState: () => state, writeState: discard })
  engine.setHosts(['api.foo.com'], new Map([['api.foo.com', ['a', 'b']]]))
  assert.equal(engine.activeAddressFor('api.foo.com'), '1.1.1.1')
})

test('/state answers over a non-loopback address with configured providers and availability', async () => {
  const { ctx, calls } = buildContext()
  const access = configured(ctx)
  const { routes } = mountBridge(fakeEngine(), { access, refreshHosts: async () => [] })
  const response = await invokeRoute(routes.get('/api/dsh-best-ip/state'), {})
  assert.equal(response.status, 200)
  assert.equal(response.json.ok, true)
  assert.deepEqual(response.json.value.providers.map((entry) => entry.provider).sort(), ['commandcode', 'opendesign', 'qwen', 'zai-coding-cn'])
  assert.equal(response.json.value.benchmarkAvailability.supported, true)
  assert.equal(response.json.value.defaultSelection.provider, 'commandcode')
  // Credential probes ran once per configured provider, not once per route or per state read.
  const before = calls.describe.length + calls.describeRecord.length
  assert.equal(before, 4)
  const second = await invokeRoute(routes.get('/api/dsh-best-ip/state'), {})
  assert.equal(second.status, 200)
  assert.equal(calls.describe.length + calls.describeRecord.length, before)
})

test('/state does not wait for the routing follower and probes providers in parallel', async () => {
  const { ctx } = buildContext({ delayMs: 40 })
  const access = configured(ctx)
  let release
  const slowFollower = () => new Promise((resolve) => { release = resolve })
  const { routes } = mountBridge(fakeEngine(), { access, refreshHosts: slowFollower })
  const started = Date.now()
  const response = await invokeRoute(routes.get('/api/dsh-best-ip/state'), {})
  const elapsed = Date.now() - started
  assert.equal(response.status, 200)
  assert.equal(response.json.ok, true)
  assert.ok(elapsed < 140, `state read took ${elapsed}ms; expected parallel probes without waiting on the follower`)
  assert.ok(callsLength(response), 'providers were returned')
  release?.([])
  function callsLength(res) { return res.json.value.providers.length === 4 }
})

test('/state target availability reflects a non-default provider and model when asked', async () => {
  const { ctx } = buildContext()
  const access = configured(ctx)
  const { routes } = mountBridge(fakeEngine(), { access, refreshHosts: async () => [] })
  const response = await invokeRoute(routes.get('/api/dsh-best-ip/state'), { provider: 'qwen' })
  assert.equal(response.status, 200)
  assert.equal(response.json.value.benchmarkAvailability.supported, true)
  assert.equal(response.json.value.defaultSelection.provider, 'commandcode')
})

test('provider selector rejects missing Host and cross-site requests', async () => {
  const { ctx } = buildContext()
  const access = configured(ctx)
  const { routes } = mountBridge(fakeEngine(), { access, refreshHosts: async () => [] })
  const route = routes.get('/api/dsh-best-ip/state')
  const noOriginCrossSite = await invokeRoute(route, {}, { headers: { 'sec-fetch-site': 'cross-site' } })
  assert.equal(noOriginCrossSite.status, 403)
  const wrongOrigin = await invokeRoute(route, {}, { origin: 'http://wrong.example.test:9999' })
  assert.equal(wrongOrigin.status, 403)
  const sameOrigin = await invokeRoute(route, {}, {})
  assert.equal(sameOrigin.status, 200)
})

test('/auto resolves a non-default provider to its first configured model when model is omitted', async () => {
  const { ctx } = buildContext()
  const access = configured(ctx)
  let seen
  const engine = fakeEngine({
    async autoOptimize(hostname, options, report) {
      seen = { hostname, options }
      report?.({ stage: 'done', applied: false })
      return { hostname, provider: options.provider.provider, model: options.model, recommended: '127.0.0.1', testOnly: options.testOnly, applied: false }
    },
  })
  const { routes } = mountBridge(engine, { access, refreshHosts: async () => [] })
  const response = await invokeRoute(routes.get('/api/dsh-best-ip/auto'), { provider: 'qwen', testOnly: true })
  assert.equal(response.status, 202)
  assert.equal(response.json.ok, true)
  await wait(0)
  assert.ok(seen, 'autoOptimize was called')
  assert.equal(seen.hostname, 'qwen.example.test')
  assert.equal(seen.options.provider.provider, 'qwen')
  assert.equal(seen.options.model, 'deepseek-v4.1-flash-1214')
  assert.equal(typeof seen.options.reconcile, 'function', 'the auto job reconciles routing before reporting applied')
})

test('/select and /forget act by default (no testOnly) and refuse an explicit testOnly:true', async () => {
  const { ctx } = buildContext()
  const access = configured(ctx)
  const calls = []
  const engine = fakeEngine({
    select(host, ip, options) {
      calls.push({ host, ip, options })
      return { hostname: host, provider: options.provider, selected: ip }
    },
    forget(host, provider) { calls.push({ forgot: host, provider }); return undefined },
  })
  // /select looks the record up in the engine but our fake accepts any host+ip.
  const { routes } = mountBridge(engine, { access, refreshHosts: async () => [] })
  const host = 'qwen.example.test'
  const select = await invokeRoute(routes.get('/api/dsh-best-ip/select'), { host, provider: 'qwen', ip: '47.1.2.3' })
  assert.equal(select.status, 200)
  assert.equal(select.json.ok, true)
  assert.deepEqual(calls[0], { host, ip: '47.1.2.3', options: { provider: 'qwen', testOnly: false } })

  const refusedSelect = await invokeRoute(routes.get('/api/dsh-best-ip/select'), { host, provider: 'qwen', ip: '47.1.2.3', testOnly: true })
  assert.equal(refusedSelect.status, 400)

  const forget = await invokeRoute(routes.get('/api/dsh-best-ip/forget'), { host, provider: 'qwen' })
  assert.equal(forget.status, 200)
  assert.equal(forget.json.ok, true)
  assert.deepEqual(calls[1], { forgot: host, provider: 'qwen' })

  const refusedForget = await invokeRoute(routes.get('/api/dsh-best-ip/forget'), { host, provider: 'qwen', testOnly: true })
  assert.equal(refusedForget.status, 400)
})

test('/select and /forget without testOnly work against the real resolver engine', async () => {
  const { ctx } = buildContext()
  const access = configured(ctx)
  const host = 'qwen.example.test'
  const state = {
    hosts: {
      [`["qwen","${host}"]`]: {
        provider: 'qwen', hostname: host, candidates: [{ ip: '47.1.2.3', colo: 'test', rtt: 10 }],
        selectedSource: 'none', probedAt: 1, benchmarks: {},
      },
    },
  }
  const writes = []
  const engine = createResolver(normalizeConfig({}), null, {
    ...noNetwork, readState: () => state, writeState: (_state, _env, options) => writes.push(options),
  })
  engine.setHosts([host], new Map([[host, ['qwen']]]))
  const { routes } = mountBridge(engine, { access, refreshHosts: async () => [] })

  const selected = await invokeRoute(routes.get('/api/dsh-best-ip/select'), { host, provider: 'qwen', ip: '47.1.2.3' })
  assert.equal(selected.status, 200)
  assert.equal(selected.json.ok, true, JSON.stringify(selected.json))
  assert.equal(engine.activeAddressFor(host), '47.1.2.3')
  assert.equal(engine.findings().find((entry) => entry.provider === 'qwen').selected, '47.1.2.3')
  assert.equal(writes.length, 1)

  const forgotten = await invokeRoute(routes.get('/api/dsh-best-ip/forget'), { host, provider: 'qwen' })
  assert.equal(forgotten.status, 200)
  assert.equal(forgotten.json.ok, true, JSON.stringify(forgotten.json))
  assert.equal(engine.activeAddressFor(host), undefined)
  assert.equal(engine.findings().length, 0)
})

test('an explicit unknown model reports UNKNOWN_MODEL and /auto refuses to start a paid run', async () => {
  const { ctx } = buildContext()
  const access = configured(ctx)
  let started = false
  const engine = fakeEngine({
    async autoOptimize() { started = true; return { applied: false } },
  })
  const { routes } = mountBridge(engine, { access, refreshHosts: async () => [] })
  const state = await invokeRoute(routes.get('/api/dsh-best-ip/state'), { provider: 'qwen', model: 'no-such-model' })
  assert.equal(state.status, 200)
  assert.deepEqual(state.json.value.benchmarkAvailability, { supported: false, authType: 'api-key', reasonCode: 'UNKNOWN_MODEL' })
  const auto = await invokeRoute(routes.get('/api/dsh-best-ip/auto'), { provider: 'qwen', model: 'no-such-model', testOnly: true })
  assert.equal(auto.json.ok, false)
  assert.equal(auto.json.reasonCode, 'UNKNOWN_MODEL')
  assert.equal(started, false)
})

test('/probe honours body.model and rejects an unknown model', async () => {
  const { ctx } = buildContext()
  const access = configured(ctx)
  const seen = []
  const engine = fakeEngine({
    async probeNow(host, provider) { seen.push({ host, model: provider.model }); return { hostname: host, candidates: [] } },
  })
  const { routes } = mountBridge(engine, { access, refreshHosts: async () => [] })
  const host = 'qwen.example.test'
  const good = await invokeRoute(routes.get('/api/dsh-best-ip/probe'), { host, provider: 'qwen', model: 'deepseek-v4.1-flash-1214' })
  assert.equal(good.json.ok, true, JSON.stringify(good.json))
  assert.deepEqual(seen, [{ host, model: 'deepseek-v4.1-flash-1214' }])
  const bad = await invokeRoute(routes.get('/api/dsh-best-ip/probe'), { host, provider: 'qwen', model: 'no-such-model' })
  assert.equal(bad.json.ok, false)
  assert.equal(bad.json.reasonCode, 'UNKNOWN_MODEL')
  assert.equal(seen.length, 1)
})

test('/state during a busy non-default run does not stop it; its own profile change does', async () => {
  const providers = makeProviders()
  const selection = { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' }
  const { ctx } = buildContext({ providers, selection })
  const access = configured(ctx)
  const stops = []
  let busy = false
  let progress
  const engine = fakeEngine({
    busy: () => busy,
    progress: () => progress,
    stop: (runId) => { stops.push(runId); return { requested: true, runId } },
  })
  const follower = createDefaultFollower(engine, access, () => ({}))
  const refreshHosts = () => follower.refresh()
  await refreshHosts() // record the baseline profile signatures
  busy = true
  progress = {
    runId: 'run-qwen', hostname: 'qwen.example.test', provider: 'qwen',
    model: 'deepseek-v4.1-flash-1214', stage: 'timing',
  }
  const { routes } = mountBridge(engine, { access, refreshHosts })
  const state = await invokeRoute(routes.get('/api/dsh-best-ip/state'), {})
  assert.equal(state.status, 200)
  await wait(30)
  assert.deepEqual(stops, [], 'a /state read must not stop a paid run of another provider')
  await follower.refresh({ credentialsChanged: true, affectedProviders: ['commandcode'] })
  assert.deepEqual(stops, [], 'credentials of an unrelated provider must not stop the run')
  selection.provider = 'opendesign' // default selection moves to a third provider
  await follower.refresh()
  assert.deepEqual(stops, [], 'changing the default selection must not stop a run of another provider')
  providers.qwen.baseURL = 'https://changed.example.com/v1' // the running provider's own profile changes
  await follower.refresh()
  assert.deepEqual(stops, ['run-qwen'])
})

test('applying an address for a non-default provider routes it before reporting applied', async () => {
  const { ctx } = buildContext()
  const access = configured(ctx)
  const host = 'qwen.example.test'
  const state = {
    hosts: {
      [`["qwen","${host}"]`]: {
        provider: 'qwen', hostname: host, candidates: [{ ip: '47.1.2.3', colo: 'test', rtt: 10 }],
        selectedSource: 'none', probedAt: 1, benchmarks: {},
      },
    },
  }
  const writes = []
  const engine = createResolver(normalizeConfig({ maxBenchmarkIps: 1 }), null, {
    inspectAll: async () => [], measureStream: async ({ ip }) => ({
      ip, ttftMs: 20, tps: 30, outputTokens: 100, decodeMs: 500, totalMs: 520, usageReported: true, error: null,
    }), readState: () => state, writeState: (_state, _env, options) => writes.push(options),
  })
  const follower = createDefaultFollower(engine, access, () => ({}))
  const refreshHosts = () => follower.refresh()
  await refreshHosts()
  const { routes } = mountBridge(engine, { access, refreshHosts })
  const response = await invokeRoute(routes.get('/api/dsh-best-ip/benchmark'), {
    host, provider: 'qwen', model: 'deepseek-v4.1-flash-1214', message: 'Count from 1 to 30.', testOnly: false, runs: 3, parallelism: 1,
  })
  assert.equal(response.status, 200)
  assert.equal(response.json.ok, true, JSON.stringify(response.json))
  assert.equal(response.json.value.result.applied, true)
  assert.equal(engine.activeAddressFor(host), '47.1.2.3')
  assert.equal(engine.findings().find((entry) => entry.provider === 'qwen').selected, '47.1.2.3')
  assert.ok(writes.length >= 1)
})

test('the best_ip_resolve agent tool routes an applied non-default provider and reports applied=true', async () => {
  const { ctx } = buildContext()
  const access = configured(ctx)
  const host = 'qwen.example.test'
  const state = {
    hosts: {
      [`["qwen","${host}"]`]: {
        provider: 'qwen', hostname: host, candidates: [{ ip: '47.1.2.3', colo: 'test', rtt: 10 }],
        selectedSource: 'none', probedAt: 1, benchmarks: {},
      },
    },
  }
  const engine = createResolver(normalizeConfig({ maxBenchmarkIps: 1 }), null, {
    inspectAll: async () => [], measureStream: async ({ ip }) => ({
      ip, ttftMs: 20, tps: 30, outputTokens: 100, decodeMs: 500, totalMs: 520, usageReported: true, error: null,
    }), readState: () => state, writeState: discard,
  })
  const follower = createDefaultFollower(engine, access, () => ({}))
  const refreshHosts = () => follower.refresh()
  await refreshHosts()
  // The tool's final DNS listing uses engine.probe; keep it offline, everything
  // else is the real resolver, follower and tool implementation.
  const toolEngine = { ...engine, probe: async () => [] }
  const { tools } = mountTools(toolEngine, access, refreshHosts)
  const resolve = tools.get('best_ip_resolve')
  assert.ok(resolve, 'best_ip_resolve is registered')
  const out = await resolve.execute({
    host, benchmark: true, provider: 'qwen', model: 'deepseek-v4.1-flash-1214',
    message: 'Count from 1 to 30.', testOnly: false,
  })
  assert.equal(out.error, undefined, JSON.stringify(out))
  assert.equal(out.applied, true)
  assert.equal(out.selected, '47.1.2.3')
  assert.equal(engine.activeAddressFor(host), '47.1.2.3')
})

test('currentAddress prefers the provider own selection when two providers share a host', () => {
  const host = 'api.foo.com'
  const state = {
    hosts: {
      [`["a","${host}"]`]: { provider: 'a', hostname: host, selected: '1.1.1.1', probedAt: 1, candidates: [], benchmarks: {} },
      [`["b","${host}"]`]: { provider: 'b', hostname: host, selected: '2.2.2.2', probedAt: 1, candidates: [], benchmarks: {} },
    },
  }
  const engine = createResolver(normalizeConfig({}), null, { ...noNetwork, readState: () => state, writeState: discard })
  engine.setHosts([host], new Map([[host, ['a', 'b']]]))
  assert.equal(engine.activeAddressFor(host), undefined, 'conflicting pins stay on system DNS')
  assert.equal(engine.currentAddress(host, 'a'), '1.1.1.1')
  assert.equal(engine.currentAddress(host, 'b'), '2.2.2.2')
  assert.equal(engine.currentAddress(host, 'c'), undefined)
})
