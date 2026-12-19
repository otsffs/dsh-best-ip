// Standalone offline check for provider enumeration and availability.
// Prints a short report and exits non-zero when the selector would be wrong.
// Run: node test/offline-providers.mjs
import assert from 'node:assert/strict'
import { createProviderAccess } from '../providers.js'
import { buildContext, stubCatalog } from './fixture.mjs'

const { ctx, calls } = buildContext()
const access = createProviderAccess(ctx, { catalog: stubCatalog(), env: {} })
const profiles = access.readProviderProfiles()
const ids = [...profiles.keys()].sort()
console.log('providers:', ids)

const expected = ['commandcode', 'opendesign', 'qwen', 'zai-coding-cn']
assert.deepEqual(ids, expected, 'selector must list exactly the providers configured in pi-ai rows')

for (const profile of profiles.values()) {
  const model = profile.model ?? profile.models[0]
  const availability = await access.describeBenchmark(profile, model)
  console.log(`${profile.provider} [${profile.displayName}] models=${JSON.stringify(profile.models)} baseURL=${profile.baseURL ?? '(missing)'} api=${profile.api ?? '(missing)'} availability=${JSON.stringify(availability)}`)
  assert.equal(profile.benchmarkError, undefined, `${profile.provider} has no configuration error`)
  assert.equal(availability.supported, true, `${profile.provider} is supported with stub credentials`)
  assert.ok(profile.models.length > 0, `${profile.provider} lists at least one model`)
}

// Every credential probe is exercised once and the second pass is served from cache.
assert.equal(calls.describe.length + calls.describeRecord.length, 4, 'one credential probe per configured provider')
const again = [...profiles.values()].map((profile) => access.describeBenchmark(profile, profile.model ?? profile.models[0]))
await Promise.all(again)
assert.equal(calls.describe.length + calls.describeRecord.length, 4, 'availability is cached between reads')
console.log('offline provider check: ok')
