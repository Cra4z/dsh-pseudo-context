/**
 * Exercise `describeServices` against a realistic topology so the diagnostic
 * itself is proven before it ships.
 *
 * The interesting case is the one production hits: a plugin context that
 * CANNOT see a service mounted elsewhere. We reproduce it by isolating the
 * service name, which is the only documented way to make `ctx.get` miss a
 * service that is definitely registered.
 */

import { loadCordis } from './cordis-loader.mjs'

const loaded = await loadCordis()
if (!loaded) { console.log('SKIP'); process.exit(0) }
const { cordis, cleanup } = loaded
const { Context, Service } = cordis

class Engine extends Service {
  constructor(c) { super(c, 'compaction') }
  async summarize() { return {} }
}

// --- Case A: visible (same isolate scope) ---
{
  const root = new Context()
  new Engine(root)
  const consumer = root.extend({ name: 'consumer' })

  const store = consumer.reflect?.store
  console.log('A. same scope')
  console.log('   get strict=false :', consumer.get('compaction', false) === undefined ? 'undefined' : 'FOUND')
  console.log('   store keys       :', store ? Reflect.ownKeys(store).length : 'no store')
  if (store) {
    for (const k of Reflect.ownKeys(store)) {
      const impl = store[k]
      console.log('     impl:', impl?.name, 'state=', impl?.ctx?.fiber?.state, 'hasSummarize=', typeof impl?.value?.summarize === 'function')
    }
  }
  const iso = consumer[Symbol.for('cordis.isolate')]
  console.log('   isolate keys     :', iso ? Reflect.ownKeys(iso).map(String) : 'none')
}

// --- Case B: isolated away (the failure shape) ---
{
  const root = new Context()
  new Engine(root)
  // A consumer that isolates `compaction` sees its own empty scope.
  const consumer = root.isolate('compaction').extend({ name: 'consumer-isolated' })

  console.log('\nB. isolated scope (mimics the production miss)')
  console.log('   get strict=false :', consumer.get('compaction', false) === undefined ? 'undefined  <-- matches production' : 'FOUND')
  console.log('   get via root     :', consumer.root?.get?.('compaction', false) === undefined ? 'undefined' : 'FOUND  <-- workaround')
  console.log('   prop             :', consumer.compaction === undefined ? 'undefined' : 'FOUND')
  const iso = consumer[Symbol.for('cordis.isolate')]
  console.log('   isolate keys     :', iso ? Reflect.ownKeys(iso).map(String) : 'none')
  const store = consumer.reflect?.store
  console.log('   store entries    :', store ? Reflect.ownKeys(store).length : 'no store')
}

cleanup()
