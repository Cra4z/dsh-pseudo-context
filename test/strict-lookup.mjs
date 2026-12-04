/**
 * Regression: the compaction hook must attach even when the backend fiber is
 * not ACTIVE at lookup time.
 *
 * Production evidence (2026-12-04 18:35:36, session-7ec4b24c):
 *   compaction-hook.json => { via: "event", installed: false,
 *                             reason: "compaction/start without a mounted engine" }
 * written at the exact instant a compaction ran. The backend was alive and
 * compacting; only the strict `ctx.get()` lookup failed.
 *
 * cordis `get(name, strict = true)` skips implementations whose providing
 * fiber is not ACTIVE (`impl.ctx.fiber.state !== 2`). A `compaction/start`
 * listener runs *during* compaction, so the strict lookup is the wrong tool.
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
if (!loaded) {
  console.log('SKIP: cordis unavailable')
  process.exit(0)
}

const { cordis, cleanup } = loaded
const { Context, Service } = cordis

// A backend with the real method shape the hook needs.
class Engine extends Service {
  constructor(c) { super(c, 'compaction') }
  async summarize(input) { return { provider: 'stock', summary: input } }
}

function fresh() {
  const root = new Context()
  const engine = new Engine(root)
  return { root, engine, ctx: root.extend({ name: 'pseudo-context' }) }
}

// 1. Normal case: provider active, hook installs.
{
  const { engine, ctx } = fresh()
  const hook = installCompactionHook(ctx, { archive: async () => ({ chunks: 0, chars: 0, texts: [] }), modelFree: true })
  check('active provider: hook installs', hook.installed === true, hook.reason)
  check('active provider: engine marked', engine.__pseudoContextHooked === true)
}

// 2. The production bug: provider fiber forced inactive, then install.
{
  const { engine, ctx } = fresh()
  const originalState = engine.ctx.fiber.state
  engine.ctx.fiber.state = 0 // simulate "not ACTIVE" during compaction

  const strict = ctx.get('compaction')
  check('inactive provider: strict get returns undefined (documents the trap)', strict === undefined)

  const hook = installCompactionHook(ctx, { archive: async () => ({ chunks: 0, chars: 0, texts: [] }), modelFree: true })
  check('inactive provider: hook STILL installs', hook.installed === true, hook.reason)
  check('inactive provider: engine marked', engine.__pseudoContextHooked === true)

  engine.ctx.fiber.state = originalState
}

// 3. The hook actually intercepts when the provider is inactive.
{
  const { engine, ctx } = fresh()
  let archived = 0
  const hook = installCompactionHook(ctx, {
    archive: async (messages) => { archived++; return { chunks: messages.length, chars: 10, texts: messages.map(() => 'x') } },
    modelFree: true,
  })
  check('intercept setup: installed', hook.installed === true, hook.reason)

  const originalState = engine.ctx.fiber.state
  engine.ctx.fiber.state = 0

  const messages = [
    { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }] },
    { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'world' }] },
  ]
  let result
  try {
    result = await engine.summarize({ messages }, { id: 'session-x' })
  } catch (e) {
    result = { error: e.message }
  }

  check('inactive provider: summarize was intercepted (archive ran)', archived === 1, `archived=${archived}`)
  check('inactive provider: model-free result (no llmStreamCall)',
    result && result.llmStreamCall !== true && result.provider === 'pseudo-context',
    JSON.stringify(result)?.slice(0, 120))

  engine.ctx.fiber.state = originalState
}

// 4. Absent backend still reports cleanly (no crash, no false positive).
{
  const root = new Context()
  const ctx = root.extend({ name: 'pseudo-context' })
  const hook = installCompactionHook(ctx, { archive: async () => ({ chunks: 0, chars: 0, texts: [] }), modelFree: true })
  check('absent backend: not installed', hook.installed === false)
  check('absent backend: reason names the cause', hook.reason === 'no compaction backend mounted', hook.reason)
}

// 5. Double install is refused, not stacked.
{
  const { ctx } = fresh()
  const a = installCompactionHook(ctx, { archive: async () => ({ chunks: 0, chars: 0, texts: [] }), modelFree: true })
  const b = installCompactionHook(ctx, { archive: async () => ({ chunks: 0, chars: 0, texts: [] }), modelFree: true })
  check('double install: first ok', a.installed === true, a.reason)
  check('double install: second refused', b.installed === false && b.reason === 'already hooked', b.reason)
}

cleanup()
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
