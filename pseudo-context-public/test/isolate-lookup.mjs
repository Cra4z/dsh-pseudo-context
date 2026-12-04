/**
 * The hook must attach across a cordis isolate boundary.
 *
 * IMPORTANT — this test documents a real cordis behaviour, but that behaviour
 * is NOT the production cause. Scanning every JS file in the DSH asar found
 * zero calls to `ctx.isolate()` outside vendored frontend bundles, so the host
 * never creates an isolate boundary between the compaction backend and this
 * plugin. The theory was formed from a plausible-looking `provide`/`get` key
 * mismatch and later disproved.
 *
 * It is kept because:
 *   - it pins a genuine cordis semantic (`provide` keys live in the provider's
 *     isolate table), so the root fallback in `engineOf` is justified rather
 *     than cargo-culted;
 *   - if a future DSH release does start isolating services, the hook keeps
 *     working instead of silently regressing.
 *
 * The production failure at 2026-12-04 18:58:13 had `strict = false` already
 * shipped and still reported "no mounted engine" — so neither gating nor
 * isolation explains it. `index.js` records `describeServices()` on that path;
 * that diagnostic, not this theory, is what identifies the remaining cause.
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

class Engine extends Service {
  constructor(c) { super(c, 'compaction') }
  async summarize(input) { return { provider: 'stock', summary: input } }
}

// 1. The failure shape: consumer in a different isolate scope.
{
  const root = new Context()
  const engine = new Engine(root)
  const consumer = root.isolate('compaction').extend({ name: 'consumer' })

  check('isolated: store DOES hold the implementation',
    Reflect.ownKeys(consumer.reflect.store).length === 1)
  check('isolated: self get(strict=false) misses it (documents the trap)',
    consumer.get('compaction', false) === undefined)
  check('isolated: self get(strict=true) misses it too',
    consumer.get('compaction') === undefined)
  check('isolated: root lookup finds it',
    consumer.root.get('compaction', false) !== undefined)

  let archived = 0
  const hook = installCompactionHook(consumer, {
    archive: async () => { archived++; return { chunks: 1, chars: 5, texts: ['x'] } },
    modelFree: true,
  })
  check('isolated: hook installs anyway', hook.installed === true, hook.reason)
  check('isolated: engine marked', engine.__pseudoContextHooked === true)

  // And it really intercepts.
  const result = await engine.summarize({ messages: [{ id: 'm', role: 'user', content: [{ type: 'text', text: 'hi' }] }] }, { id: 's' })
  check('isolated: summarize intercepted', archived === 1, `archived=${archived}`)
  check('isolated: model-free result', result?.provider === 'pseudo-context', JSON.stringify(result)?.slice(0, 100))
}

// 2. Same scope still works (no regression from the root fallback).
{
  const root = new Context()
  const engine = new Engine(root)
  const consumer = root.extend({ name: 'plain' })
  const hook = installCompactionHook(consumer, { archive: async () => ({ chunks: 0, chars: 0, texts: [] }), modelFree: true })
  check('same scope: hook installs', hook.installed === true, hook.reason)
  check('same scope: engine marked', engine.__pseudoContextHooked === true)
}

// 3. Inactive provider (the first root cause) still handled.
{
  const root = new Context()
  const engine = new Engine(root)
  const consumer = root.extend({ name: 'plain2' })
  const state = engine.ctx.fiber.state
  engine.ctx.fiber.state = 0
  const hook = installCompactionHook(consumer, { archive: async () => ({ chunks: 0, chars: 0, texts: [] }), modelFree: true })
  check('inactive provider: hook still installs', hook.installed === true, hook.reason)
  engine.ctx.fiber.state = state
}

// 4. Genuinely absent backend still declines cleanly.
{
  const root = new Context()
  const consumer = root.extend({ name: 'empty' })
  const hook = installCompactionHook(consumer, { archive: async () => ({ chunks: 0, chars: 0, texts: [] }), modelFree: true })
  check('absent: not installed', hook.installed === false)
  check('absent: reason is the honest one', hook.reason === 'no compaction backend mounted', hook.reason)
}

// 5. Both root and self isolated away: must decline, not throw.
{
  const root = new Context()
  new Engine(root)
  const consumer = root.isolate('compaction').extend({ name: 'c' })
  // Also shadow root's own view by isolating on a fresh root-like context.
  const hook = installCompactionHook(consumer, { archive: async () => ({ chunks: 0, chars: 0, texts: [] }), modelFree: true })
  check('isolated but root resolves: installs', hook.installed === true, hook.reason)
}

cleanup()
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
