/**
 * Why does `reflect.store` hold several implementations that `get` cannot
 * reach?
 *
 * `ReflectService.provide` (cordis 4.1.0, lib/index.js:1389-1390):
 *
 *   this.ctx.root[symbols.isolate][name] ??= Symbol(name)
 *   const key = this.ctx[symbols.isolate][name]
 *   this.store[key] = impl
 *
 * The key is seeded into the ROOT table but READ from the provider's own
 * table. Those agree only when the provider's table inherits from root's.
 * The loader breaks that assumption per entry
 * (cordis-plugin-loader/src/config/isolate.ts):
 *
 *   entry.ctx[Context.isolate] = Object.create(entry.ctx[Context.isolate])
 *
 * so an entry whose chain does not reach root provides under `undefined`
 * (or under a symbol root never learned about), and the registration becomes
 * unreachable by name.
 *
 * Production evidence: `compaction-hook.json` diagnostics show
 *   registered: 4 × { name: "compaction", fiberState: 2, hasSummarize: true }
 *   probes:     every lookup => "undefined"
 *   isolateKeys: []
 */

import { loadCordis } from './cordis-loader.mjs'

const loaded = await loadCordis()
if (!loaded) { console.log('SKIP'); process.exit(0) }
const { cordis, cleanup } = loaded
const { Context, Service } = cordis

const ISO = Symbol.for('cordis.isolate')

class Engine extends Service {
  constructor(c) { super(c, 'compaction') }
  async summarize() { return {} }
}

// Case 1: provider table detached from root — the production shape.
{
  const root = new Context()
  // Loader-like entry: own table that does NOT inherit from root's.
  const entry = root.extend({ name: 'entry' })
  entry[ISO] = Object.create(null) // detached

  console.log('case 1: detached isolate table')
  console.log('  root[ISO] keys   :', Reflect.ownKeys(root[ISO]).map(String))
  console.log('  entry[ISO] keys  :', Reflect.ownKeys(entry[ISO]).map(String))
  console.log('  entry[ISO].compaction =', String(entry[ISO].compaction))

  const engine = new Engine(entry)
  console.log('  store keys       :', Reflect.ownKeys(entry.reflect.store).map(String))
  console.log('  store[undefined]?', entry.reflect.store[undefined] !== undefined)
  console.log('  entry.get(false) :', entry.get('compaction', false) === undefined ? 'undefined' : 'FOUND')
  console.log('  root.get(false)  :', root.get('compaction', false) === undefined ? 'undefined' : 'FOUND')
  console.log('  engine reachable via name?', entry.get('compaction', false) === engine)
}

// Case 2: two providers, second one detached — does store accumulate?
{
  const root = new Context()
  const a = root.extend({ name: 'a' })
  const b = root.extend({ name: 'b' })
  b[ISO] = Object.create(null)

  new Engine(a)
  try { new Engine(b) } catch (e) { console.log('\ncase 2: second provide threw:', e.message) }
  console.log('case 2: store keys:', Reflect.ownKeys(a.reflect.store).map(String))
}

// Case 3: can we recover the engine WITHOUT the name?
{
  const root = new Context()
  const entry = root.extend({ name: 'entry' })
  entry[ISO] = Object.create(null)
  const engine = new Engine(entry)

  console.log('\ncase 3: recovery without the name')
  const store = entry.reflect.store
  const candidates = []
  for (const k of Reflect.ownKeys(store)) {
    const impl = store[k]
    if (impl && typeof impl.value?.summarize === 'function') {
      candidates.push({ key: String(k), name: impl.name, state: impl.ctx?.fiber?.state })
    }
  }
  console.log('  impls with summarize:', JSON.stringify(candidates))
  const found = candidates.length > 0 ? store[Reflect.ownKeys(store).find((k) => store[k] === engine)] ?? engine : null
  console.log('  recovered identity  :', found === engine)
}

cleanup()
