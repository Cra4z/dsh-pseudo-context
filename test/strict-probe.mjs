/**
 * Confirm the root cause of "compaction/start without a mounted engine".
 *
 * cordis `ctx.get(name, strict = true)` skips any implementation whose
 * providing fiber is not ACTIVE (`impl.ctx.fiber.state !== 2`). The event
 * listener runs while the backend fiber is in a transient state, so the strict
 * lookup returns undefined even though the service exists and is working.
 *
 * `ctx.get(name, false)` bypasses the activity gate.
 */

import { loadCordis } from './cordis-loader.mjs'

const loaded = await loadCordis()
if (!loaded) { console.log('SKIP'); process.exit(0) }
const { cordis, cleanup } = loaded
const { Context, Service } = cordis

const root = new Context()
class Engine extends Service {
  constructor(c) { super(c, 'compaction') }
  summarize() { return 'stock' }
}
const engine = new Engine(root)

const probe = root.extend({ name: 'probe' })
const impl = probe.reflect._getImpl?.('compaction', false)

console.log('engine fiber state       :', engine.ctx.fiber.state)
console.log('_getImpl(strict=false)   :', impl === undefined ? 'undefined' : 'FOUND')
console.log('_getImpl(strict=true)    :', probe.reflect._getImpl?.('compaction', true) === undefined ? 'undefined' : 'FOUND')
console.log('get(name)      [strict]  :', probe.get('compaction') === undefined ? 'undefined' : 'FOUND')
console.log('get(name,false)[loose]   :', probe.get('compaction', false) === undefined ? 'undefined' : 'FOUND')

// Now simulate a non-active provider fiber and re-check both lookups.
if (impl) {
  const originalState = engine.ctx.fiber.state
  engine.ctx.fiber.state = 0 // treat as not-yet-active
  console.log('\n--- provider fiber forced to state 0 ---')
  console.log('get(name)      [strict]  :', probe.get('compaction') === undefined ? 'undefined  <-- the production bug' : 'FOUND')
  console.log('get(name,false)[loose]   :', probe.get('compaction', false) === undefined ? 'undefined' : 'FOUND  <-- the fix')
  console.log('typeof summarize via loose:', typeof probe.get('compaction', false)?.summarize)
  engine.ctx.fiber.state = originalState
}

cleanup()
