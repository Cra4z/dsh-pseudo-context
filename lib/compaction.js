/**
 * Legacy hook path: wrap an already-mounted compaction engine in place.
 *
 * Kept as a fallback for hosts where the subclass route cannot mount (for
 * example a profile that still has the stock `compaction-basic` row enabled and
 * therefore owns `ctx.compaction` before this plugin loads). The supported
 * route is `lib/engine.js`, which subclasses `BasicCompactionEngine` and
 * registers itself as `ctx.compaction`; that needs no lookup and cannot patch
 * the wrong instance.
 *
 * The manifest builders now live in `lib/manifest.js` and are re-exported here
 * so existing importers keep working.
 *
 * @module dsh-pseudo-context/lib/compaction
 */

export { buildManifest, topicLabels } from './manifest.js'

import { buildManifest, topicLabels } from './manifest.js'
import { sessionTurnRange } from './chunker.js'

/**
 * Wrap the mounted compaction engine so condensing archives instead of losing.
 *
 * Failure here must never break compaction: if the archive write throws, the
 * original `summarize` still runs and compaction proceeds exactly as it would
 * have without this plugin. Losing the archive is bad; losing the ability to
 * compact would wedge the session.
 *
 * @param {object} ctx - plugin context, already carrying `compaction`
 * @param {object} deps
 * @param {(messages: readonly object[], agent: object) => Promise<{chunks: number, chars: number, texts: string[]}>} deps.archive
 * @param {boolean} deps.modelFree - replace the summary with a manifest instead of calling the LLM
 * @param {object} [deps.logger]
 * @returns {{ installed: boolean, reason?: string, uninstall: () => void }}
 */
export function installCompactionHook(ctx, deps) {
  // A plain `ctx.get('compaction')` cannot be relied on here, for a reason
  // found in the upstream sources rather than guessed:
  //
  //   // cordis 4.1.0, lib/index.js:1389-1390
  //   this.ctx.root[symbols.isolate][name] ??= Symbol(name)
  //   const key = this.ctx[symbols.isolate][name]
  //   this.store[key] = impl
  //
  // The key is seeded into the root table but read back from the provider's
  // own table; the loader gives every entry its own table
  // (cordis-plugin-loader/src/config/isolate.ts), so a detached chain makes
  // `key` undefined and files the implementation under the string
  // `"undefined"` — unreachable by name from any context, root included.
  //
  // Confirmed in production: the diagnostics recorded 4 registrations named
  // `compaction` with a live `summarize`, while every name lookup returned
  // undefined and the isolate table was empty.
  //
  // Order: normal lookup (ungated first, since a `compaction/start` listener
  // runs while the provider fiber is transient), then a store scan matched on
  // shape. Wrapping the method leaves the backend running unchanged.
  let engine = null
  const seen = new Set()
  for (const c of [ctx, ctx?.root]) {
    if (!c || seen.has(c) || typeof c.get !== 'function') continue
    seen.add(c)
    for (const strict of [false, true]) {
      try {
        const found = c.get('compaction', strict)
        if (found && typeof found.summarize === 'function') { engine = found; break }
      } catch {
        // Treat a throwing getter as "not available in this mode".
      }
    }
    if (engine) break
  }

  // Collect EVERY registration, not just the first.
  //
  // The first version took one match and stopped. That was wrong for a reason
  // visible in the loader source:
  //
  //   // cordis-plugin-loader, config/isolate.js:645
  //   if (label === true) realm = entry.realm ??= new LocalRealm(entry)
  //
  // `dsh-web-app/presets/cordis.patch.yml` mounts a `compaction` group with
  // `isolate: { compaction: true }`, so each preset entry gets its own
  // LocalRealm and therefore its own Symbol key for `compaction`. The live
  // store showed exactly that: four `compaction` registrations, all
  // `BasicCompactionEngine`, all active, all under distinct Symbols that share
  // the printed description `compaction#compaction`.
  //
  // A registration made from the profile root lands in the root realm, which no
  // preset resolves through. Patching one instance reaches one preset at most.
  // So: enumerate all of them and patch each.
  const engines = []
  const engineSeen = new Set()
  const addEngine = (candidate) => {
    if (!candidate || typeof candidate.summarize !== 'function') return
    if (engineSeen.has(candidate)) return
    engineSeen.add(candidate)
    engines.push(candidate)
  }
  if (engine) addEngine(engine)
  for (const c of [ctx, ctx?.root]) {
    try {
      const store = c?.reflect?.store
      if (!store) continue
      for (const key of Reflect.ownKeys(store)) {
        const impl = store[key]
        if (impl?.name === 'compaction') addEngine(impl.value)
      }
    } catch {
      // A hostile store must never break compaction.
    }
  }

  if (engines.length === 0) {
    return { installed: false, reason: 'no compaction backend mounted', uninstall() {} }
  }
  const log = deps.logger

  /**
   * Record one interception attempt where a human can read it.
   *
   * The host swallows plugin log output, so a hook that silently falls back
   * to the stock summarizer is indistinguishable from a hook that never
   * attached — which is exactly the confusion this file exists to end. Every
   * call therefore leaves a trace naming the decision and the reason.
   */
  function trace(record) {
    try {
      deps.record?.({ ...record, at: new Date().toISOString() })
    } catch {
      // Diagnostics must never break compaction.
    }
  }

  /**
   * Build the interception for one engine.
   *
   * Per-engine rather than shared: each wrapper must delegate to *its own*
   * engine's original method, so a fallback stays inside the same isolate realm
   * instead of calling across realms with the wrong `this`.
   */
  function makeSummarize(engine, original) {
    return async function summarize(input, agent, signal) {
    // Archive first. This is the whole point: the span is still intact here,
    // and after compaction returns it no longer exists on the surface.
    let archived = { chunks: 0, chars: 0, texts: [] }
    let archiveError = null
    try {
      archived = await deps.archive(input?.messages ?? [], agent)
    } catch (e) {
      archiveError = e?.message ?? String(e)
      log?.warn?.(`pseudo-context: archive during compaction failed: ${archiveError}`)
    }

    const sessionId = agent?.id ?? agent?.session?.id
    const identity = typeof sessionId === 'string' && sessionId.length > 0

    // Every reason to fall back is named explicitly. A silent fallback is the
    // failure mode that made this hook look like it had never loaded.
    let fallback = null
    if (!deps.modelFree) fallback = 'modelFreeCompaction disabled'
    else if (archiveError !== null) fallback = `archive threw: ${archiveError}`
    else if (archived.chunks === 0) fallback = 'archive produced no chunks'
    else if (!identity) fallback = 'no session identity on agent'

    if (fallback !== null) {
      trace({
        decision: 'fallback',
        reason: fallback,
        messages: Array.isArray(input?.messages) ? input.messages.length : 0,
        chunks: archived.chunks,
        chars: archived.chars,
        sessionId: identity ? sessionId : null,
      })
      return original.call(engine, input, agent, signal)
    }

    const traceBase = {
      messages: Array.isArray(input?.messages) ? input.messages.length : 0,
      chunks: archived.chunks,
      chars: archived.chars,
      sessionId,
    }

    // `input.messages` is required by the contract but this hook must survive a
    // backend that passes something else: throwing here would turn a working
    // compaction into a wedged session.
    const msgs = Array.isArray(input?.messages) ? input.messages : []

    // Turn range.
    //
    // `turn` is an EVENT field, never a message field. Confirmed in a real
    // session log where the model replied every turn:
    //
    //   assistant/message  turn=1  msgKeys=role,content,source,id
    //   assistant/message  turn=2  msgKeys=role,content,source,id
    //
    // and in `dsh-session`, `deriveEventMessage` returns `event.data` for a user
    // message and `event.data.message` for an assistant one — the turn number
    // lives on the event and neither branch carries it. Scanning
    // `input.messages` for `.turn` therefore cannot work regardless of how many
    // replies the conversation had, which is why every span read "Turns 0-0".
    //
    // Read it from the session's event log instead: `turn/start` carries the
    // real number, and `eventAt`/`seq` are public API.
    let turnFrom = typeof archived.turnFrom === 'number' ? archived.turnFrom : 0
    let turnTo = typeof archived.turnTo === 'number' ? archived.turnTo : 0
    if (turnFrom === 0 && turnTo === 0) {
      const span = sessionTurnRange(agent?.session)
      if (span !== null) {
        turnFrom = span.from
        turnTo = span.to
      }
    }

    const labels = topicLabels(archived.texts)
    const text = buildManifest({
      turnFrom,
      turnTo,
      chunks: archived.chunks,
      chars: archived.chars,
      // See engine.js: the manifest is the only text that survives the
      // compaction boundary, so identity has to be carried in it.
      sessionId: typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : undefined,
      semantic: typeof deps?.semanticRecall === 'boolean' ? deps.semanticRecall : undefined,
      topics: labels.length > 0
        ? [{ label: labels.join(' · '), turns: [] }]
        : [],
    })

    // The unmarked branch: no `llmStreamCall`, so this is explicitly not an
    // LLM call and the engine must not try to price one.
    //
    // `turnFrom`/`turnTo` are spelled out here rather than folded into
    // `traceBase`, because `traceBase` is built before the turn range is known.
    trace({
      decision: 'hijacked',
      ...traceBase,
      manifestChars: text.length,
      turnFrom,
      turnTo,
      turnKeys: [...new Set(msgs.flatMap(m =>
        m !== null && typeof m === 'object'
          ? Object.keys(m).filter(k => /turn/i.test(k))
          : []))],
      sampleKeys: msgs[0] !== null && typeof msgs[0] === 'object' ? Object.keys(msgs[0]) : null,
    })
    return {
      summary: [{ type: 'text', text }],
      provider: 'pseudo-context',
      model: 'archive-manifest',
    }
    }
  }

  const installed = []
  for (const target of engines) {
    if (target.__pseudoContextHooked) continue
    const original = target.summarize
    const wrapper = makeSummarize(target, original)
    target.summarize = wrapper
    target.__pseudoContextHooked = true
    installed.push({ target, wrapper })
  }

  if (installed.length === 0) {
    return { installed: false, reason: 'already hooked', uninstall() {} }
  }

  trace({ decision: 'patched-all', engines: engines.length, patched: installed.length })

  return {
    installed: true,
    engines: installed.length,
    uninstall() {
      for (const { target, wrapper } of installed) {
        if (target.summarize === wrapper) delete target.summarize
        delete target.__pseudoContextHooked
      }
    },
  }
}

