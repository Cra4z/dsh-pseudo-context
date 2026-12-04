/**
 * Reproduce the loader's per-entry isolate table.
 *
 * From `@deepseek-ai/cordis-plugin-loader/src/config/isolate.ts`:
 *
 *   ctx.on('loader/entry-init', (entry) => {
 *     entry.ctx[Context.isolate] = Object.create(entry.ctx[Context.isolate])
 *   })
 *
 * So every loader entry gets its OWN isolate table, prototypally inheriting
 * from its parent entry's table — not from the root context. Meanwhile
 * `ReflectService.provide` writes the key into `this.ctx.root[symbols.isolate]`.
 *
 * Two sibling entries therefore have different tables and different (or
 * missing) keys for the same service name, so `get` misses even though
 * `reflect.store` holds a live implementation.
 *
 * This test models that topology to find which lookup actually crosses it.
 */

import { loadCordis } from './cordis-loader.mjs'

const loaded = await loadCordis()
if (!loaded) { console.log('SKIP'); process.exit(0) }
const { cordis, cleanup } = loaded
const { Context, Service } = cordis

const ISO = Symbol.for('cordis.isolate')

/** Mimic the loader: give an entry its own isolate table. */
function asEntry(parentCtx) {
  const ctx = parentCtx.extend({ name: 'entry' })
  ctx[ISO] = Object.create(parentCtx[ISO])
  return ctx
}

class Engine extends Service {
  constructor(c) { super(c, 'compaction') }
  async summarize() { return {} }
}

// Root provides a couple of unrelated services, like dsh-base does.
const root = new Context()

// The loader mounts each bundle entry under the root, each with its own table.
const backendEntry = asEntry(root)
const pluginEntry = asEntry(root)

// Backend mounts its service inside its entry.
const engine = new Engine(backendEntry)

console.log('root        isolate keys:', Reflect.ownKeys(root[ISO]).map(String))
console.log('backendEntry isolate keys:', Reflect.ownKeys(backendEntry[ISO]).map(String))
console.log('pluginEntry  isolate keys:', Reflect.ownKeys(pluginEntry[ISO]).map(String))

const keyOf = (c) => c[ISO]['compaction']
console.log('\nkey compaction:')
console.log('  root        :', String(keyOf(root)))
console.log('  backendEntry:', String(keyOf(backendEntry)))
console.log('  pluginEntry :', String(keyOf(pluginEntry)))
console.log('  equal(root, backendEntry) :', keyOf(root) === keyOf(backendEntry))
console.log('  equal(root, pluginEntry)  :', keyOf(root) === keyOf(pluginEntry))

console.log('\nstore contents:')
for (const k of Reflect.ownKeys(pluginEntry.reflect.store)) {
  const impl = pluginEntry.reflect.store[k]
  console.log(`  ${String(k)} -> name=${impl?.name} state=${impl?.ctx?.fiber?.state}`)
}

console.log('\nlookups from pluginEntry:')
for (const [label, fn] of [
  ['pluginEntry.get(strict=false)', () => pluginEntry.get('compaction', false)],
  ['pluginEntry.get(strict=true) ', () => pluginEntry.get('compaction')],
  ['pluginEntry.root.get(false)  ', () => pluginEntry.root.get('compaction', false)],
  ['backendEntry.get(false)      ', () => backendEntry.get('compaction', false)],
  ['root.get(false)              ', () => root.get('compaction', false)],
]) {
  try {
    const v = fn()
    console.log(`  ${label}: ${v === undefined ? 'undefined' : 'FOUND'}`)
  } catch (e) {
    console.log(`  ${label}: threw ${e.message}`)
  }
}

cleanup()
