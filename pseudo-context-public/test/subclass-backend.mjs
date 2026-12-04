/**
 * The supported extension route: subclass, do not patch.
 *
 * Official documentation settles the design:
 *
 *   > The protected `summarize()` method is the sole subclass hook. Subclasses
 *   > based on a template or remote summarizer may override it.
 *   > — @deepseek-ai/dsh-compaction-basic README
 *
 *   > Only one provider can own `ctx.compaction` at a time.
 *   > — dsh-asc / dsh-compaction-pro mounting notes
 *
 * The earlier monkey-patch never worked in production because the composed tree
 * can hold several `compaction` registrations (one per isolate realm), so a
 * lookup-based patch attaches to an instance that never runs. A subclass is
 * `ctx.compaction` by construction: there is nothing to look up.
 *
 * This suite exercises the subclass contract against a stand-in base class that
 * mirrors `BasicCompactionEngine`'s shape — `super(ctx, 'compaction')`, a
 * protected `summarize` calling an LLM, and policy methods that delegate to it.
 * That way the test proves the override is reached through the same path the
 * real backend uses (`regionDependencies().summarize` → `this.summarize`),
 * without needing the host's asar-resolved package.
 */

import { defineEngine } from '../lib/engine.js'

let pass = 0
let fail = 0
function check(name, ok, detail) {
  if (ok) { pass++; console.log(`  ok   ${name}`) }
  else { fail++; console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`) }
}

/**
 * Stand-in for BasicCompactionEngine.
 *
 * Mirrors the two properties that matter:
 *   - `summarize` is a prototype method reached through `this.summarize(...)`
 *     inside an arrow function (exactly how `regionDependencies()` builds it),
 *     so an override is honoured without any patching;
 *   - policy methods (`compactNow`, `compactIfNeeded`) delegate to it, so a
 *     subclass override reaches every entry point.
 */
class FakeBase {
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.config = config
    this.llmCalls = 0
    this.summarizeCalls = 0
  }

  /** The documented sole hook. */
  async summarize(input) {
    this.summarizeCalls++
    this.llmCalls++
    return { summary: [{ type: 'text', text: 'stock summary' }], provider: 'stock', model: 'x', llmStreamCall: true }
  }

  /** Mirrors `regionDependencies()`: the arrow defers `this.summarize`. */
  regionDependencies() {
    return { summarize: (input, owner, abort) => this.summarize(input, owner, abort) }
  }

  /** Mirrors `compactNow` → `compactSurfaceRegion(deps)` → `deps.summarize`. */
  async compactNow(input, agent) {
    const deps = this.regionDependencies()
    return deps.summarize(input, agent)
  }
}

const PseudoContextEngine = defineEngine(FakeBase)

/** Build an engine through the real constructor, with a stand-in ctx. */
function makeEngine(deps, config = {}) {
  return new PseudoContextEngine({ tokenMeter: {} }, config, deps)
}

// ---------------------------------------------------------------------------
// 1. The override is reached through the backend's own delegation path.
// ---------------------------------------------------------------------------
{
  let archived = 0
  const engine = makeEngine({
    archive: async () => { archived++; return { chunks: 2, chars: 40, texts: ['alpha', 'alpha', 'beta', 'beta'] } },
    modelFree: true,
  })

  const result = await engine.compactNow(
    { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], turn: 3 }] },
    { id: 'sess-1' },
  )

  check('subclass: reached via compactNow → deps.summarize', archived === 1, `archived=${archived}`)
  check('subclass: no LLM call happened', engine.llmCalls === 0, `llmCalls=${engine.llmCalls}`)
  check('subclass: provider is pseudo-context', result?.provider === 'pseudo-context', JSON.stringify(result)?.slice(0, 80))
  check('subclass: model names the manifest', result?.model === 'archive-manifest', result?.model)
  check('subclass: result is text blocks', Array.isArray(result?.summary) && result.summary[0]?.type === 'text')
  check('subclass: manifest mentions retrieval', /recall_context/.test(result?.summary?.[0]?.text ?? ''))
  check('subclass: result has no llmStreamCall marker', !('llmStreamCall' in (result ?? {})))
}

// ---------------------------------------------------------------------------
// 2. Fallback: a failing archive must degrade to the stock summarizer, not wedge.
// ---------------------------------------------------------------------------
{
  const engine = makeEngine({
    archive: async () => { throw new Error('disk full') },
    modelFree: true,
    logger: { warn() {} },
  })
  const result = await engine.compactNow({ messages: [{ turn: 1 }] }, { id: 'sess-2' })
  check('fallback: archive threw → stock summary used', result?.provider === 'stock', result?.provider)
  check('fallback: stock LLM path ran', engine.llmCalls === 1, `llmCalls=${engine.llmCalls}`)
}

// ---------------------------------------------------------------------------
// 3. Fallback: no chunks, no identity, and modelFree off are all named reasons.
// ---------------------------------------------------------------------------
{
  const cases = [
    ['no chunks', { archive: async () => ({ chunks: 0, chars: 0, texts: [] }), modelFree: true }, 'sess'],
    ['no identity', { archive: async () => ({ chunks: 1, chars: 5, texts: ['a'] }), modelFree: true }, undefined],
    ['modelFree off', { archive: async () => ({ chunks: 1, chars: 5, texts: ['a'] }), modelFree: false }, 'sess'],
  ]
  for (const [label, deps, id] of cases) {
    const records = []
    const engine = makeEngine({ ...deps, record: (r) => records.push(r) })
    const result = await engine.compactNow({ messages: [{ turn: 1 }] }, id === undefined ? {} : { id })
    check(`${label}: falls back to stock`, result?.provider === 'stock', result?.provider)
    // The constructor records `mounted` and the method records `entered`
    // before deciding; the decision under test is the one that follows.
    const decisions = records.filter((r) => r.decision !== 'mounted' && r.decision !== 'entered')
    check(`${label}: trace names the reason`,
      decisions.length === 1 && decisions[0].decision === 'fallback' && typeof decisions[0].reason === 'string',
      JSON.stringify(decisions[0]))
  }
}

// ---------------------------------------------------------------------------
// 4. Trace records the hijack, so success is visible from outside.
// ---------------------------------------------------------------------------
{
  const records = []
  const engine = makeEngine({
    archive: async () => ({ chunks: 3, chars: 99, texts: ['x', 'x', 'y', 'y'] }),
    modelFree: true,
    record: (r) => records.push(r),
  })
  check('trace: constructor records mounted', records[0]?.decision === 'mounted', records[0]?.decision)
  await engine.compactNow({ messages: [{ turn: 2 }, { turn: 7 }] }, { id: 'sess-4' })
  const hijack = records.find((r) => r.decision === 'hijacked')
  check('trace: one hijack record', records.filter((r) => r.decision === 'hijacked').length === 1)
  check('trace: decision hijacked', hijack?.decision === 'hijacked', hijack?.decision)
  check('trace: carries chunk count', hijack?.chunks === 3, hijack?.chunks)
  check('trace: carries session id', hijack?.sessionId === 'sess-4', hijack?.sessionId)
  check('trace: timestamped', typeof hijack?.at === 'string' && !Number.isNaN(Date.parse(hijack.at)))
}

// ---------------------------------------------------------------------------
// 5. A throwing recorder must never break compaction.
// ---------------------------------------------------------------------------
{
  const engine = makeEngine({
    archive: async () => ({ chunks: 1, chars: 5, texts: ['a'] }),
    modelFree: true,
    record: () => { throw new Error('recorder exploded') },
  })
  const result = await engine.compactNow({ messages: [{ turn: 1 }] }, { id: 'sess-5' })
  check('hostile recorder: still hijacks', result?.provider === 'pseudo-context', result?.provider)
}

// ---------------------------------------------------------------------------
// 6. Hostile input shapes must not throw.
// ---------------------------------------------------------------------------
{
  const engine = makeEngine({ archive: async () => ({ chunks: 1, chars: 5, texts: ['a'] }), modelFree: true })
  for (const input of [undefined, null, {}, { messages: null }, { messages: 'nope' }]) {
    let threw = null
    try { await engine.compactNow(input, { id: 'sess-6' }) } catch (e) { threw = e.message }
    check(`hostile input ${JSON.stringify(input)}: no throw`, threw === null, threw)
  }
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
