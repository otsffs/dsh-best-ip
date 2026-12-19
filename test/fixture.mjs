// Shared offline fixtures for the plugin's tests.
// No network, no DSH process and no writes to the real state file: each test
// supplies its own stub context that mirrors the shapes DSH 0.3 passes to
// providers.js (configEditor rows, adapter directory, settings snapshot and
// credential backends).
import { Readable } from 'node:stream'
import { registerHttpBridge, registerTools, normalizeConfig } from '../index.js'

export const PROVIDERS = {
  commandcode: {
    apiKeyEnv: 'COMMANDCODE_API_KEY',
    api: 'openai-completions',
    baseURL: 'https://commandcode.example.test/v1',
    models: [{ id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }],
  },
  qwen: {
    apiKeyEnv: 'QWEN_API_KEY',
    api: 'openai-completions',
    baseURL: 'https://qwen.example.test/v1',
    models: [{ id: 'deepseek-v4.1-flash-1214', name: 'deepseek-v4.1-flash-1214' }],
  },
  opendesign: {
    apiKeyEnv: 'OPENDESIGN_API_KEY',
    api: 'openai-completions',
    baseURL: 'https://opendesign.example.test/v1',
    models: [{ id: 'deepseek-v4.1-flash-1214' }, { id: 'deepseek-v4.1-flash-eco' }],
  },
  'zai-coding-cn': {
    models: [{ id: 'glm-5.3' }, { id: 'glm-5.3-flash' }],
  },
}

export const DEFAULT_SELECTION = { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' }

/** A fresh provider map, so tests never share mutable configuration. */
export function makeProviders() {
  return JSON.parse(JSON.stringify(PROVIDERS))
}

export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Minimal native catalog; only zai-coding-cn relies on catalog defaults. */
export function stubCatalog() {
  const builtin = [
    { id: 'zai-coding-cn', api: 'openai-completions', baseUrl: 'https://zai.example.test/api/coding/paas/v4', models: [{ id: 'glm-5.3', api: 'openai-completions' }, { id: 'glm-5.3-flash', api: 'openai-completions' }] },
  ]
  return {
    builtinProviders: () => builtin.map(({ id, baseUrl }) => ({ id, baseUrl })),
    getBuiltinModels: (id) => builtin.find((entry) => entry.id === id)?.models ?? [],
    getBuiltinModel: (id, model) => builtin.find((entry) => entry.id === id)?.models.find((entry) => entry.id === model),
  }
}

/**
 * Build a stub DSH context. `providers` is the live provider map the stubs
 * return, so a test can mutate it to simulate a settings save.
 */
export function buildContext({
  providers = makeProviders(),
  selection = DEFAULT_SELECTION,
  directoryOnly = ['openrouter', 'together', 'xai', 'xiaomi'],
  activeIds = null,
  delayMs = 0,
  configuredEnv = ['COMMANDCODE_API_KEY', 'QWEN_API_KEY', 'OPENDESIGN_API_KEY'],
  recordConfigured = true,
  credentialRecordKey = 'llm-pi-ai/zai-coding-cn',
  configurationRows = null,
} = {}) {
  const calls = { describe: [], describeRecord: [], resolve: [], readRecord: [] }
  const directory = [
    ...Object.keys(providers).map((id) => ({
      provider: id,
      displayName: `${id} display`,
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', id],
    })),
    ...directoryOnly.map((id) => ({
      provider: id,
      displayName: `${id} builtin`,
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', id],
    })),
  ]
  const active = activeIds ?? Object.entries(providers)
    .filter(([, value]) => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0)
    .map(([id]) => id)
  const context = {
    get(name) {
      if (name === 'agentDefaultModel') return { currentSelection: () => selection }
      if (name === 'configEditor') {
        return {
          configuration: () => configurationRows ?? [{
            entry: { id: 'llm-pi-ai', options: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai' } },
            override: { providers },
            inherited: {},
          }],
        }
      }
      if (name === 'llm') {
        return {
          listConfigurableProviders: () => directory,
          listProviders: () => active.map((id) => ({ id })),
        }
      }
      if (name === 'settings') {
        return { describe: () => [{ ns: 'llm-pi-ai', value: { providers } }] }
      }
      if (name === 'credentials') {
        return {
          async describe(ref) {
            calls.describe.push(ref)
            if (delayMs > 0) await wait(delayMs)
            return { configured: configuredEnv.includes(ref) }
          },
          async describeRecord(key) {
            calls.describeRecord.push(key)
            if (delayMs > 0) await wait(delayMs)
            return { configured: recordConfigured && key === credentialRecordKey, kind: 'api-key' }
          },
          async resolve(ref) {
            calls.resolve.push(ref)
            return configuredEnv.includes(ref) ? { value: `value-of-${ref}` } : { value: undefined }
          },
          async readRecord(key) {
            calls.readRecord.push(key)
            return recordConfigured && key === credentialRecordKey ? { kind: 'api-key', key: 'value-of-zai' } : undefined
          },
        }
      }
      if (name === 'configEditorEntries') return []
      return undefined
    },
  }
  return { ctx: context, calls }
}

/** A fake HTTP response recorder. */
export function invokeRoute(route, body, { host = 'dsh.example.test:3080', origin = `http://${host}`, remoteAddress = '192.168.42.10', method = 'POST', headers = {} } = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  req.method = method
  req.headers = {
    host,
    ...(origin === undefined ? {} : { origin }),
    ...headers,
  }
  req.socket = { remoteAddress, localAddress: '127.0.0.1' }
  return new Promise((resolve, reject) => {
    const res = {
      status: 0,
      headers: {},
      body: '',
      writeHead(status, responseHeaders) { this.status = status; Object.assign(this.headers, responseHeaders) },
      end(chunk) {
        if (chunk !== undefined) this.body += chunk
        let json
        try { json = this.body.length > 0 ? JSON.parse(this.body) : undefined } catch { json = undefined }
        resolve({ status: this.status, headers: this.headers, body: this.body, json })
      },
    }
    Promise.resolve(route.handler(req, res)).catch(reject)
  })
}

/**
 * Mount the real HTTP bridge against a stub ctx and a fake engine, returning
 * its routes and the calls the engine saw.
 */
export function mountBridge(engine, { providers = null, access = null, refreshHosts = async () => [] } = {}) {
  const routes = new Map()
  const providerValues = providers ?? {
    readProviderProfiles: () => new Map(),
    resolveApiKey: async () => 'test-key',
    readDefaultSelection: () => undefined,
    describeBenchmark: async () => ({ supported: true }),
    ready: async () => {},
  }
  const webCtx = {
    effect(fn) { fn(); return () => {} },
    webServer: {
      register(route) { routes.set(route.path, route); return () => { routes.delete(route.path) } },
    },
  }
  const ctx = {
    get(name) {
      if (access !== undefined) return access.ctx.get(name)
      return undefined
    },
    inject(_deps, callback) { callback(webCtx) },
    logger: console,
  }
  const passed = {
    ...providerValues,
    readOwnConfig: () => ({ benchmarkMessage: 'Count slowly from 1 to 30, one number per line.' }),
    applyConfig: () => {},
    subagentParallelism: () => 2,
    canApplyProfile: () => true,
    isCurrentDefault: () => true,
    targetsCache: { value: null, signature: '' },
    ...(access !== null ? {
      readProviderProfiles: access.readProviderProfiles,
      resolveApiKey: access.resolveApiKey,
      readDefaultSelection: access.readDefaultSelection,
      describeBenchmark: access.describeBenchmark,
      ready: access.ready,
    } : {}),
  }
  registerHttpBridge(ctx, engine, refreshHosts, normalizeConfig({}), passed)
  return { routes, engine }
}

/** Mount the real agent tools against a stub ctx; returns tool definitions by name. */
export function mountTools(engine, access, refreshHosts = async () => []) {
  const tools = new Map()
  const toolsCtx = {
    effect(fn) { fn(); return () => {} },
    tools: {
      register(tool) { tools.set(tool.name, tool); return () => { tools.delete(tool.name) } },
    },
  }
  const ctx = {
    get(name) { return access.ctx.get(name) },
    inject(_deps, callback) { callback(toolsCtx) },
    logger: console,
  }
  registerTools(ctx, engine, refreshHosts, {
    readProviderProfiles: access.readProviderProfiles,
    resolveApiKey: access.resolveApiKey,
    readDefaultSelection: access.readDefaultSelection,
    subagentParallelism: () => 1,
    describeBenchmark: access.describeBenchmark,
    canApplyProfile: () => true,
    ready: access.ready,
  })
  return { tools }
}

/** A fake benchmark engine with the surface the HTTP bridge touches. */
export function fakeEngine(overrides = {}) {
  let progress
  let lastRun
  const state = { enabled: true, servers: ['223.5.5.5'], hosts: [], includeSubdomains: true, fallbackToSystem: true, ttlSeconds: 300, stats: {} }
  const engine = {
    state: () => state,
    stats: () => ({ pinned: 0, cacheHits: 0, failures: 0, fallbacks: 0 }),
    findings: () => [],
    statePath: () => '/offline/test-state.json',
    busy: () => false,
    progress: () => progress,
    lastRun: () => lastRun,
    beginProgress(hostname) {
      progress = { hostname, runId: 'offline-run-1', stage: 'starting' }
      return (patch) => {
        Object.assign(progress, patch)
        if (['done', 'failed', 'stopped'].includes(progress.stage)) lastRun = { ...progress }
      }
    },
    forget() { return undefined },
    setHosts() {},
    activeAddressFor() { return undefined },
    currentAddress() { return undefined },
    select(host, ip, options) {
      if (options?.testOnly !== false) throw new Error('test-only mode cannot apply an address')
      return { hostname: host, provider: options.provider, selected: ip }
    },
    async autoOptimize(hostname, options, report) {
      report?.({ stage: 'done', applied: false, testOnly: options.testOnly })
      return { hostname, provider: options.provider.provider, model: options.model, recommended: '127.0.0.1', testOnly: options.testOnly, applied: false }
    },
    async timeSelected(hostname, options) {
      return { hostname, ip: '127.0.0.1', runs: options.runs, summary: {}, stopped: false }
    },
    ...overrides,
  }
  return engine
}
