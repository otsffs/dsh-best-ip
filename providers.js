// Read-only bridge to the target Harness's own default route and credentials.
// Never rewrites providers/default selection or invokes OAuth auth/refresh flows.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const PI_PACKAGE = '@deepseek-ai/dsh-llm-pi-ai'
const RECORD_PREFIX = 'llm-pi-ai/'
import { supportsBenchmarkApi } from './bench.js'
const text = (value) => typeof value === 'string' && value.trim() ? value.trim() : undefined
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const descend = (root, parts) => parts.reduce((value, key) => object(value) ? value[key] : undefined, root)
const error = (code, message) => Object.assign(new Error(message), { code })
let catalogPromise
let hostCatalog

// Reuse only the optional public SDK from the SAME installed Harness adapter.
// Complete custom profiles do not require this catalog and no dependency download
// or OS-specific command is performed. These are runtime paths, not author paths.
function runtimeAnchors() {
  const anchors = [import.meta.url]
  for (const directory of [process.env.DSH_PROFILE_DIR, process.env.DSH_HOME, process.cwd()]) {
    if (text(directory)) anchors.push(path.join(directory, 'package.json'))
  }
  if (text(process.argv[1])) {
    try { anchors.push(fs.realpathSync(process.argv[1])) } catch { /* no launch-file anchor */ }
  }
  if (text(process.resourcesPath)) {
    anchors.push(path.join(process.resourcesPath, 'app.asar', 'dsh', 'package.json'))
    anchors.push(path.join(process.resourcesPath, 'app', 'dsh', 'package.json'))
  }
  return anchors
}
function installedPackage(require, name) {
  for (const directory of require.resolve.paths(name) ?? []) {
    const filename = path.join(directory, name, 'package.json')
    try {
      const manifest = JSON.parse(fs.readFileSync(filename, 'utf8'))
      if (manifest.name === name) return { filename: fs.realpathSync(filename), manifest }
    } catch { /* next standard Node resolution directory */ }
  }
  return undefined
}
export function loadHostCatalog({ anchors, cache = anchors === undefined } = {}) {
  if (cache && catalogPromise) return catalogPromise
  const load = async () => {
    for (const anchor of anchors ?? runtimeAnchors()) {
      try {
        const adapter = installedPackage(createRequire(anchor), PI_PACKAGE)
        if (!adapter) continue
        const sdk = installedPackage(createRequire(adapter.filename), '@earendil-works/pi-ai')
        if (!sdk) continue
        const declaration = sdk.manifest.exports?.['./providers/all'] ?? sdk.manifest.exports?.['./providers/*']
        // Follow the declared PUBLIC import export. CJS require conditions do not
        // select pi-ai's import-only entry, even on Node versions supporting ESM.
        const entry = typeof declaration === 'string' ? declaration : declaration?.import
        if (typeof entry !== 'string' || !entry.startsWith('./')) continue
        const root = path.dirname(sdk.filename), filename = path.resolve(root, entry.replaceAll('*', 'all'))
        if (!filename.startsWith(root + path.sep)) continue
        const module = await import(pathToFileURL(filename).href)
        if (typeof module.getBuiltinModel === 'function' && typeof module.getBuiltinModels === 'function' && typeof module.builtinProviders === 'function') return module
      } catch { /* explicit profiles remain supported without native metadata */ }
    }
    return undefined
  }
  const result = load()
  if (cache) catalogPromise = result.then((value) => { hostCatalog = value; if (!value) catalogPromise = undefined; return value })
  return cache ? catalogPromise : result
}

export function createProviderAccess(ctx, { catalog, env = process.env } = {}) {
  let nativeCatalog = catalog
  const ready = async () => { if (nativeCatalog === undefined) nativeCatalog = await loadHostCatalog() }
  const readDefaultSelection = () => {
    try {
      const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
      const provider = text(selection?.provider), model = text(selection?.model)
      if (!provider) return undefined
      return { provider, ...(model ? { model } : {}),
        ...(text(selection?.reasoningEffort) ? { reasoningEffort: selection.reasoningEffort } : {}), source: 'default' }
    } catch { return undefined }
  }
  const readRows = () => {
    try { return ctx.get('configEditor')?.configuration?.() ?? [] } catch { return [] }
  }
  const readDirectory = () => {
    try { return ctx.get('llm')?.listConfigurableProviders?.() ?? [] } catch { return [] }
  }
  // settings.describe({ redactSecrets: true }) redacts the whole settings
  // document and is the expensive part of every profile enumeration. Cache it
  // briefly and flush it on the harness's settings/config/adapters events, so
  // a panel read does not repeat that work for each route or provider.
  const SETTINGS_CACHE_TTL_MS = 5000
  let descriptorCache = { at: 0, value: undefined }
  const readDescriptors = () => {
    if (descriptorCache.value !== undefined && Date.now() - descriptorCache.at < SETTINGS_CACHE_TTL_MS) return descriptorCache.value
    try {
      const value = ctx.get('settings')?.describe?.({ redactSecrets: true }) ?? []
      descriptorCache = { at: Date.now(), value }
      return value
    } catch { return [] }
  }
  const flushSettingsCache = () => { descriptorCache = { at: 0, value: undefined } }

  const ownerRows = () => readRows().filter(({ entry }) => entry?.options?.name === PI_PACKAGE)

  /**
   * Resolve one provider profile by id, whether or not it is the current
   * default. Configuration lives in pi-ai rows under `providers.<id>`; the
   * adapter directory only adds displayName, settingsNs and nativeAuth
   * metadata. `model` follows the default selection only for the provider the
   * selection names; every other provider relies on its own model list.
   */
  function readProviderProfile(id, { owners = ownerRows(), directory = readDirectory().find((entry) => entry.provider === id), selection = readDefaultSelection(), descriptors = readDescriptors() } = {}) {
    const model = selection?.provider === id ? text(selection.model) : undefined
    const rows = owners
    const owner = directory
      ? rows.find(({ entry }) => [entry?.options?.id, entry?.id].includes(directory.settingsNs))
      : rows.find(({ override, inherited }) => object(descend({ ...inherited, ...override }, ['providers', id])))
    if (!owner) {
      return { provider: id, model, displayName: directory?.displayName ?? id,
        benchmarkError: 'UNSUPPORTED_ADAPTER', models: model ? [model] : [] }
    }
    const { entry, override, inherited } = owner
    const namespace = directory?.settingsNs ?? entry?.options?.id ?? entry?.id
    const descriptor = descriptors.find((item) => item.ns === namespace)
    const profilePath = directory?.settingsPath ?? ['providers', id]
    const live = descriptor ? descend(descriptor.value, profilePath) : undefined
    const raw = descend({ ...inherited, ...override }, profilePath)
    if (!object(live) && !object(raw)) return { provider: id, model, displayName: directory?.displayName ?? id, benchmarkError: 'NO_ACTIVE_PROVIDER' }
    const profile = object(live) ? live : raw
    // A provider from another adapter must not be interpreted as pi-ai config.
    if (directory && (profilePath.length !== 2 || profilePath[0] !== 'providers' || profilePath[1] !== id)) {
      return { provider: id, model, displayName: directory.displayName ?? id,
        benchmarkError: 'UNSUPPORTED_ADAPTER', models: model ? [model] : [] }
    }
    const native = nativeCatalog ?? hostCatalog
    let nativeModel, nativeModels = [], nativeProvider
    try {
      nativeModel = model ? native?.getBuiltinModel(id, model) : undefined
      nativeModels = native?.getBuiltinModels(id) ?? []
      nativeProvider = native?.builtinProviders().find((item) => item.id === id)
    } catch { /* unresolved native metadata is not a guessed protocol */ }
    const apis = new Set(nativeModels.map((entry) => text(entry.api)).filter(Boolean))
    const api = text(profile.api) ?? text(nativeModel?.api) ?? (apis.size === 1 ? [...apis][0] : undefined)
    const baseURL = text(profile.baseURL) ?? text(nativeModel?.baseUrl) ?? text(nativeProvider?.baseUrl) ?? text(directory?.defaultBaseURL)
    const models = (Array.isArray(profile.models) ? profile.models : []).map((entry) => text(entry?.id)).filter(Boolean)
    const result = {
      provider: id, model, displayName: text(profile.displayName) ?? directory?.displayName ?? id,
      api, baseURL, models: models.length ? models : model ? [model] : [],
      apiKeyEnv: text(profile.apiKeyEnv), credentialKey: `${RECORD_PREFIX}${id}`,
      nativeAuth: directory?.nativeAuth,
      baseURLEnv: Array.isArray(directory?.baseURLEnv) ? directory.baseURLEnv : text(directory?.baseURLEnv) ? [directory.baseURLEnv] : [],
    }
    if (model && (models.length > 0 ? !models.includes(model) : nativeModel?.id !== model)) result.benchmarkError = 'UNKNOWN_MODEL'
    else if (directory?.error) result.benchmarkError = 'PROVIDER_ERROR'
    else if (!api || !baseURL || /\{[^}]+\}/.test(baseURL)) result.benchmarkError = 'UNRESOLVED_ENDPOINT'
    else if (!supportsBenchmarkApi(api)) result.benchmarkError = 'UNSUPPORTED_PROTOCOL'
    else {
      try { if (new URL(baseURL).protocol !== 'https:') result.benchmarkError = 'HTTPS_REQUIRED' }
      catch { result.benchmarkError = 'UNRESOLVED_ENDPOINT' }
    }
    // Native auth may replace a catalog endpoint. Never pin a known alternate
    // environment-based endpoint while claiming the displayed default is exact.
    if (!result.apiKeyEnv && result.baseURLEnv.some((ref) => text(env[ref]))) result.benchmarkError = 'DYNAMIC_ENDPOINT'
    try {
      const llm = ctx.get('llm')
      if (typeof llm?.listProviders === 'function' && !llm.listProviders().some((provider) => provider.id === id)) result.benchmarkError = 'NO_ACTIVE_PROVIDER'
    } catch { result.benchmarkError = 'NO_ACTIVE_PROVIDER' }
    return result
  }

  // A provider entry must be a non-empty object to be a configured route. `{}`
  // and `null` are legacy placeholders that cannot resolve a model; any other
  // pi-ai profile field (even just `headers`, `modelOverrides`, `compat` or
  // `displayName`) is a legitimate configuration, often paired with a stored
  // credential record, and must stay selectable.
  const hasProviderConfig = (value) => object(value) && Object.keys(value).length > 0

  /** Every CONFIGURED provider — exactly the usable ids in the pi-ai rows'
   * `providers` maps — not the adapter directory's whole builtin catalog, not
   * null/empty placeholders, and not only the current default selection. The
   * directory only contributes metadata. */
  function readProviderProfiles() {
    const owners = ownerRows()
    const directory = readDirectory()
    const selection = readDefaultSelection()
    // settings.describe redacts the whole document; compute it once per
    // enumeration rather than once per provider.
    const descriptors = readDescriptors()
    const ids = new Set()
    for (const { override, inherited } of owners) {
      // `object()` is a predicate, not identity: test the merged row, then read
      // its `providers` map separately.
      const merged = { ...inherited, ...override }
      const providers = object(merged) ? merged.providers : undefined
      if (object(providers)) {
        for (const id of Object.keys(providers)) {
          if (text(id) && hasProviderConfig(providers[id])) ids.add(id)
        }
      }
    }
    const out = new Map()
    for (const id of ids) {
      out.set(id, readProviderProfile(id, {
        owners,
        directory: directory.find((entry) => entry.provider === id),
        selection,
        descriptors,
      }))
    }
    return out
  }

  // Credential probes can be slow (several backend reads per provider) and
  // /state reports one availability per configured provider on every panel
  // load, so memoize the verdicts for a short window. The panel re-reads state
  // after every action, so staleness stays brief; `flushAuthCache` invalidates
  // immediately when the harness reports a credential change.
  const AUTH_CACHE_TTL_MS = 15000
  const authCache = new Map()
  function flushAuthCache() { authCache.clear() }

  async function describeAuth(profile) {
    if (!profile) return { authType: 'unknown', reasonCode: 'NO_DEFAULT_PROVIDER' }
    const cacheKey = profile.apiKeyEnv ?? profile.credentialKey ?? profile.provider
    const cached = authCache.get(cacheKey)
    if (cached !== undefined && Date.now() - cached.at < AUTH_CACHE_TTL_MS) return cached.auth
    const auth = await describeAuthUncached(profile)
    authCache.set(cacheKey, { at: Date.now(), auth })
    return auth
  }

  async function describeAuthUncached(profile) {
    if (!profile) return { authType: 'unknown', reasonCode: 'NO_DEFAULT_PROVIDER' }
    const credentials = ctx.get('credentials')
    if (profile.apiKeyEnv) {
      try {
        const info = credentials?.describe ? await credentials.describe(profile.apiKeyEnv) : { configured: Boolean(text(env[profile.apiKeyEnv])) }
        return { authType: 'api-key', ref: profile.apiKeyEnv, ...(!info.configured ? { reasonCode: 'MISSING_CREDENTIAL' } : {}) }
      } catch { return { authType: 'unknown', reasonCode: 'UNRESOLVED_AUTH' } }
    }
    if (!profile.credentialKey) return { authType: 'unknown', reasonCode: 'UNRESOLVED_AUTH' }
    if (!credentials?.describeRecord) return { authType: 'unknown', reasonCode: 'UNRESOLVED_AUTH' }
    let record
    try { record = await credentials.describeRecord(profile.credentialKey) }
    catch { return { authType: 'unknown', reasonCode: 'UNRESOLVED_AUTH' } }
    if (record?.configured && record.kind === 'grant') return { authType: 'oauth', reasonCode: 'OAUTH_UNSUPPORTED' }
    if (record?.configured && record.kind === 'api-key') return { authType: 'api-key', record: true }
    // Only plain API-key environment names can be used as bearer/x-api-key.
    // OAuth tokens, AWS profiles/files and specialized native auth are not guessed.
    const hints = [...new Set([...(profile.nativeAuth?.env ?? []), ...(profile.provider === 'anthropic' ? ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN'] : [])])]
    for (const ref of hints.filter((ref) => typeof ref === 'string' && !/_API_KEY$/.test(ref) && (profile.provider !== 'anthropic' || /^ANTHROPIC_(AUTH|OAUTH)_TOKEN$/.test(ref)))) {
      try {
        const info = credentials?.describe ? await credentials.describe(ref) : { configured: Boolean(text(env[ref])) }
        if (info.configured) return /OAUTH/i.test(ref) ? { authType: 'oauth', reasonCode: 'OAUTH_UNSUPPORTED' } : { authType: 'unknown', reasonCode: 'UNRESOLVED_AUTH' }
      } catch { return { authType: 'unknown', reasonCode: 'UNRESOLVED_AUTH' } }
    }
    const refs = hints.filter((ref) => typeof ref === 'string' && /_API_KEY$/.test(ref) && !/OAUTH/i.test(ref))
    const configured = []
    for (const ref of refs) {
      try {
        const info = credentials?.describe ? await credentials.describe(ref) : { configured: Boolean(text(env[ref])) }
        if (info.configured) configured.push(ref)
      } catch { return { authType: 'unknown', reasonCode: 'UNRESOLVED_AUTH' } }
    }
    if (configured.length === 1) return { authType: 'api-key', ref: configured[0] }
    return { authType: 'unknown', reasonCode: configured.length > 1 ? 'UNRESOLVED_AUTH' : 'MISSING_CREDENTIAL' }
  }

  async function describeBenchmark(profile, model = profile?.model) {
    const auth = await describeAuth(profile)
    // An explicit model must exist in the provider's configured model list;
    // otherwise a typo would start a paid run of guaranteed failing requests.
    // UNKNOWN_MODEL from the profile only describes the default-selection model,
    // so an explicit valid model for the same provider is not blocked by it.
    const unknownModel = Array.isArray(profile?.models) && profile.models.length > 0 &&
      model !== undefined && !profile.models.includes(model)
    const profileError = profile?.benchmarkError === 'UNKNOWN_MODEL' ? undefined : profile?.benchmarkError
    const reasonCode = auth.authType === 'oauth' ? 'OAUTH_UNSUPPORTED'
      : !model ? 'NO_MODEL'
      : unknownModel ? 'UNKNOWN_MODEL'
      : profileError ?? auth.reasonCode
    return { supported: !reasonCode, authType: auth.authType, ...(reasonCode ? { reasonCode } : {}) }
  }

  async function resolveApiKey(profile) {
    const auth = await describeAuth(profile)
    if (auth.authType === 'oauth') throw error('OAUTH_UNSUPPORTED', 'OAuth providers are not supported for speed testing yet')
    if (auth.reasonCode) throw error(auth.reasonCode, 'no usable API-key authentication is configured for the default provider')
    if (profile?.benchmarkError) throw error(profile.benchmarkError, 'the provider endpoint or protocol cannot be safely benchmarked')
    const credentials = ctx.get('credentials')
    let key
    if (auth.ref) {
      // An explicit reference wins over a stored grant. If absent, fail loudly;
      // never fall back to OAuth or a different stored credential.
      if (credentials?.resolve) key = (await credentials.resolve(auth.ref))?.value
      else key = env[auth.ref]
    } else if (auth.record) {
      if (!credentials?.readRecord) throw error('UNRESOLVED_AUTH', 'native API-key credentials cannot be read by this Harness version')
      const record = await credentials.readRecord(profile.credentialKey)
      if (record?.kind === 'grant') throw error('OAUTH_UNSUPPORTED', 'OAuth providers are not supported for speed testing yet')
      if (record?.kind === 'api-key') key = record.key
      // A native env bundle is not necessarily a generic API key. Refuse it.
      if (!text(key)) throw error('UNRESOLVED_AUTH', 'this native credential has no direct API key; configure an API-key reference for speed testing')
    }
    if (!text(key)) throw error(auth.reasonCode ?? 'MISSING_CREDENTIAL', 'no API key could be resolved for the provider')
    profile.authType = 'api-key'
    return key
  }

  function isCurrentDefault(profile, model = profile?.model) {
    const selection = readDefaultSelection()
    if (!selection || !profile || selection.provider !== profile.provider || selection.model !== model) return false
    const current = readProviderProfiles().get(selection.provider)
    return !current?.benchmarkError && current?.baseURL === profile?.baseURL && current?.api === profile?.api && current?.apiKeyEnv === profile?.apiKeyEnv
  }
  return { ready, readDefaultSelection, readProviderProfiles, describeAuth, describeBenchmark, resolveApiKey, isCurrentDefault, flushAuthCache, flushSettingsCache }
}

export function createDefaultFollower(engine, access, getConfig) {
  let revision = 0, disposed = false, lastTarget
  // Last observed per-provider configuration signature. A running measurement
  // is cancelled only when its OWN provider's profile changed (or its
  // credentials were just updated), never merely because it is not the
  // default provider or because the default selection moved.
  let lastProfileSignatures
  let lastExtras
  const profileSignature = (profile) => JSON.stringify([
    profile?.provider, profile?.baseURL ?? '', profile?.api ?? '', profile?.apiKeyEnv ?? '',
    profile?.credentialKey ?? '', profile?.models ?? [], profile?.model ?? '', profile?.benchmarkError ?? '',
  ])
  async function refresh({ credentialsChanged = false, affectedProviders } = {}) {
    if (disposed) return []
    const generation = ++revision
    await access.ready?.()
    if (disposed || generation !== revision) return []
    const selection = access.readDefaultSelection()
    const profiles = access.readProviderProfiles()
    const profile = selection ? profiles.get(selection.provider) : undefined
    const extras = [...new Set((getConfig()?.extraHosts ?? []).map((host) => String(host).trim().toLowerCase()).filter(Boolean))]
    const target = JSON.stringify([selection?.provider, selection?.model, profile?.baseURL, profile?.api, profile?.apiKeyEnv, profile?.benchmarkError])
    const targetChanged = lastTarget !== undefined && lastTarget !== target
    if (lastTarget !== target || credentialsChanged) {
      // Remove the old managed scope before waiting for auth metadata. No lookup,
      // provider mutation or test runs as a side effect of following the default.
      engine.setHosts(extras, new Map())
      lastTarget = target
    }
    const run = engine.progress?.()
    if (engine.busy?.() && run?.provider) {
      const runProfile = profiles.get(run.provider)
      const currentSignature = runProfile === undefined ? undefined : profileSignature(runProfile)
      const previousSignature = lastProfileSignatures?.get(run.provider)
      const profileChanged = previousSignature !== undefined && currentSignature !== previousSignature
      // credentialsChanged is only broadcast by this plugin for credentials
      // matching a configured provider; affectedProviders narrows it to those.
      const credentialsAffected = Boolean(credentialsChanged) && (
        !Array.isArray(affectedProviders) || affectedProviders.includes(run.provider))
      const runHost = run.hostname
      const hostRemovedFromExtras = Array.isArray(lastExtras) && typeof runHost === 'string' &&
        lastExtras.includes(runHost) && !extras.includes(runHost)
      if (!runProfile || profileChanged || credentialsAffected || hostRemovedFromExtras) {
        engine.stop(run.runId)
      }
    }
    const hosts = new Set(extras)
    const bindings = new Map()
    const bind = (id, host) => {
      hosts.add(host)
      const list = bindings.get(host) ?? []
      if (!list.includes(id)) list.push(id)
      bindings.set(host, list)
    }
    if (profile) {
      let host
      try { host = new URL(profile.baseURL).hostname.replace(/^\[|\]$/g, '').toLowerCase() } catch { /* unresolved endpoint */ }
      const availability = await access.describeBenchmark(profile)
      if (disposed || generation !== revision) return []
      if (host && availability.authType === 'oauth') { /* never routed */ }
      else if (host && availability.supported && access.isCurrentDefault(profile)) bind(profile.provider, host)
    }
    // Providers with an explicit measured selection keep routing even when they
    // are not the current default, so the panel can optimize any configured
    // provider and its chosen address stays applied.
    for (const finding of engine.findings?.() ?? []) {
      const id = finding?.provider
      const host = finding?.hostname
      if (!text(id) || !text(host) || !/^\d{1,3}(\.\d{1,3}){3}$/.test(String(finding.selected ?? ''))) continue
      if (bindings.get(host)?.includes(id)) continue
      const other = profiles.get(id)
      if (other === undefined) continue
      const auth = await access.describeAuth?.(other)
      if (auth?.authType === 'oauth') continue
      bind(id, host)
    }
    engine.setHosts([...hosts], bindings)
    lastProfileSignatures = new Map([...profiles].map(([id, entry]) => [id, profileSignature(entry)]))
    lastExtras = [...extras]
    return [...hosts]
  }
  return { refresh, dispose() { disposed = true; revision++ } }
}
