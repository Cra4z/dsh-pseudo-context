/**
 * The pseudo-context compaction backend.
 *
 * ## Why this file exists
 *
 * An earlier design patched `engine.summarize` on whatever instance it could
 * find at load time. That never worked in production, and the official
 * documentation explains why:
 *
 *   > The protected `summarize()` method is the sole subclass hook. Subclasses
 *   > based on a template or remote summarizer may override it, while pressure,
 *   > retention, source events, shrink validation, and shadowed-token metering
 *   > stay with `ctx.tokenMeter`.
 *   > — @deepseek-ai/dsh-compaction-basic README
 *
 *   > Only one provider can own `ctx.compaction` at a time.
 *   > — @deepseek-ai/dsh-asc / dsh-compaction-pro mounting notes
 *
 * A monkey-patch fights the service model: the composed tree can hold more than
 * one `compaction` registration (per-entry isolate realms), so patching "the"
 * instance silently patches the wrong one. Subclassing is the supported route:
 * the subclass IS `ctx.compaction`, so every caller — `compactIfNeeded`,
 * `compactNow`, the `/compact` command — reaches our `summarize` by
 * construction, with no lookup at all.
 *
 * ## What it changes
 *
 * Exactly one thing: `summarize()` returns a pointer manifest instead of an LLM
 * summary, and archives the span verbatim first. Pressure thresholds, retention
 * policy, the `compaction/*` bracket, tool-pair balancing, the concurrency lock,
 * overflow recovery, and shrink validation are all inherited unchanged.
 *
 * The returned `SummaryResult` uses the unmarked branch — no `llmStreamCall` —
 * which the contract defines for template/remote summarizers. That is what makes
 * compaction free: no `ctx.llm.stream()` call happens at all.
 *
 * @module dsh-pseudo-context/lib/engine
 */

import { buildManifest, topicLabels } from './manifest.js'
import { sessionTurnRange } from './chunker.js'

/**
 * Override `summarize` on a base engine class and return the subclass.
 *
 * The base class is injected rather than imported so this module stays loadable
 * without the host package: tests supply a stand-in, and the plugin passes the
 * real `BasicCompactionEngine` once it has resolved it. A static
 * `import '@deepseek-ai/dsh-compaction-basic'` would make this file unloadable
 * anywhere that package is not resolvable — including this project's own test
 * run — and would turn a resolution problem into a plugin that cannot load at
 * all, rather than one that reports why.
 *
 * @param {Function} Base - `BasicCompactionEngine` or a compatible stand-in
 * @returns {Function} subclass whose `summarize` writes a manifest
 */
export function defineEngine(Base) {
  if (typeof Base !== 'function') {
    throw new TypeError('defineEngine needs a base class')
  }

  return class PseudoContextEngine extends Base {
    /**
     * @param {object} ctx - cordis context
     * @param {object} config - BasicCompactionConfig (thresholds, retention, ...)
     * @param {object} deps - pseudo-context services
     * @param {(messages: object[], agent: object) => Promise<{chunks:number,chars:number,texts:string[]}>} deps.archive
     * @param {boolean} deps.modelFree - replace the summary with a manifest
     * @param {(record: object) => void} [deps.record] - append a trace line
     * @param {object} [deps.logger]
     */
    constructor(ctx, config, deps) {
      super(ctx, config)
      this.pseudoDeps = deps
      // Prove the subclass was instantiated, not merely that some backend is
      // mounted. Without this, "engine created but summarize never called" and
      // "no engine at all" look identical from the status files — and that
      // ambiguity has already cost several rounds of diagnosis.
      //
      // The `resolved` field is the decisive one: it records whether a lookup
      // through this very context returns THIS instance. If it does not, the
      // registration landed in a scope no caller resolves through, and every
      // later compaction will run someone else's summarizer no matter how
      // correct this class is.
      let resolved = 'unknown'
      try {
        const seen = ctx.get('compaction', false)
        // Identity comparison is useless here: `ctx.get()` returns a traceable
        // Proxy, so `seen === this` is false even when it wraps this very
        // object. Compare what the proxy exposes instead.
        if (seen === undefined) resolved = 'undefined'
        else if (seen.constructor?.name === 'PseudoContextEngine') resolved = 'self'
        else resolved = `other:${seen.constructor?.name ?? typeof seen}`
      } catch (e) {
        resolved = `threw:${e?.code ?? e?.message ?? e}`
      }
      trace(deps, {
        decision: 'mounted',
        note: 'PseudoContextEngine constructed and registered as ctx.compaction',
        hasSuperSummarize: typeof super.summarize === 'function',
        resolved,
        fiberState: ctx?.fiber?.state ?? null,
        fiberName: ctx?.fiber?.name ?? null,
        // The base class reads these three from `this.ctx` at compaction time.
        // A missing one means the engine mounted on a context that never
        // received them, so it registers and resolves but cannot run.
        deps: {
          llm: typeof ctx?.llm,
          tokenMeter: typeof ctx?.tokenMeter,
          sessions: typeof ctx?.sessions,
        },
      })
    }

    /**
     * Archive the span, then emit a manifest instead of an LLM summary.
     *
     * Failure policy: any problem falls through to `super.summarize(...)`, so a
     * broken archive degrades to stock compaction rather than wedging the
     * session. The trace line names the reason, because a silent fallback is
     * indistinguishable from a hook that never ran.
     *
     * @param {object} input - replayed conversation prefix
     * @param {object} agent - owns the session; supplies identity
     * @param {AbortSignal} [signal]
     * @returns {Promise<object>} SummaryResult
     */
    async summarize(input, agent, signal) {
      const deps = this.pseudoDeps
      // First line, before anything can throw: prove this override ran. Every
      // other trace in this method sits after a decision point, so an exception
      // in the archive path would leave no evidence that the call arrived at
      // all — which is exactly the ambiguity being debugged.
      trace(deps, {
        decision: 'entered',
        messages: Array.isArray(input?.messages) ? input.messages.length : null,
        hasAgent: agent !== null && typeof agent === 'object',
      })
      let archived = { chunks: 0, chars: 0, texts: [] }
      let archiveError = null

      try {
        archived = await deps.archive(input?.messages ?? [], agent)
      } catch (e) {
        archiveError = e?.message ?? String(e)
        deps.logger?.warn?.(`pseudo-context: archive during compaction failed: ${archiveError}`)
      }

      const sessionId = agent?.id ?? agent?.session?.id
      const identity = typeof sessionId === 'string' && sessionId.length > 0

      // `input.messages` is required by the contract but this hook must survive
      // a backend that passes something else: throwing here would turn a
      // working compaction into a wedged session.
      const msgs = Array.isArray(input?.messages) ? input.messages : []

      // Turn range.
      //
      // `turn` is an EVENT field, never a message field. Confirmed in the
      // session log of a conversation where the model replied every turn:
      //
      //   assistant/message  turn=1  msgKeys=role,content,source,id
      //   assistant/message  turn=2  msgKeys=role,content,source,id
      //
      // and in `dsh-session`, deriveEventMessage returns `event.data` for a
      // user message and `event.data.message` for an assistant one — the turn
      // number lives on the event and is dropped by both branches. So scanning
      // `input.messages` for `.turn` can never work, no matter how many replies
      // the conversation had. That is why every span reported "Turns 0-0".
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

      // Every reason to fall back is named explicitly.
      let fallback = null
      if (!deps.modelFree) fallback = 'modelFreeCompaction disabled'
      else if (archiveError !== null) fallback = `archive threw: ${archiveError}`
      else if (archived.chunks === 0) fallback = 'archive produced no chunks'
      else if (!identity) fallback = 'no session identity on agent'

      if (fallback !== null) {
        trace(deps, {
          decision: 'fallback',
          reason: fallback,
          messages: Array.isArray(input?.messages) ? input.messages.length : 0,
          chunks: archived.chunks,
          chars: archived.chars,
          sessionId: identity ? sessionId : null,
        })
        return super.summarize(input, agent, signal)
      }

      // `input.messages` is required by the contract but this hook must survive
      // a backend that passes something else: throwing here would turn a
      // working compaction into a wedged session.
      const labels = topicLabels(archived.texts)
      const text = buildManifest({
        turnFrom,
        turnTo,
        chunks: archived.chunks,
        chars: archived.chars,
        // Identity travels with the manifest. Everything above the compaction
        // boundary is gone, so this is the only text a condensed session can
        // read to learn which conversation it is — and therefore the only way
        // it can confirm that a recall hit belongs to itself.
        sessionId: identity ? sessionId : undefined,
        semantic: deps?.semanticRecall === true,
        topics: labels.length > 0
          ? [{ label: labels.join(' · '), turns: [] }]
          : [],
      })

      trace(deps, {
        decision: 'hijacked',
        messages: msgs.length,
        chunks: archived.chunks,
        chars: archived.chars,
        sessionId,
        manifestChars: text.length,
        turnFrom,
        turnTo,
        // Which fields the replayed prefix actually carries. The manifest read
        // "Turns 0–0" on the first successful hijack, so record the shape once
        // rather than guess at it: `turnKeys` is every key that looks like a
        // turn marker, `sampleKeys` is the first message's own key set.
        turnKeys: [...new Set(msgs.flatMap(m =>
          m !== null && typeof m === 'object'
            ? Object.keys(m).filter(k => /turn/i.test(k))
            : []))],
        sampleKeys: msgs[0] !== null && typeof msgs[0] === 'object' ? Object.keys(msgs[0]) : null,
      })

      // The unmarked branch: no `llmStreamCall`, so this is explicitly not an
      // LLM call and the engine must not try to price one.
      return {
        summary: [{ type: 'text', text }],
        provider: 'pseudo-context',
        model: 'archive-manifest',
      }
    }
  }
}

/** Append a trace line; diagnostics must never break compaction. */
function trace(deps, record) {
  try {
    deps.record?.({ ...record, at: new Date().toISOString() })
  } catch {
    // Ignored on purpose.
  }
}
