/**
 * Regression: attach even when the registration is unreachable by name.
 *
 * Root cause, read from the upstream sources rather than guessed:
 *
 *   // cordis 4.1.0, lib/index.js:1389-1390
 *   this.ctx.root[symbols.isolate][name] ??= Symbol(name)
 *   const key = this.ctx[symbols.isolate][name]
 *   this.store[key] = impl
 *
 *   // cordis-plugin-loader/src/config/isolate.ts
 *   entry.ctx[Context.isolate] = Object.create(entry.ctx[Context.isolate])
 *
 * The key is seeded into root's table but read from the provider's table. When
 * the loader hands an entry a detached table, `key` is undefined and the
 * implementation is filed under the string `"undefined"` — the name resolves
 * nowhere, root included.
 *
 * Production evidence (`compaction-hook.json`, 2026-12-04 19:09:39):
 *   registered  : 4 × { name: "compaction", fiberState: 2, hasSummarize: true }
 *   probes      : all lookups undefined
 *   isolateKeys : []
 *
 * The fix scans the store for an entry that names itself `compaction` and owns
 * a `summarize` method.
 */

import { loadCordis } from './cordis-loader.mjs'
import { installCompactionHook } from '../lib/compaction.js'

let pass = 0
let fail = 0
function check(name, ok, detail) {
  if (ok) { pass++; console.log(`  ok   ${name}`) }
  else { fail++; console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const loaded = await loadCordis()
if (!loaded) { console.log('SKIP: cordis unavailable'); process.exit(0) }
const { cordis, cleanup } = loaded
const { Context, Service } = cordis
const ISO = Symbol.for('cordis.isolate')

class Engine extends Service {
  constructor(c) { super(c, 'compaction') }
  async summarize(input) { return { provider: 'stock', summary: input } }
}

// 1. The production shape: detached isolate table, registration filed under
//    the string key "undefined".
{
  const root = new Context()
  const entry = root.extend({ name: 'entry' })
  entry[ISO] = Object.create(null) // detach from root, as the loader can

  const engine = new Engine(entry)

  check('detached: store holds the impl under a non-symbol key',
    Reflect.ownKeys(entry.reflect.store).length === 1
    && typeof Reflect.ownKeys(entry.reflect.store)[0] === 'string')
  check('detached: name lookup misses (documents the trap)',
    entry.get('compaction', false) === undefined)
  check('detached: root lookup misses too',
    root.get('compaction', false) === undefined)
  check('detached: impl still names itself compaction',
    entry.reflect.store[Reflect.ownKeys(entry.reflect.store)[0]]?.name === 'compaction')

  let archived = 0
  const hook = installCompactionHook(entry, {
    archive: async () => { archived++; return { chunks: 1, chars: 5, texts: ['x'] } },
    modelFree: true,
  })
  check('detached: hook installs anyway', hook.installed === true, hook.reason)
  check('detached: engine marked', engine.__pseudoContextHooked === true)

  const result = await engine.summarize(
    { messages: [{ id: 'm', role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
    { id: 's' },
  )
  check('detached: summarize intercepted', archived === 1, `archived=${archived}`)
  check('detached: model-free result', result?.provider === 'pseudo-context', JSON.stringify(result)?.slice(0, 90))
}

// 2. Normal topology must keep working through the fast path.
{
  const root = new Context()
  const engine = new Engine(root)
  const ctx = root.extend({ name: 'plugin' })
  const hook = installCompactionHook(ctx, { archive: async () => ({ chunks: 0, chars: 0, texts: [] }), modelFree: true })
  check('normal: installs', hook.installed === true, hook.reason)
  check('normal: marked', engine.__pseudoContextHooked === true)
}

// 3. Inactive provider fiber (transient during compaction) still attaches.
{
  const root = new Context()
  const engine = new Engine(root)
  const ctx = root.extend({ name: 'plugin' })
  const state = engine.ctx.fiber.state
  engine.ctx.fiber.state = 0
  const hook = installCompactionHook(ctx, { archive: async () => ({ chunks: 0, chars: 0, texts: [] }), modelFree: true })
  check('inactive fiber: installs', hook.installed === true, hook.reason)
  engine.ctx.fiber.state = state
}

// 4. An unrelated service must NOT be mistaken for the backend.
{
  const root = new Context()
  const entry = root.extend({ name: 'entry' })
  entry[ISO] = Object.create(null)
  class Other extends Service {
    constructor(c) { super(c, 'somethingElse') }
    async summarize() { return {} } // same shape, different name
  }
  new Other(entry)
  const hook = installCompactionHook(entry, { archive: async () => ({ chunks: 0, chars: 0, texts: [] }), modelFree: true })
  check('look-alike service: declines', hook.installed === false, hook.reason)
  check('look-alike service: honest reason', hook.reason === 'no compaction backend mounted', hook.reason)
}

// 5. Genuinely empty host declines cleanly.
{
  const root = new Context()
  const ctx = root.extend({ name: 'plugin' })
  const hook = installCompactionHook(ctx, { archive: async () => ({ chunks: 0, chars: 0, texts: [] }), modelFree: true })
  check('absent: declines', hook.installed === false)
}

cleanup()
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
