/**
 * Pseudo-context: lossless out-of-window memory for DeepSeek Harness.
 *
 * ## The problem
 *
 * A session's model-visible history is bounded by the model's context window.
 * DSH's compaction backend handles overflow by replacing a range of history
 * with one *summary* —which is lossy. Details the user gave an hour ago
 * (a version number, a file path, an exact error string) are gone once the
 * summarizer decides they don't matter.
 *
 * ## What this does instead
 *
 * Archive every turn verbatim to disk as it commits, index it, and make it
 * recallable. Nothing is ever thrown away. When the window is under pressure
 * the summary is still written, but the original is one tool call away.
 *
 * Two recall paths:
 *   - `recall_context` —semantic, via an embedding of the query (optional;
 *     requires an embedding provider to be configured)
 *   - `recall_lexical` —BM25 over the archived text, no model call at all
 *
 * The lexical path exists because it is free and because most recalls name
 * something concrete. The semantic path is better at paraphrase.
 *
 * ## Design constraints carried over from the prototype
 *
 * - **Lossless.** The archive holds the literal message text. `summary` is
 *   never a condensed form.
 * - **Verifiable.** Every slot stores a SHA-256 of its text; `read()` checks
 *   it, so silent corruption is reported rather than served.
 * - **The log is the source of truth.** This store is a derived index. If it
 *   is deleted, archiving rebuilds from the session log.
 * - **Cheap recall.** Retrieval is per-turn, not per-token, so a few tens of
 *   milliseconds is invisible against generation time.
 *
 * @module dsh-pseudo-context
 */

import { join } from 'node:path'
import { homedir } from 'node:os'
import { appendFileSync, writeFileSync } from 'node:fs'
import { object } from './lib/schema.js'
import { ArchiveStore } from './lib/store.js'
import { collectTurn, splitChunks, sessionTurnRange } from './lib/chunker.js'
import { LexicalIndex } from './lib/lexical.js'
import { cosineTopK, normalize } from './lib/index.js'
import { installCompactionHook } from './lib/compaction.js'
import { blocksToText } from './lib/chunker.js'
import { renderChunk } from './lib/render.js'
import { EmbeddingClient } from './lib/embed.js'
import {
  RECALL_LEVELS, RECALL_TOOL_LEAD, budgetLines, budgetBounds, levelForEffort,
  AUTO_LEAD, AUTO_PROMPT,
} from './lib/levels.js'

export const name = 'pseudo-context'
export const inject = ['tools', 'sessions', 'systemPrompt']

/** @typedef {object} Config */
export const Config = object({
  enabled: { type: 'boolean', default: true },
  /** Directory for slots.db and archive/. Empty = under the DSH home. */
  storeDir: { type: 'string', default: '' },
  /** Chunks pulled from the index before narrowing. */
  recallK: { type: 'number', default: 8, min: 1, max: 200 },
  /** Chunks actually returned to the model. */
  finalK: { type: 'number', default: 3, min: 1, max: 50 },
  /** Cap on characters injected by automatic recall. */
  maxInjectChars: { type: 'number', default: 4000, min: 100 },
  /** Archive turns as they complete. */
  autoArchive: { type: 'boolean', default: true },
  /** Split chunks larger than this on paragraph boundaries. */
  maxChunkChars: { type: 'number', default: 2000, min: 200 },
  /**
   * Take over compaction: archive the span verbatim, then replace it with a
   * pointer manifest instead of a model-written summary.
   *
   * When false the plugin still archives turns as they commit, but compaction
   * behaves exactly as it shipped —a lossy summary, originals retained.
   */
  hijackCompaction: { type: 'boolean', default: true },
  /**
   * Skip the summarizer LLM call entirely, writing the manifest instead.
   *
   * This is the latency win: compaction stops costing a round trip. Set false
   * to keep a model-written summary *and* the archive (belt and braces, at
   * the cost of the call).
   */
  modelFreeCompaction: { type: 'boolean', default: true },
  /**
   * How hard the model is pushed to consult the archive: 'auto' or a rung.
   *
   * ## Why 'auto' is the default
   *
   * DSH already asks the user how hard a conversation should work, and the
   * answer lives in the model picker as a reasoning effort. Asking a second
   * time — "and how much recall?" — would make the user keep two ladders
   * consistent by hand, and they would get it wrong, because the right answer
   * is almost always "the same as the effort I just picked".
   *
   * 'auto' reads that effort through the `modelSelection` projection and maps
   * it onto this ladder. The explicit rungs remain for the cases where the two
   * genuinely should differ: a `max`-effort conversation that is only chatting,
   * or a `low`-effort one running a long migration.
   *
   * ## Why the ladder matches the reasoning ladder
   *
   * Reusing `off` / `low` / `medium` / `high` / `max` means the user learns one
   * vocabulary. It also makes the mapping legible: turning reasoning up turns
   * recall up, and the extra `medium` rung keeps that path smooth instead of
   * jumping from one lookup per ten turns to three.
   *
   * See `lib/levels.js` for the budgets and the prompt text behind each rung.
   */
  recallLevel: {
    type: 'string',
    enum: ['auto', 'off', 'low', 'medium', 'high', 'max'],
    default: 'auto',
  },
  /**
   * Policy passed straight through to the compaction backend.
   *
   * These are `BasicCompactionConfig` fields (`thresholdRatio`, `retainRatio`,
   * `retainTokens`, `maxTokens`, `compactionRetries`, `modelPolicies`, ...).
   * Left empty by default so the stock defaults apply unchanged —this plugin
   * replaces *what a summary is*, not *when compaction happens*.
   */
  compactionConfig: { type: 'object', default: {} },
  /**
   * Base URL of an OpenAI-compatible embeddings endpoint.
   *
   * Empty by default, and empty is a supported mode: recall then uses lexical
   * (BM25) search only. Anything that speaks `POST /v1/embeddings` works —
   * llama.cpp `--embeddings`, Ollama, LM Studio, vLLM, provider-c, OpenAI.
   *
   * Accepts what people actually paste: `127.0.0.1:8080`, `…/v1`, or the full
   * `…/v1/embeddings`. The endpoint is probed with a real embed request at first
   * use; if it is unreachable, not an embedding model, or returns malformed
   * vectors, recall silently falls back to lexical rather than failing.
   */
  embeddingBaseUrl: { type: 'string', default: '' },
  /** Sent as `Authorization: Bearer …` when non-empty. */
  embeddingApiKey: { type: 'string', default: '' },
  /** Model id for the embeddings request. Empty lets the server choose. */
  embeddingModel: { type: 'string', default: '' },
  /**
   * Expected vector size. 0 accepts whatever the endpoint returns.
   *
   * Set this when the archive already holds vectors: mixing dimensions would
   * corrupt every similarity score, so a mismatch disables the vector path
   * instead of silently comparing incomparable numbers.
   */
  embeddingDim: { type: 'number', default: 0, min: 0, max: 65536 },
})

/**
 * Build a tool definition.
 *
 * `ctx.tools.register()` accepts a plain object; `defineTool` from
 * `@deepseek-ai/dsh-tools` is only a type-level helper. Constructing the
 * object directly avoids a dependency the profile scope cannot resolve.
 */
function tool(definition) {
  return definition
}

const DEFAULT_DIR = () => join(homedir(), '.dsh', 'pseudo-context')

/**
 * Source label for vectors produced by a host-provided `embedding` service.
 *
 * The host exposes no model identity here, so all host vectors share one label.
 * That is the conservative choice: if the host later swaps models behind the
 * same service, old and new vectors would be treated as one space — wrong, but
 * wrong in the direction that keeps recall working rather than silently
 * returning nothing. A user who cares should configure the HTTP endpoint, which
 * carries its model id in the label.
 */
const HOST_SOURCE = 'host'

export async function apply(ctx, config) {
  const cfg = {
    enabled: true,
    storeDir: '',
    recallK: 8,
    finalK: 3,
    maxInjectChars: 4000,
    autoArchive: true,
    maxChunkChars: 2000,
    hijackCompaction: true,
    modelFreeCompaction: true,
    recallLevel: 'high',
    ...(config ?? {}),
  }

  // Normalise the level. A config file is hand-edited, so a typo must not
  // silently strip the budget from the prompt: falling back to the default
  // keeps a working policy, and the warning says what happened.
  //
  // 'auto' is valid but is not a key of RECALL_LEVELS — it names a resolution
  // rule rather than a rung, so it is checked separately.
  if (cfg.recallLevel !== 'auto' && RECALL_LEVELS[cfg.recallLevel] === undefined) {
    const given = cfg.recallLevel
    cfg.recallLevel = 'auto'
    // warn() is defined below; this note is picked up after it exists.
    cfg.__levelFallback = given
  }

  if (!cfg.enabled) return

  /**
   * Log a warning without letting the logger break startup.
   *
   * `ctx.logger` is host-provided, and a logging sink that throws must not be
   * able to stop the plugin from loading —a diagnostic is never worth an
   * activation failure.
   */
  function warn(message) {
    try {
      ctx.logger?.warn?.(message)
    } catch {
      // A logger that throws is the host's problem, not a reason to fail.
    }
  }

  if (cfg.__levelFallback !== undefined) {
    warn(`pseudo-context: unknown recallLevel ${JSON.stringify(cfg.__levelFallback)}`
      + ` (expected 'auto' or one of ${Object.keys(RECALL_LEVELS).join(', ')}); using 'auto'`)
    delete cfg.__levelFallback
  }

  const dir = cfg.storeDir || DEFAULT_DIR()
  const store = await new ArchiveStore(dir).open()

  /**
   * The embedding client, or null when no endpoint is configured.
   *
   * Null rather than a disabled client so the unconfigured path allocates
   * nothing and the recall code can test one variable instead of a state
   * machine. Probing is deferred to first use: activation must not wait on a
   * network call, and a user who never recalls should never pay for one.
   *
   * Reassignable because the settings page can change the endpoint at runtime.
   * Everything that reads it does so at call time (`embedder !== null`), so a
   * swap takes effect on the next recall; nothing captures the old instance.
   */
  let embedder = null

  /**
   * The mounted compaction backend, or null when none was found.
   *
   * Declared here rather than at the mount site because the settings page's
   * diagnostics read it long after that block closes. Its absence is exactly
   * what makes interception fail silently, so it has to be observable.
   */
  let mountedBackend = null

  /** Rebuild the embedding client from the current config. */
  function rebuildEmbedder() {
    const configured = typeof cfg.embeddingBaseUrl === 'string' && cfg.embeddingBaseUrl.trim().length > 0
    embedder = configured
      ? new EmbeddingClient({
        baseUrl: cfg.embeddingBaseUrl,
        apiKey: cfg.embeddingApiKey,
        model: cfg.embeddingModel,
        dim: cfg.embeddingDim,
      }, { warn })
      : null
  }

  rebuildEmbedder()

  /**
   * Record what this activation actually received.
   *
   * Written before anything can fail so the file always exists: if the plugin
   * loads at all, this line proves which config it ran with and whether the
   * compaction service was reachable at `apply` time. Without it, "no hook"
   * and "no plugin" are the same observation from the outside.
   */
  /**
   * Read the compaction backend, however this host happens to register it.
   *
   * The obvious `ctx.get('compaction')` has failed here repeatedly. Reading the
   * real sources settled why, and the answer is a genuine upstream quirk:
   *
   *   // cordis 4.1.0, lib/index.js:1389-1390
   *   this.ctx.root[symbols.isolate][name] ??= Symbol(name)
   *   const key = this.ctx[symbols.isolate][name]
   *   this.store[key] = impl
   *
   * The key is seeded into the ROOT table but read back from the provider's
   * own table. Those two agree only while the provider's table still inherits
   * from root's. The loader breaks that per entry:
   *
   *   // cordis-plugin-loader/src/config/isolate.ts
   *   entry.ctx[Context.isolate] = Object.create(entry.ctx[Context.isolate])
   *
   * When the chain is detached, `key` comes back `undefined`, the
   * implementation is filed under the string key `"undefined"`, and the name
   * never resolves again —from any context, including root.
   *
   * Production proof (`compaction-hook.json` diagnostics, 2026-12-04 19:09:39):
   *   registered  : 4 × { name: "compaction", fiberState: 2, hasSummarize: true }
   *   probes      : get(strict) / get(ungated) / get(via root) —all undefined
   *   isolateKeys : []      —the name was never entered in this table
   *
   * So a name lookup can legitimately fail while a live implementation sits in
   * the store. The last resort is therefore a store scan matched on shape:
   * the entry calls itself `compaction` and owns a `summarize` method. That is
   * exactly the object we are here to intercept, and taking it is safe because
   * we only wrap its method —the backend keeps running unchanged.
   *
   * @param {object} target - context to read from
   * @returns {object|null} the engine, or null when nothing provides it
   */
  function engineOf(target) {
    if (!target) return null
    const seen = new Set()
    for (const c of [target, target.root]) {
      if (!c || seen.has(c) || typeof c.get !== 'function') continue
      seen.add(c)
      // 1. Normal lookup, ungated before gated (a listener runs mid-compaction,
      //    when the provider fiber is transient).
      for (const strict of [false, true]) {
        try {
          const engine = c.get('compaction', strict)
          if (engine && typeof engine.summarize === 'function') return engine
        } catch {
          // A throwing getter means "not available here"; try the next mode.
        }
      }
    }

    // 2. Last resort: the registration exists but is unreachable by name.
    for (const c of [target, target.root]) {
      const engine = scanStoreForEngine(c)
      if (engine) return engine
    }
    return null
  }

  /**
   * Find a compaction engine in the raw service table, ignoring its key.
   *
   * Matches on shape rather than key because a detached isolate table files
   * the implementation under `"undefined"`. Requires the entry to name itself
   * `compaction` AND expose `summarize`, so an unrelated service cannot be
   * mistaken for the backend.
   *
   * @param {object} ctx
   * @returns {object|null}
   */
  function scanStoreForEngine(ctx) {
    try {
      const store = ctx?.reflect?.store
      if (!store) return null
      for (const key of Reflect.ownKeys(store)) {
        const impl = store[key]
        if (!impl || impl.name !== 'compaction') continue
        const value = impl.value
        if (value && typeof value.summarize === 'function') return value
      }
    } catch {
      // A hostile store must never break compaction.
    }
    return null
  }

  /**
   * Describe what this context can actually see, for the diagnostic file.
   *
   * Every earlier hypothesis about why the hook failed was formed by reading
   * cordis source and guessing how this host wires it up. This function ends
   * that: on the failing path it records the real service table, the isolate
   * keys, and which of them match `compaction`, so the next failure is a fact
   * rather than another theory.
   *
   * Everything is guarded —a diagnostic must never break compaction.
   *
   * @param {object} target - context to inspect
   * @returns {object} a plain JSON-safe description
   */
  function describeServices(target) {
    const out = { probes: {} }
    try {
      for (const [label, fn] of [
        ['get(strict=true)', () => target.get?.('compaction')],
        ['get(strict=false)', () => target.get?.('compaction', false)],
        ['get(via root)', () => target.root?.get?.('compaction', false)],
        ['prop', () => target.compaction],
        ['root.prop', () => target.root?.compaction],
      ]) {
        try {
          const v = fn()
          out.probes[label] = v === undefined || v === null
            ? 'undefined'
            : `present(${typeof v?.summarize === 'function' ? 'has summarize' : 'no summarize'})`
        } catch (e) {
          out.probes[label] = `threw: ${e?.message ?? e}`
        }
      }

      // The service table itself, if the host exposes it.
      const store = target.reflect?.store
      if (store) {
        const names = []
        for (const key of Reflect.ownKeys(store)) {
          const impl = store[key]
          names.push({
            name: impl?.name,
            fiberState: impl?.ctx?.fiber?.state,
            hasSummarize: typeof impl?.value?.summarize === 'function',
          })
        }
        out.registered = names
      }

      // Isolate keys, which decide whether a name resolves at all.
      const iso = target[Symbol.for('cordis.isolate')]
      if (iso) out.isolateKeys = Reflect.ownKeys(iso).map(String)

      out.fiberChain = []
      let f = target.fiber
      while (f && out.fiberChain.length < 8) {
        out.fiberChain.push({ uid: f.uid, name: f.name, state: f.state })
        f = f.parent
      }
    } catch (e) {
      out.error = e?.message ?? String(e)
    }
    return out
  }

  try {
    let serviceKind = 'unavailable'
    try {
      const strictEngine = typeof ctx.get === 'function' ? ctx.get('compaction') : null
      const looseEngine = engineOf(ctx)
      if (looseEngine !== null) {
        serviceKind = strictEngine ? 'present' : 'present-inactive-fiber'
      } else if (strictEngine === null || strictEngine === undefined) serviceKind = 'absent'
      else serviceKind = 'present-without-summarize'
    } catch (e) {
      serviceKind = `get threw: ${e?.message ?? e}`
    }
    writeFileSync(join(dir, 'activation.json'), JSON.stringify({
      hijackCompaction: cfg.hijackCompaction,
      modelFreeCompaction: cfg.modelFreeCompaction,
      autoArchive: cfg.autoArchive,
      hasInject: typeof ctx.inject === 'function',
      compactionService: serviceKind,
      receivedConfig: config ?? null,
      dir,
      at: new Date().toISOString(),
    }, null, 2))
  } catch {
    // Diagnostics must never block activation.
  }

  // Drop index rows whose archive bytes are gone. An index that points at
  // absent data makes every recall miss silently, which is worse than an
  // empty index —the model would conclude the information was never recorded.
  const pruned = await store.pruneOrphans()
  if (pruned > 0) {
    warn(`pseudo-context: pruned ${pruned} orphaned slot(s) whose archive was missing`)
  }

  const lexical = new LexicalIndex()

  // Rebuild the lexical index from whatever is already archived. This is a
  // derived structure; losing it costs a rescan, never data.
  for (const row of store._db.prepare('SELECT key, summary FROM slots').all()) {
    lexical.add(row.key, row.summary)
  }

  // Per-session bookkeeping. Turn numbers already archived, so a replay or a
  // resumed session doesn't duplicate work.
  //
  // Bounded on purpose. A long-lived DSH process can open many conversations and
  // never close them from the plugin's point of view, so an unbounded Map would
  // hold one Set per session forever. Each Set is small, but the failure is
  // silent and monotonic — the kind that only shows up as unexplained memory in
  // a process that has been up for days. Evicting the oldest entries keeps the
  // recent ones, which are the only ones a live turn can touch.
  const archived = new Map()
  const ARCHIVED_MAX_SESSIONS = 64

  /** Record a turn as archived, evicting the least recently used session. */
  function markArchived(sessionId, turn) {
    let seen = archived.get(sessionId)
    if (!seen) {
      seen = new Set()
      archived.set(sessionId, seen)
    } else {
      // Refresh insertion order so the eviction policy is LRU, not FIFO: a
      // session that is still active must not be evicted ahead of one that
      // has been idle since startup.
      archived.delete(sessionId)
      archived.set(sessionId, seen)
    }
    seen.add(turn)
    while (archived.size > ARCHIVED_MAX_SESSIONS) {
      const oldest = archived.keys().next().value
      if (oldest === undefined) break
      archived.delete(oldest)
    }
    return seen
  }

  ctx.effect(() => () => store.close())

  // Expose the store on the context so tests and diagnostic tools can close it.
  //
  // `ctx.effect` already arranges the close on dispose, but that only runs when
  // the host disposes the context — a test that builds a `Context` and exits
  // never gets there, leaving `slots.db` open. On Windows an open handle makes
  // the directory unremovable, so the test leaves a temp directory behind on
  // every run (measured: three per suite run before this).
  //
  // Attaching it is also what makes `tools/*.mjs` able to inspect a live store
  // instead of guessing at paths.
  try {
    ctx.pseudoContextStore = store
  } catch {
    // A frozen context is not a reason to fail activation.
  }

  // ---------------------------------------------------------------- archive

  /**
   * Archive one turn's text under its own key. Idempotent.
   *
   * @param {string} sessionId
   * @param {number} turn
   * @param {number} step
   * @param {string} text
   * @param {number} timestamp
   */
  async function archiveTurn(sessionId, turn, step, text, timestamp) {
    if (!text || text.trim().length === 0) return []
    const pieces = splitChunks(text, cfg.maxChunkChars)
    const out = []
    let tokenStart = 0
    for (let i = 0; i < pieces.length; i++) {
      // Embed at write time, not at query time.
      //
      // This is the architecture rule that makes recall cheap: the cost of an
      // index belongs to the write, because writes are bounded by how fast a
      // human produces turns while queries are bounded by how often the model
      // reaches for memory. Doing it the other way means every recall embeds
      // the whole archive.
      //
      // It also means the vector path cannot degrade recall's latency budget:
      // `embedder.embed` returns null on any failure and never throws, and a
      // null vector simply stores NULL in the embedding column. A chunk without
      // a vector is still found by lexical search.
      let vector = null
      let embedSource = null
      if (embedder !== null) {
        try {
          vector = await embedder.embed(pieces[i])
          if (vector !== null) embedSource = embedder.sourceLabel
        } catch {
          vector = null
        }
      }

      const slot = await store.put({
        sessionId, turn, step, chunkId: i, kind: 'turn',
        text: pieces[i], tokenStart, timestamp, vector, embedSource,
      })
      if (slot) {
        lexical.add(slot.key, pieces[i])
        out.push(slot)
        tokenStart = slot.token_end
      }
    }
    return out
  }

  /**
   * Watch committed events and archive a turn once its assistant reply lands.
   *
   * Waiting for `assistant/message` rather than `turn/end` means the archive
   * holds the answer as well as the question, and it still commits before the
   * next turn begins.
   */
  if (cfg.autoArchive) {
    ctx.on('session/event', (session, event) => {
      try {
        if (event?.type !== 'assistant/message') return
        const sessionId = session?.id ?? session?.sessionId
        const turn = event.data?.turn
        const step = event.data?.step ?? 1
        if (!sessionId || typeof turn !== 'number') return

        const seen = archived.get(sessionId)
        if (seen?.has(turn)) return
        markArchived(sessionId, turn)

        // Fire-and-forget: this listener must not delay the commit.
        void (async () => {
          try {
            const collected = await collectTurn(session, turn)
            if (!collected) return
            await archiveTurn(sessionId, turn, step, collected.text, event.time ?? Date.now())
          } catch (err) {
            warn(`pseudo-context: archive failed for turn ${turn}: ${err}`)
          }
        })()
      } catch {
        // A listener must never break the session.
      }
    })
  }

  // ---------------------------------------------------------------- compaction

  /**
   * Archive the span compaction is about to condense.
   *
   * This runs while the messages are still intact. Once compaction commits,
   * the surface no longer holds them and the only remaining copy is this
   * archive —so this is the last chance to keep them verbatim.
   *
   * Each message gets its own `step` index. A compacted span routinely holds
   * several messages from the same turn, and giving them all step 0 would make
   * them collide on the slot key and overwrite each other.
   *
   * @param {readonly object[]} messages - the shadowed prefix, in surface order
   * @param {object} agent
   * @returns {Promise<{chunks: number, chars: number, texts: string[]}>}
   */
  async function archiveCompactedSpan(messages, agent) {
    const sessionId = agent?.id ?? agent?.session?.id
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { chunks: 0, chars: 0, texts: [] }
    }

    // Archive by turn, from the session's own event log.
    //
    // The obvious implementation — walk `messages`, take `message.turn`, write
    // each one — cannot work. `turn` is an EVENT field: `dsh-session`'s
    // `deriveEventMessage` returns `event.data` for a user message and
    // `event.data.message` for an assistant one, and neither carries the turn
    // number. Every compacted chunk was therefore filed under turn 0 (measured:
    // 50 of 57 chunks in one session), which made recall unable to tell which
    // turn a chunk came from even though the manifest's range was right.
    //
    // One snapshot, grouped by turn — not `collectTurn` per turn. Each
    // `collectTurn` call re-reads `session.snapshotEvents()`, so looping it over
    // a 7-turn span would copy the whole event log seven times. On a long
    // conversation that is the difference between one pass and N passes over
    // data that can be megabytes.
    const span = sessionTurnRange(agent?.session)
    if (span !== null) {
      let events = []
      try {
        if (typeof agent.session?.snapshotEvents === 'function') {
          events = agent.session.snapshotEvents() ?? []
        } else if (agent.session?.events != null) {
          events = agent.session.events
        }
      } catch {
        events = []
      }

      if (Array.isArray(events) && events.length > 0) {
        // turn -> { user: [], assistant: [] }
        const byTurn = new Map()
        for (const ev of events) {
          if (ev === null || typeof ev !== 'object') continue
          const turn = ev.data?.turn
          if (typeof turn !== 'number' || !Number.isFinite(turn) || turn <= 0) continue
          if (turn < span.from || turn > span.to) continue

          if (ev.type === 'user/message') {
            const t = blocksToText(ev.data.content ?? ev.data.message?.content)
            // Injected system-reminders and harness bookkeeping are not the user
            // speaking; archiving them would fill recall with machinery.
            if (t && !t.startsWith('<system-reminder>') && !t.startsWith('Time sampled')) {
              if (!byTurn.has(turn)) byTurn.set(turn, { user: [], assistant: [] })
              byTurn.get(turn).user.push(t)
            }
          } else if (ev.type === 'assistant/message') {
            const t = blocksToText(ev.data.message?.content ?? ev.data.content)
            if (t) {
              if (!byTurn.has(turn)) byTurn.set(turn, { user: [], assistant: [] })
              byTurn.get(turn).assistant.push(t)
            }
          }
        }

        const texts = []
        let chars = 0
        let chunks = 0
        const stamp = Date.now()
        for (const turn of [...byTurn.keys()].sort((a, b) => a - b)) {
          const { user, assistant } = byTurn.get(turn)
          const text = [
            user.length > 0 ? `用户：${user.join('\n')}` : '',
            assistant.length > 0 ? `助手：${assistant.join('\n')}` : '',
          ].filter(Boolean).join('\n')
          if (!text || text.trim().length === 0) continue
          texts.push(text)
          chars += text.length
          const written = await archiveTurn(sessionId, turn, 1, text, stamp)
          chunks += written.length
        }
        if (texts.length > 0) {
          return { chunks, chars, texts, turnFrom: span.from, turnTo: span.to }
        }
      }
    }

    // Fallback: archive the replayed messages as one flat sequence.
    //
    // Reached when the session log is unreadable. The chunks land under turn 0
    // here, which is why the manifest still reports the real range from
    // `sessionTurnRange` — the text is preserved, only its turn attribution is
    // approximate.
    const texts = []
    const turns = []
    let chars = 0
    for (const message of messages) {
      if (message === null || typeof message !== 'object') continue
      // Flatten the message's content blocks into literal text. Reusing the
      // turn archiver's block handling keeps tool calls and images readable.
      const text = blocksToText(message.content ?? message.blocks ?? [])
      if (!text || text.trim().length === 0) continue
      texts.push(text)
      const t = message.turn
      turns.push(typeof t === 'number' && Number.isFinite(t) ? t : 0)
      chars += text.length
    }
    if (texts.length === 0) return { chunks: 0, chars: 0, texts: [], turnFrom: 0, turnTo: 0 }

    const stamp = Date.now()
    let chunks = 0
    for (let step = 0; step < texts.length; step++) {
      const written = await archiveTurn(sessionId, turns[step], step, texts[step], stamp)
      chunks += written.length
    }
    const realTurns = turns.filter(t => t > 0)
    return {
      chunks,
      chars,
      texts,
      turnFrom: realTurns.length > 0 ? Math.min(...realTurns) : (span?.from ?? 0),
      turnTo: realTurns.length > 0 ? Math.max(...realTurns) : (span?.to ?? 0),
    }
  }

  if (cfg.hijackCompaction) {
    /**
     * Capture the session shape when a compacted span yields no turn numbers.
     *
     * The manifest read "Turns 0-0" even after the fallback, because the span
     * held only `user/message` payloads —`{role, content, source, id}`, with no
     * `turn` field at all —and `agent.session.turn` did not exist either.
     * Rather than guess at a third property name, this writes what the agent
     * and session actually expose so the next attempt can read a real value.
     */
    function recordShape(agent) {
      try {
        const session = agent?.session
        const isNum = (v) => typeof v === 'number' && Number.isFinite(v)
        const turnValues = (obj) => {
          const out = {}
          if (obj === null || typeof obj !== 'object') return out
          for (const key of Object.keys(obj)) {
            if (!/turn/i.test(key)) continue
            const v = obj[key]
            out[key] = isNum(v) ? v : (typeof v === 'object' ? '<object>' : String(v))
          }
          return out
        }
        writeFileSync(join(dir, 'session-shape.json'), JSON.stringify({
          at: new Date().toISOString(),
          agentKeys: agent !== null && typeof agent === 'object' ? Object.keys(agent) : null,
          sessionType: session?.constructor?.name ?? typeof session,
          sessionKeys: session !== null && typeof session === 'object' ? Object.keys(session) : null,
          sessionTurnValues: turnValues(session),
          agentTurnValues: turnValues(agent),
        }, null, 2))
      } catch {
        // Diagnostics must never break compaction.
      }
    }

    /**
     * Append one hook decision to a JSONL trail beside the archive.
     *
     * The host swallows plugin log output, so a hook that falls back to the
     * stock summarizer is indistinguishable from one that never attached.
     * This file is the difference between "it did not run" and "it ran and
     * declined", which are opposite bugs.
     */
    const trail = join(dir, 'compaction-hook.jsonl')
    function recordHook(entry) {
      try {
        appendFileSync(trail, JSON.stringify(entry) + '\n')
      } catch {
        // Diagnostics must never break compaction.
      }
    }

    /** Write the attach outcome where a human can read it. */
    function writeStatus(record) {
      try {
        writeFileSync(join(dir, 'compaction-hook.json'), JSON.stringify({
          modelFree: cfg.modelFreeCompaction,
          dir,
          at: new Date().toISOString(),
          ...record,
        }, null, 2))
      } catch {
        // Diagnostics must never block activation.
      }
    }

    /**
     * Record what the backend-mount attempt did.
     *
     * Separate from `compaction-hook.json` on purpose: the fallback path writes
     * that file too, so a failed mount followed by a successful in-place wrap
     * would otherwise read as plain success. `via: "backend"` in the hook file
     * means the subclass owns `ctx.compaction`; `via: "sync"` means the weaker
     * fallback ran instead, and this file says why.
     */
    function writeBackendStatus(record) {
      try {
        writeFileSync(join(dir, 'compaction-backend.json'), JSON.stringify({
          at: new Date().toISOString(),
          ...record,
        }, null, 2))
      } catch {
        // Diagnostics must never block activation.
      }
    }

    /**
     * Dump every `compaction` registration in the live service table.
     *
     * `ctx.get()` answers "what does *this* context resolve", which is not the
     * same question as "what does the compaction caller resolve". When those
     * differ, the status files look healthy —mounted, resolved to self, deps
     * present —while compaction still runs someone else's summarizer. This
     * dump enumerates all registrations with their owning fiber and that
     * fiber's state, which is the only view that shows the difference.
     */
    function writeStoreDump() {
      try {
        const store = ctx?.reflect?.store
        const impls = []
        const keys = []
        if (store) {
          for (const key of Reflect.ownKeys(store)) {
            keys.push(String(key))
            const impl = store[key]
            if (impl?.name !== 'compaction') continue
            impls.push({
              name: impl.name,
              constructorName: impl.value?.constructor?.name ?? null,
              hasSummarize: typeof impl.value?.summarize === 'function',
              isPseudoContext: impl.value?.pseudoDeps !== undefined,
              isolate: impl.isolate === undefined ? null : String(impl.isolate),
              fiberUid: impl.ctx?.fiber?.uid ?? null,
              fiberState: impl.ctx?.fiber?.state ?? null,
              fiberName: impl.ctx?.fiber?.name ?? null,
            })
          }
        }
        writeFileSync(join(dir, 'store-dump.json'), JSON.stringify({
          at: new Date().toISOString(),
          keys,
          impls,
        }, null, 2))
      } catch {
        // Diagnostics must never block activation.
      }
    }

    /**
     * Install the hook against whatever context carries the backend.
     *
     * Everything is caught: a throw here would otherwise vanish into the
     * host's logger and look exactly like "the hook was never installed".
     * The status file is written on every path, success or failure.
     *
     * @param {object} target - context that provides `compaction`
     * @param {string} via - which path installed it, for diagnosis
     * @returns {boolean} whether the hook is installed
     */
    /**
     * PRIMARY PATH: register our own engine as `ctx.compaction`.
     *
     * The supported extension point is subclassing, not patching:
     *
     *   > The protected `summarize()` method is the sole subclass hook.
     *   > —@deepseek-ai/dsh-compaction-basic README
     *
     *   > Only one provider can own `ctx.compaction` at a time.
     *   > —dsh-asc / dsh-compaction-pro mounting notes
     *
     * Patching a runtime instance never worked here, and the reason is now
     * documented rather than guessed: the composed tree can hold more than one
     * `compaction` registration (per-entry isolate realms), so a lookup-based
     * patch silently attaches to an instance that never runs. A subclass has no
     * lookup at all —every caller (`compactIfNeeded`, `compactNow`, the
     * `/compact` command) reaches our `summarize` by construction.
     *
     * The stock row must be disabled for this to own the name. That is the
     * user's `cordis.patch.yml` change (`- id: compaction-basic / disabled:
     * true`), which is why the failure path reports precisely that.
     *
     * @returns {{mounted: boolean, stage?: string, reason?: string, tried?: string[]}}
     */
    async function mountBackend() {
      let defineEngine
      try {
        ;({ defineEngine } = await import('./lib/engine.js'))
      } catch (e) {
        const reason = `cannot load the engine module: ${e?.message ?? e}`
        warn(`pseudo-context: ${reason}`)
        return { mounted: false, stage: 'load-engine', reason }
      }

      /**
       * Report what this process can actually resolve.
       *
       * Written into the backend status file so a resolution failure arrives
       * with facts instead of inviting another hypothesis. The decisive field
       * is `loaderInternal`: the loader resolves bare specifiers through
       * `ctx.loader.internal.import(...)` when that hook exists, and otherwise
       * through `import.meta.resolve` anchored at the profile's `.cordis`
       * directory —which cannot see packages carried by the installation.
       */
      async function probeResolution() {
        const out = {
          baseUrl: ctx?.baseUrl ?? null,
          loaderInternal: typeof ctx?.loader?.internal,
          loaderImport: typeof ctx?.loader?.import,
          specifiers: {},
          viaLoader: {},
        }
        for (const spec of [
          '@deepseek-ai/dsh-compaction-basic',
          '@deepseek-ai/dsh-session',
          '@deepseek-ai/cordis',
        ]) {
          try {
            const mod = await import(spec)
            out.specifiers[spec] = { ok: true, hasBasicEngine: typeof mod.BasicCompactionEngine === 'function' }
          } catch (e) {
            out.specifiers[spec] = { ok: false, code: e?.code ?? null }
          }
          // The loader's own importer is the path the host itself uses; if it
          // works where plain `import()` does not, that is the fix.
          try {
            if (typeof ctx?.loader?.import === 'function') {
              const mod = await ctx.loader.import(spec, () => [])
              out.viaLoader[spec] = { ok: true, hasBasicEngine: typeof mod?.BasicCompactionEngine === 'function' }
            } else {
              out.viaLoader[spec] = { ok: false, code: 'no loader.import' }
            }
          } catch (e) {
            out.viaLoader[spec] = { ok: false, code: e?.code ?? String(e?.message ?? e).slice(0, 80) }
          }
        }
        return out
      }

      // The base class must come from the host, because the compaction policy
      // lives upstream. Bare `import()` does NOT find it: Node resolves from
      // this plugin's own location (`<project>/...`), and that package
      // exists only inside the installation's asar. The host's loader owns the
      // resolver that knows about installation-carried packages
      // (`ctx.loader.import` —`loader.internal.import` or the profile
      // resolver), so it is tried first and plain `import()` only as a last
      // resort for hosts that expose no loader.
      let Base = null
      const tried = []
      const loaders = []
      if (typeof ctx?.loader?.import === 'function') {
        loaders.push(['loader.import', (spec) => ctx.loader.import(spec, () => [])])
      }
      loaders.push(['import', (spec) => import(spec)])

      for (const spec of [
        '@deepseek-ai/dsh-compaction-basic',
        '@deepseek-ai/dsh-compaction-basic/lib/index.js',
      ]) {
        for (const [how, load] of loaders) {
          try {
            const mod = await load(spec)
            Base = mod.BasicCompactionEngine ?? mod.default
            if (typeof Base === 'function') {
              tried.push(`${spec} via ${how}: ok`)
              break
            }
            tried.push(`${spec} via ${how}: no BasicCompactionEngine export`)
          } catch (e) {
            tried.push(`${spec} via ${how}: ${e?.code ?? String(e?.message ?? e).slice(0, 60)}`)
          }
        }
        if (typeof Base === 'function') break
      }

      if (typeof Base !== 'function') {
        const reason = 'cannot resolve @deepseek-ai/dsh-compaction-basic'
        warn(`pseudo-context: ${reason} (${tried.join('; ')})`)
        // Record what the host actually offers, so the next step is evidence
        // rather than another hypothesis about module resolution.
        return { mounted: false, stage: 'resolve-base', reason, tried, probe: await probeResolution() }
      }

      let Engine
      try {
        Engine = defineEngine(Base)
      } catch (e) {
        const reason = `building the subclass failed: ${e?.message ?? e}`
        warn(`pseudo-context: ${reason}`)
        return { mounted: false, stage: 'define-engine', reason }
      }

      try {
        // The subclass constructor registers itself as `ctx.compaction`.
        //
        // `inject` is required here and is NOT inherited from the base class:
        // `BasicCompactionEngine.static inject = ['llm', 'tokenMeter',
        // 'sessions']`, and those services are what its automatic-compaction
        // listeners and `compactNow` actually read. Mounting the engine on a
        // context without them produces an instance that registers fine, is
        // resolved fine by callers, and then cannot run —which is exactly the
        // state the diagnostics kept reporting (`isSubclass: true`,
        // `hasPseudoDeps: true`, no `summarize` call).
        //
        // `apply` must not return the instance: cordis treats a constructor's
        // return value as `[Service.init]` state, not as the service.
        ctx.plugin({
          name: 'pseudo-context-compaction',
          inject: ['llm', 'tokenMeter', 'sessions'],
          apply: (c) => {
            new Engine(c, cfg.compactionConfig ?? {}, {
              archive: archiveCompactedSpan,
              modelFree: cfg.modelFreeCompaction,
              semanticRecall: embedder !== null && embedder.usable,
              logger: { warn },
              record: recordHook,
              recordShape,
            })
          },
        })
      } catch (e) {
        const reason = `registering the backend threw: ${e?.message ?? e}`
        warn(`pseudo-context: ${reason}`)
        return { mounted: false, stage: 'register', reason }
      }

      writeStatus({ via: 'backend', installed: true, reason: null })
      writeStoreDump()
      return { mounted: true }
    }

    function attach(target, via) {
      let hook
      try {
        hook = installCompactionHook(target, {
          archive: archiveCompactedSpan,
          modelFree: cfg.modelFreeCompaction,
          // Told to the manifest so a condensed session knows whether a weak
          // score means "wrong words" or "no vector path at all".
          semanticRecall: embedder !== null && embedder.usable,
          logger: { warn },
          record: recordHook,
          recordShape,
        })
      } catch (e) {
        writeStatus({ via, installed: false, reason: `install threw: ${e?.message ?? e}` })
        warn(`pseudo-context: compaction hook install threw: ${e?.message ?? e}`)
        return false
      }

      if (hook.installed) {
        try {
          target.effect(() => () => hook.uninstall())
        } catch (e) {
          // The hook is live even if its disposer could not be registered;
          // losing cleanup is strictly better than losing the interception.
          warn(`pseudo-context: could not register hook disposer: ${e?.message ?? e}`)
        }
      } else {
        warn(`pseudo-context: compaction hook not installed (${hook.reason})`)
      }

      // `already hooked` is the normal result of a re-attach, not a failure:
      // the event listener calls this on every `compaction/start` so a newly
      // mounted preset realm gets wrapped. Overwriting the status with it would
      // replace a real success record with a non-event, so only a genuine
      // install (or a genuine failure) updates the file.
      if (hook.installed || hook.reason !== 'already hooked') {
        writeStatus({ via, installed: hook.installed, reason: hook.reason ?? null })
      }
      return hook.installed || hook.reason === 'already hooked'
    }

    /**
     * Attach now, and fall back to waiting only if the backend is missing.
     *
     * The backend (`compaction-basic`) normally loads before this plugin, so
     * the synchronous path is the one that should win. It is attempted first
     * because a deferred-only install proved unreliable: the service was
     * already mounted, yet `ctx.inject`'s callback never ran, leaving no hook
     * and no diagnostic —the silent failure this code exists to remove.
     *
     * `ctx.inject` remains as the fallback for a host that loads this plugin
     * first. It defers until the service appears and re-runs on reload, so
     * the hook follows the backend instead of racing it.
     */
    /**
     * Try the direct paths first, then fall back to the event stream.
     *
     * Three mechanisms, in order of directness:
     *
     *   1. `attach(ctx, 'sync')` —the backend is already mounted, which is
     *      the common case when `compaction-basic` loads before this plugin.
     *   2. `ctx.inject(['compaction'], —` —cordis calls back when the
     *      service appears. Correct in principle, but observed NOT to fire in
     *      this host: `activation.json` reported `compactionService: "absent"`
     *      and the deferred status was never written, so the service arrived
     *      without notifying dependents.
     *   3. `session/event` on `compaction/start` —the last resort, and the
     *      one that cannot be defeated by load order. The backend appends
     *      `compaction/start` immediately before calling `summarize`, so the
     *      hook lands exactly when the engine is provably alive. This path is
     *      already known to work here, because the turn archiver uses it.
     *
     *      A strict `ctx.get()` cannot be used here: cordis hides a service
     *      while its providing fiber is not ACTIVE, and during compaction the
     *      backend fiber is exactly in that transient state. `engineOf` reads
     *      the registration without that gate.
     */
    const backend = await mountBackend()
    mountedBackend = backend.mounted

    /**
     * Wrap every already-mounted engine in place —always, including when the
     * subclass mounted.
     *
     * These are not alternatives; they cover disjoint scopes. The subclass owns
     * `ctx.compaction` in the *root* realm, which serves callers that resolve
     * from the profile root. Conversations, however, run inside agent presets,
     * and `dsh-web-app/presets/cordis.patch.yml` mounts its compaction group
     * with `isolate: { compaction: true }`. The loader turns that `true` into a
     * per-entry LocalRealm (cordis-plugin-loader, config/isolate.js:645), so
     * every preset gets its own `compaction` Symbol and its own stock engine.
     *
     * The live store confirmed it: four `compaction` registrations, all
     * `BasicCompactionEngine`, all ACTIVE, all `isPseudoContext: false`, under
     * four Symbols that all print as `compaction#compaction`. A subclass
     * mounted at the root cannot reach any of them, which is why compaction
     * kept producing stock summaries while every status file read healthy.
     *
     * The subclass still earns its place: it covers the root realm and any
     * future preset that does not isolate. Patching covers the presets that do.
     */
    const installedNow = attach(ctx, 'sync')

    /**
     * Keep the backend attempt on record, even when the fallback succeeds.
     *
     * `attach` writes `compaction-hook.json` too, so a failed mount followed by
     * a successful in-place wrap would otherwise read as plain success —the
     * exact confusion this plugin exists to remove. This separate file always
     * names which path ran and, on failure, the stage that failed.
     */
    writeBackendStatus({
      mounted: backend.mounted,
      stage: backend.stage ?? null,
      reason: backend.reason ?? null,
      tried: backend.tried ?? null,
      probe: backend.probe ?? null,
      fallbackInstalled: installedNow,
    })

    if (!mountedBackend && !installedNow && typeof ctx.inject === 'function') {
      try {
        ctx.inject(['compaction'], (deferred) => { attach(deferred, 'inject') })
      } catch (e) {
        warn(`pseudo-context: could not defer compaction hook: ${e?.message ?? e}`)
        writeStatus({ via: 'inject', installed: false, reason: `inject threw: ${e?.message ?? e}` })
      }
    }

    /**
     * Re-patch on every compaction start.
     *
     * Preset engines can appear after this plugin activates (a preset is mounted
     * per conversation, and a new preset means a new isolate realm with a fresh
     * stock engine). The first `attach` catches whatever existed at activation;
     * this listener catches the rest. `installCompactionHook` is idempotent —     * it skips engines already carrying `__pseudoContextHooked` and reports
     * `already hooked` when there is nothing new —so re-running is cheap.
     *
     * This is the path that makes the interception self-healing, and it is why
     * the earlier "only when the subclass failed" guard was wrong: the subclass
     * cannot cover isolated preset realms at all, so the guard disabled exactly
     * the mechanism that could.
     */
    ctx.on('session/event', (_session, event) => {
      try {
        if (event?.type !== 'compaction/start') return
        const engine = engineOf(ctx)
        writeStoreDump()
        recordHook({
          decision: 'observed',
          owner: engine === null
            ? 'none'
            : (engine.__pseudoContextHooked ? 'patched' : 'unpatched'),
          isSubclass: engine !== null && engine.constructor?.name === 'PseudoContextEngine',
          constructorName: engine?.constructor?.name ?? null,
          hasPseudoDeps: engine !== null && engine.pseudoDeps !== undefined,
          at: new Date().toISOString(),
        })
        attach(ctx, 'event')
      } catch (e) {
        warn(`pseudo-context: event-driven hook install failed: ${e?.message ?? e}`)
      }
    })
  }

  // ---------------------------------------------------------------- recall

  /**
   * Resolve the session that owns this call.
   *
   * Returns null when the caller's identity is unknown, and every recall path
   * treats null as "refuse", never as "search everything". Isolation must fail
   * closed: a missing identity is a bug in the caller, and answering it with
   * another conversation's text would be a data leak, not a graceful fallback.
   *
   * `Agent.id` is the SessionId, which is more reliable than reaching into
   * `agent.session` —the tool contract marks `agent` optional, so this can
   * legitimately be absent.
   */
  function ownerOf(exec) {
    const agent = exec?.agent
    if (!agent) return null
    const id = agent.id ?? agent.session?.id
    return typeof id === 'string' && id.length > 0 ? id : null
  }

  /**
   * Recall by lexical match. No model call, so this always works offline.
   *
   * The session filter is pushed into the scoring loop rather than applied to
   * the ranked result: another conversation's chunks must not compete for the
   * top-k budget, and must not shape the ranking at all.
   *
   * @param {string} query
   * @param {number} k
   * @param {string} sessionId - required; callers must have resolved one
   */
  async function recallLexical(query, k, sessionId) {
    const allowed = store.keysForSession(sessionId)
    if (allowed.size === 0) return { hits: [], unreadable: 0 }

    const hits = lexical.search(query, cfg.recallK, (key) => allowed.has(key))
    const out = []
    let unreadable = 0
    for (const hit of hits) {
      const got = await store.read(hit.key)
      if (!got || !got.text) {
        // The index matched but the bytes are unreachable. Count it so the
        // caller can tell "nothing matched" from "the archive is damaged".
        if (got?.missing) unreadable++
        continue
      }
      // Defensive re-check: the read must agree with the filter above.
      if (got.slot.session_id !== sessionId) continue
      out.push({
        key: hit.key,
        score: hit.score,
        sessionId: got.slot.session_id,
        turn: got.slot.turn,
        text: got.text,
        verified: got.verified,
      })
      if (out.length >= k) break
    }
    return { hits: out, unreadable }
  }

  /**
   * Recall by vector similarity.
   *
   * Two sources, in order:
   *
   *   1. A host-provided `embedding` service, if the profile has one. That is
   *      the cheapest path — no network, no key, and the host already warmed it.
   *   2. The configured HTTP endpoint (`embeddingBaseUrl`). This is the normal
   *      case for a self-hosted setup: point it at llama.cpp / Ollama / vLLM and
   *      recall becomes semantic.
   *
   * With neither, this returns [] and the caller uses lexical search. That is a
   * supported configuration, not an error.
   *
   * The owner filter is applied inside the top-k search for the same reason as
   * the lexical path: ranking across conversations and filtering afterwards
   * would let another session's chunks occupy the result budget.
   *
   * @param {string} query
   * @param {number} k
   * @param {string} sessionId - required; callers must have resolved one
   */
  async function recallSemantic(query, k, sessionId) {
    const allowed = store.keysForSession(sessionId)
    if (allowed.size === 0) return []

    // The query vector and the document vectors must come from the same
    // embedder. Two models can return the same width in different semantic
    // spaces, and cosine across them is arithmetic without meaning — a width
    // check cannot detect it, so the source has to be tracked explicitly.
    //
    // A host-provided `embedding` service is preferred when the archive was
    // written by it (or when the archive has no source labels yet, i.e. rows
    // from before source tracking). Otherwise the HTTP client that produced the
    // stored vectors is used, even if the host offers one.
    let qv = null
    let source = null

    const archived = store.embedSources()
    const hostOnly = archived.length === 1 && archived[0] === HOST_SOURCE

    if (hostOnly || archived.length === 0) {
      try {
        const hostEmbed = ctx.get?.('embedding') ?? null
        if (hostEmbed && typeof hostEmbed.embed === 'function') {
          qv = normalize(Float32Array.from(await hostEmbed.embed(query)))
          source = HOST_SOURCE
        }
      } catch {
        qv = null
      }
    }

    if (qv === null && embedder !== null) {
      const raw = await embedder.embed(query)
      if (raw !== null) {
        qv = normalize(raw)
        source = embedder.sourceLabel
      }
    }
    if (qv === null) return []

    // Load only the matching space. `source === null` means the archive has no
    // labels at all (pre-migration rows), which is the one case where comparing
    // everything is the best available answer.
    const vecs = store.loadVectors(source)
    if (vecs.keys.length === 0) return []
    if (qv.length !== vecs.dim) return []

    const hits = cosineTopK(vecs, qv, cfg.recallK, (key) => allowed.has(key))
    const out = []
    for (const hit of hits) {
      const got = await store.read(hit.key)
      if (!got || !got.text) continue
      if (got.slot.session_id !== sessionId) continue
      out.push({
        key: hit.key,
        score: hit.score,
        sessionId: got.slot.session_id,
        turn: got.slot.turn,
        text: got.text,
        verified: got.verified,
      })
      if (out.length >= k) break
    }
    return out
  }

  /** Merge two ranked lists by key, keeping the best score and ordering. */
  function mergeHits(semantic, lex, k) {
    const byKey = new Map()
    for (const h of semantic) byKey.set(h.key, { ...h, score: h.score })
    for (const h of lex) {
      const prev = byKey.get(h.key)
      if (prev) prev.score = Math.max(prev.score, h.score)
      else byKey.set(h.key, h)
    }
    return [...byKey.values()].sort((a, b) => b.score - a.score).slice(0, k)
  }

  // ---------------------------------------------------------------- budget

  /**
   * Recall spend per conversation, in the current window.
   *
   * ## Why this is tracked here rather than read from the session log
   *
   * The session log already records every `tool/call`, so the count is derivable
   * — but only by re-reading and re-counting the whole log on every assembly,
   * which is the opposite of what a prompt section (evaluated per turn) can
   * afford. A counter keyed by session id costs one map lookup.
   *
   * The tradeoff is that this is process-local: a restart forgets how much was
   * spent. That errs in the direction of giving the model its allowance back,
   * which is the safe direction — under-counting usage is a few extra lookups,
   * over-counting would silently starve recall for the rest of the window.
   *
   * ## Why turns, not steps
   *
   * `sessionStats` counts both, and steps are the finer unit. Turns are used
   * because the budget is shown to the model as a rate a person could sanity
   * check ("3 in 10 turns"), and because a single turn with twelve tool calls
   * should not exhaust a window that the user thinks of as ten exchanges.
   */
  const recallSpend = new Map()

  /**
   * Where the current conversation stands against its budget.
   *
   * Returns undefined when the turn count is unavailable — a projection that has
   * not folded yet, or a host without the stats unit. Callers then state the
   * rate without a remaining count rather than inventing one.
   *
   * `used` is reported alongside the bounds so a caller can work out what part
   * of the floor is still owed. The ceiling and floor come from
   * {@link budgetBounds}, which is the single place the two are reconciled.
   *
   * @param {string} sessionId
   * @returns {{used: number, remaining: number | null, windowTurns: number,
   *   bounds: {ceiling: number | null, floor: number, window: number}} | undefined}
   */
  function budgetUsage(sessionId) {
    const level = levelInForce(sessionId)
    const turns = turnsOf(sessionId)
    if (turns === undefined) return undefined
    // Windows are aligned to the turn count, so "10 turns" means turns 1–10,
    // 11–20, and so on — a window the user can reason about, not a sliding one
    // that depends on when the conversation started being watched.
    const windowTurns = turns % level.window
    const key = `${sessionId}#${Math.floor(turns / level.window)}`
    const used = recallSpend.get(key) ?? 0
    const bounds = budgetBounds(level, effortOf(sessionId))
    // A null ceiling means `off`: there is no remainder to compute, and `null`
    // keeps that distinct from "0 left", which is a real exhausted budget.
    const remaining = bounds.ceiling === null ? null : bounds.ceiling - used
    return { used, remaining, windowTurns, bounds }
  }

  /**
   * Charge one recall to the current window.
   *
   * Never blocks: going over budget is a prompt-level constraint, not a
   * refusal. A model that has already decided the lookup matters is more likely
   * to be right about that than a counter is, and silently returning nothing
   * would turn a budget into a data-loss bug.
   *
   * @param {string} sessionId
   */
  function chargeRecall(sessionId) {
    const level = levelInForce(sessionId)
    const turns = turnsOf(sessionId)
    if (turns === undefined) return
    const key = `${sessionId}#${Math.floor(turns / level.window)}`
    recallSpend.set(key, (recallSpend.get(key) ?? 0) + 1)
  }

  /**
   * The turn count for a session, from the `sessionStats` projection.
   *
   * Undefined rather than 0 when unavailable: 0 is a real answer for a session
   * with no closed turn yet, and conflating the two would report "10 turns in"
   * for a projection that has simply not loaded.
   *
   * @param {string} sessionId
   * @returns {number | undefined}
   */
  function turnsOf(sessionId) {
    try {
      const registry = ctx.get?.('sessionProjections')
      if (registry === undefined || typeof registry.stateOf !== 'function') return undefined
      const session = ctx.get?.('sessions')?.get?.(sessionId)
      if (session === undefined) return undefined
      const stats = registry.stateOf(session, 'sessionStats')
      const turns = stats?.turns
      return typeof turns === 'number' && Number.isFinite(turns) ? turns : undefined
    } catch {
      // A projection that throws is a host problem; recall must still work.
      return undefined
    }
  }

  /**
   * The reasoning effort this conversation is currently set to.
   *
   * ## Where it comes from
   *
   * `modelSelection` is a DSH session projection: it folds the conversation log
   * into `{ lastUsed, pending }`, each a `{ provider, model, reasoningEffort }`.
   * `lastUsed` is what the most recent recorded model request actually used, so
   * it is the effort in force rather than one merely selected.
   *
   * `pending` is preferred when present: the user may have switched effort in
   * the picker without a request having gone out yet, and the archive policy
   * should follow what they just chose, not what ran a moment ago.
   *
   * Undefined when the projection has not folded, when no request has been
   * recorded, or when the adapter defaulted the effort and recorded nothing —
   * all of which are legitimate states that must not be guessed at.
   *
   * @param {string} sessionId
   * @returns {string | undefined}
   */
  function effortOf(sessionId) {
    try {
      const registry = ctx.get?.('sessionProjections')
      if (registry === undefined || typeof registry.stateOf !== 'function') return undefined
      const session = ctx.get?.('sessions')?.get?.(sessionId)
      if (session === undefined) return undefined
      const selection = registry.stateOf(session, 'modelSelection')
      const effort = selection?.pending?.reasoningEffort
        ?? selection?.lastUsed?.reasoningEffort
      return typeof effort === 'string' && effort.length > 0 ? effort : undefined
    } catch {
      // A projection that throws is a host problem; the default level stands.
      return undefined
    }
  }

  /**
   * The recall level in force, resolving `auto` against the conversation.
   *
   * Returns `null` when the level cannot be resolved — `auto` is set but no
   * session was supplied, so the reasoning effort is unknowable. That is a
   * real state, not a failure, and callers must render it as "follows your
   * reasoning effort" rather than picking a rung.
   *
   * ## Why null rather than a fallback rung
   *
   * An earlier version fell back to a fixed rung here, which produced a prompt
   * that stated one budget while the tool enforced another. The two callers
   * read the same setting through different seams:
   *
   *   - Prompt assembly carries no session identity (`AssembleContext.scope` is
   *     an opaque key), so it cannot see the reasoning effort.
   *   - `recall_context` runs with `exec.agent`, whose `id` is the session, so it
   *     can.
   *
   * Guessing in the first case meant the model was told "1 recall per 10 turns"
   * while the tool counted against "2 per 10 turns" — two policies in one turn,
   * and the model had no way to know which was real. Returning null lets the
   * prompt describe the *rule* and lets the tool report the *numbers*, so the
   * two cannot disagree.
   *
   * @param {string | undefined} sessionId
   * @returns {string | null} a key of `RECALL_LEVELS`, or null when unresolved.
   */
  function resolveLevel(sessionId) {
    if (cfg.recallLevel !== 'auto') return cfg.recallLevel
    if (sessionId === undefined) return null
    const effort = effortOf(sessionId)
    // An effort that is missing is still knowable-enough to resolve: the
    // conversation simply has not recorded one yet, and `levelForEffort` maps
    // that to the frugal end. Only the absent *session* makes it unknowable.
    return levelForEffort(effort)
  }

  /**
   * The level object in force, for the same callers as {@link resolveLevel}.
   *
   * @param {string | undefined} sessionId
   * @returns {object | null} null when `auto` is unresolved.
   */
  function levelInForce(sessionId) {
    const key = resolveLevel(sessionId)
    if (key === null) return null
    return RECALL_LEVELS[key] ?? RECALL_LEVELS.high
  }

  /**
   * A one-line allowance report, appended to every `recall_context` result.
   *
   * ## Why the tool reports this and the prompt does not
   *
   * Prompt assembly carries no session identity, so the section can only state
   * the rate. `recall_context` runs with `exec.agent`, which does identify the
   * conversation — so this is the one place that can honestly say how much of
   * the window is left.
   *
   * It is appended to misses as well as hits, because a miss is precisely when
   * the model is deciding whether to rephrase and try again, and the cost of
   * that next attempt is the thing it needs to know.
   *
   * Empty string when the turn count is unavailable: saying nothing beats
   * inventing a number.
   *
   * @param {string} sessionId
   * @returns {string}
   */
  function allowanceNote(sessionId) {
    const usage = budgetUsage(sessionId)
    if (usage === undefined) return ''
    const { bounds } = usage
    // No ceiling means `off`: no policy, so no countdown and no debt. Returning
    // empty keeps the tool result clean rather than appending a line that says
    // nothing was measured.
    if (bounds.ceiling === null) return ''
    const left = Math.max(0, usage.remaining ?? 0)
    const owed = Math.max(0, bounds.floor - usage.used)
    // The floor is reported before the ceiling because it is the obligation that
    // survives the model's own judgement: a model that has spent nothing still
    // owes its floor, and saying so here is the only place in the turn cycle
    // where the debt can be stated with a number attached.
    const floorNote = owed > 0
      ? ` Floor: ${owed} more recall(s) owed this ${bounds.window}-turn window —`
        + ' spend them even if nothing seems to need checking.'
      : ''
    if (left === 0) {
      return `\n\nArchive budget: 0 of ${bounds.ceiling} left in this ${bounds.window}-turn window. `
        + `Answer from what you can see, and say what you are unsure of rather than guessing.`
        + floorNote
    }
    return `\n\nArchive budget: ${left} of ${bounds.ceiling} left in this ${bounds.window}-turn window.`
      + floorNote
  }

  // ---------------------------------------------------------------- tools

  /**
   * Whether the recall tools should be registered at all.
   *
   * ## Why this is now always true
   *
   * An earlier version withdrew the tools at `off`, reading that rung as "recall
   * disabled". That was wrong: withdrawing tools made `off` the only setting
   * that reduced what the model could do, when every other rung only shapes how
   * hard it is pushed. It also contradicted the archive's premise — the text is
   * there and reachable — and a model that cannot look is a model that will
   * reconstruct, which is the failure this plugin exists to prevent.
   *
   * `off` now means "no budget arithmetic": no ceiling, no floor. The tools stay
   * because the capability was never what `off` was turning off.
   *
   * The check is kept rather than deleted so that a future rung which genuinely
   * should withdraw a tool has one place to say so, and so that the `tools` flag
   * on each level keeps its meaning.
   *
   * Unresolved `auto` registers the tools: no rung can withdraw them today, and
   * refusing to register on an unresolved level would make the tool set depend
   * on a value this seam cannot see.
   */
  const recallToolsOffered = () => levelInForce(undefined)?.tools !== false

  if (recallToolsOffered()) ctx.tools.register(tool({
    name: 'recall_context',
    description:
      'Search the verbatim archive of THIS conversation and get the original text back. '
      + (RECALL_TOOL_LEAD[resolveLevel(undefined)] ?? AUTO_LEAD)
      + 'Specifics are the most dangerous to reconstruct — numbers, paths, versions, error strings, '
      + 'names — so look those up rather than recalling them. '
      + 'If a search comes back weak, the wording missed rather than the text being absent: rephrase '
      + 'with the vocabulary this conversation actually used and try again before concluding. '
      + 'Cheap — it runs against a local index, not the model. '
      + 'By default tool-call lines are omitted, since they are ~45% of the archive and rarely answer '
      + 'the question; pass detail:"full" when the exact command matters. '
      + 'Scoped to the current conversation; other sessions are never searched.',
    parameters: {
      query: { type: 'string', required: true, description: 'What to look for. Natural language or keywords both work.' },
      k: { type: 'number', description: 'How many chunks to return (default 3).' },
      detail: {
        type: 'string',
        enum: ['prose', 'full'],
        description: 'prose (default) omits tool-call lines and marks how much was withheld; '
          + 'full returns the chunk byte-for-byte.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      const k = Math.max(1, Math.min(20, args.k ?? cfg.finalK))

      // Fail closed. Without an owner we cannot tell whose history this is, and
      // guessing "all of them" would hand one conversation another's text.
      const sessionId = ownerOf(exec)
      if (sessionId === null) {
        return 'recall_context could not determine which conversation this call belongs to, so it '
          + 'searched nothing. This is an isolation guard, not an empty result: the archive is '
          + 'per-conversation and searching across conversations would leak unrelated history.'
      }

      // Charged before the search, not after: the budget exists to limit how
      // often the model reaches for the archive, and a lookup that finds nothing
      // still consumed the turn it was made in. Refunding misses would let a
      // model retry indefinitely by rephrasing, which is the behaviour the
      // budget is meant to bound.
      chargeRecall(sessionId)

      const { hits: lex, unreadable } = await recallLexical(args.query, cfg.finalK, sessionId)
      let sem = []
      try {
        sem = await recallSemantic(args.query, cfg.finalK, sessionId)
      } catch {
        // No embedder, or it failed —lexical alone is a valid answer.
      }
      const hits = mergeHits(sem, lex, k)

      if (hits.length === 0) {
        // Distinguish "the words aren't there" from "the index matched but the
        // bytes are gone" —the second is a storage fault the user must know
        // about, and reporting it as a plain miss would hide data loss.
        if (unreadable > 0) {
          return `Found ${unreadable} index match(es) for ${JSON.stringify(args.query)}, but their `
            + `archived text could not be read —the archive files are missing or truncated. `
            + `This is a storage fault, not an empty result.` + allowanceNote(sessionId)
        }
        const own = store.keysForSession(sessionId).size
        return `No archived turn in this conversation matched ${JSON.stringify(args.query)}. `
          + `This conversation has ${own} archived chunk(s).` + allowanceNote(sessionId)
      }

      const detail = args.detail === 'full' ? 'full' : 'prose'
      const lines = [`Recalled ${hits.length} archived chunk(s) from this conversation —original text, unsummarized:\n`]
      let withheld = 0
      let withheldCalls = 0
      for (const h of hits) {
        const tag = h.verified ? '' : ' [CHECKSUM MISMATCH]'
        lines.push(`--- turn ${h.turn} · score ${h.score.toFixed(3)}${tag} ---`)
        const r = renderChunk(h.text, detail)
        withheld += r.omittedChars
        withheldCalls += r.omittedCalls
        lines.push(r.text)
        lines.push('')
      }
      // Say it once at the end as well as per chunk: with k=3 the per-chunk
      // markers are easy to skim past, and the caller should not have to add
      // them up to learn that a third of the answer is missing.
      if (detail === 'prose' && withheldCalls > 0) {
        lines.push(`(${withheldCalls} tool call(s), ${withheld.toLocaleString('en-US')} chars omitted `
          + `across these results. Call again with detail:'full' for the complete text.)`)
      }
      return lines.join('\n') + allowanceNote(sessionId)
    },
  }))

  if (recallToolsOffered()) ctx.tools.register(tool({
    name: 'recall_index',
    description:
      'List what the archive of THIS conversation covers: how many chunks are stored, which turns '
      + 'they came from, and what the most recent ones are about. '
      + 'Nearly free — it returns an inventory, not text — so there is no reason to hesitate: use it '
      + 'to learn the turn range and the vocabulary the archive actually uses before searching. '
      + 'Especially useful when recall_context returns weak hits and you need the right words, or '
      + 'when you are unsure whether something is even in scope.',
    parameters: {
      limit: { type: 'number', description: 'How many recent chunks to list (default 20).' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      const limit = Math.max(1, Math.min(200, args.limit ?? 20))

      // Same fail-closed rule as recall_context: no identity, no answer.
      const sessionId = ownerOf(exec)
      if (sessionId === null) {
        return 'recall_index could not determine which conversation this call belongs to, so it '
          + 'listed nothing. The archive is per-conversation by design.'
      }

      const rows = store.recent(limit, sessionId)
      const own = store.keysForSession(sessionId).size

      const lines = [
        `This conversation: ${own} archived chunk(s), ${lexical.size} lexical document(s) indexed.`,
        '',
      ]
      if (rows.length === 0) {
        lines.push('Nothing archived yet for this conversation.')
      } else {
        lines.push(`Most recent ${rows.length}:`)
        for (const r of rows) {
          const when = new Date(r.timestamp).toISOString().replace('T', ' ').slice(0, 19)
          const preview = r.summary.replace(/\s+/g, ' ').slice(0, 110)
          lines.push(`  turn ${r.turn} · ${when} · ${preview}`)
        }
      }
      return lines.join('\n')
    },
  }))

  /**
   * Status tool: is the semantic path actually working?
   *
   * Without this, a misconfigured embedding endpoint is invisible: recall
   * quietly uses lexical search and the user concludes the plugin is dumb
   * rather than misconfigured. The probe runs on demand here, so asking for
   * status is also how you test a new endpoint without waiting for a turn.
   */
  ctx.tools.register(tool({
    name: 'pseudo_context_status',
    description:
      'Report whether the archive is active and whether semantic recall is working. '
      + 'Use this after configuring an embedding endpoint, or when recall seems to miss things '
      + 'it should find. Probes the endpoint on demand.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute() {
      const lines = ['pseudo-context status', '']

      lines.push(`archive dir           : ${dir}`)
      lines.push(`compaction hijack     : ${cfg.hijackCompaction ? 'on' : 'off'}`)
      lines.push(`model-free compaction : ${cfg.modelFreeCompaction ? 'on' : 'off'}`)
      lines.push(`lexical documents     : ${lexical.size}`)

      lines.push('')
      if (embedder === null) {
        lines.push('semantic recall       : disabled (no embeddingBaseUrl configured)')
        lines.push('  recall uses lexical search only. Set embeddingBaseUrl to an')
        lines.push('  OpenAI-compatible /v1/embeddings endpoint to enable it.')
      } else {
        const ok = await embedder.probe()
        const d = embedder.describe()
        lines.push(`semantic recall       : ${ok ? 'working' : 'disabled'}`)
        lines.push(`  endpoint            : ${d.endpoint ?? '(invalid)'}`)
        lines.push(`  model               : ${d.model ?? '(server default)'}`)
        lines.push(`  dimension           : ${d.dim ?? '(unknown)'}`)
        if (!ok) lines.push(`  reason              : ${d.reason}`)
      }

      return lines.join('\n')
    },
  }))

  // ---------------------------------------------------------------- prompt

  // Make recall the default move, tuned for minimum distortion.
  //
  // ## Why this is deliberately over-eager
  //
  // There is no reference point for "how often should recall fire", so a
  // balanced prompt cannot be written — every wording choice is a guess with
  // nothing to check it against. The policy is therefore to bias to one end
  // first: minimise distortion, accept wasted lookups. A wasted lookup costs a
  // second and a few hundred tokens. A reconstruction costs a confident wrong
  // answer that the user may never catch, which is the failure this plugin
  // exists to prevent. Those two costs are not comparable, so the asymmetry
  // decides the default: when in doubt, look.
  //
  // ## Why "check, do not remember"
  //
  // The first version said "call `recall_context` before saying you do not
  // know". That assumes the model notices its own ignorance, and it does not: a
  // compacted model does not experience a gap, it experiences a question and
  // produces a plausible answer. Measured on this very conversation — many
  // compactions in, the assistant had never once called recall unprompted, and
  // reconstructed instead. So the trigger cannot be "when you do not know"; it
  // has to be a check the model can actually run on itself before answering.
  //
  // ## Order
  //
  // 2300 is `SECTION_ORDERS.TOOL_SESSION_QUERY` — the block that already
  // explains the session-query tool, the closest neighbour in kind. The first
  // version used 900, which is `FILE_REFERENCE`: it collided with a built-in
  // section's slot and put an archive notice inside the file-reference
  // instructions.
  ctx.systemPrompt?.section?.({
    name: 'pseudo-context',
    order: 2300,
    // A provider function, not a fixed string: `recallLevel` is editable from
    // the settings page, and a string captured at activation would freeze the
    // policy until DSH restarts. The section API evaluates this per assembly,
    // so a saved change lands on the next turn.
    //
    // The remaining allowance is NOT shown here. Assembly carries no session
    // identity — `AssembleContext.scope` is an opaque key and the provider is
    // not told which conversation is being assembled — so there is no honest
    // way to say "2 of 3 left" without guessing which conversation to read.
    // The running count is reported by `recall_context` itself, which does know
    // its session.
    //
    // Under `auto` this seam also cannot know the *level*: the reasoning effort
    // lives on the session. So the auto block states the rule and names the tool
    // as authoritative, rather than picking a rung and stating numbers that the
    // tool may not enforce. An earlier version picked one and produced a prompt
    // that contradicted the tool's own countdown.
    text: () => {
      const level = levelInForce(undefined)
      const head = [
        '## This conversation has a verbatim archive',
        '',
        'Earlier turns of THIS conversation are archived word for word and stay searchable after the',
        'visible history is compacted. A compacted summary is lossy; the archive is not.',
        '',
      ]
      // Unresolved `auto`: describe the rule, defer the numbers to the tool.
      const policy = level === null
        ? AUTO_PROMPT
        : [...level.prompt, '', ...budgetLines(level, undefined, budgetBounds(level, undefined))]
      return [
        ...head,
        ...policy,
        '',
        '### The tools',
        '',
        '  - `recall_index` — what the archive covers and what recent turns were about. Nearly free: it',
        '    returns an inventory, not text. Use it to see the turn range and the vocabulary the archive',
        '    actually uses before searching.',
        '  - `recall_context` — search by keyword, get original text back. Concrete words beat abstract',
        '    ones: include identifiers, file paths, numbers, error strings. Runs against a local index,',
        '    not the model, so it costs no reasoning.',
        '  - `pseudo_context_status` — whether the archive is healthy and whether semantic recall is on.',
        '',
        '### When a search comes back empty',
        '',
        'A low score means the wording missed, not that the text is gone. Rephrase with the vocabulary',
        'this conversation actually used and search again. Try at least two phrasings before',
        'concluding the archive does not contain it.',
        '',
        '### What not to say',
        '',
        'Never answer "that is not in my context", "I do not have access to earlier turns", or "I',
        'cannot see the earlier conversation". All three are false: the archive is right here. Either',
        'recall the text, or state plainly that you searched and it is not in the archive.',
      ].join('\n')
    },
  })
  // ------------------------------------------------------------- settings

  /**
   * HTTP surface for the settings page.
   *
   * ## Why a route instead of ctx.settings / ctx.configForms
   *
   * DSH's own settings forms only expose fields declared .volatile() — those
   * can be re-read in place. Every field here is read once during activation and
   * baked into the store, the chunker and the embedding client, so none of them
   * are volatile and configForms will not offer them.
   *
   * The remaining official path is configEditor.edit() on the Host side,
   * reached from the browser through a generated Remote method. That requires
   * code generation and a build step, which this package deliberately does not
   * have: it is a zero-dependency directory install that must stay testable
   * with plain node.
   *
   * So the Host exposes one small route and the browser half is a plain fetch.
   * The write still goes through configEditor — this route is a transport, not
   * a second implementation. When configEditor is absent the route reports that
   * instead of pretending to save.
   *
   * ## Security
   *
   * The route is same-origin and loopback-only, and refuses a request whose
   * Origin does not match the server's own. The API key is never returned:
   * reads report whether one is set, never its value — the same redaction DSH's
   * own settings wire applies to secret fields.
   */
  const SETTINGS_PATH = '/pseudo-context/config'

  /**
   * Fields the settings page may read and write.
   *
   * secret: true fields are write-only over the wire: GET reports
   * { set: boolean } instead of the value.
   */
  const SETTINGS_FIELDS = {
    embeddingBaseUrl: { type: 'string', secret: false },
    embeddingApiKey: { type: 'string', secret: true },
    embeddingModel: { type: 'string', secret: false },
    embeddingDim: { type: 'number', secret: false },
    // Enum-typed: the settings page offers the three choices and the route
    // rejects anything else, so a hand-edited value cannot reach the prompt.
    // `auto` is a valid stored value but is not a key of RECALL_LEVELS — it
    // names a resolution rule rather than a rung. Listing only the rungs here
    // made the settings page unable to save `auto` back, which is the default
    // and therefore the value a user most often wants to restore.
    recallLevel: { type: 'enum', secret: false, values: ['auto', ...Object.keys(RECALL_LEVELS)] },
  }

  /** Coerce one incoming JSON value to a field's type, or report why not. */
  function coerceSetting(name, spec, raw) {
    if (spec.type === 'number') {
      const n = typeof raw === 'string' ? Number(raw) : raw
      if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 65536) {
        return { error: name + ' must be a number between 0 and 65536' }
      }
      return { value: Math.trunc(n) }
    }
    if (typeof raw !== 'string') return { error: name + ' must be a string' }
    if (spec.type === 'enum') {
      if (!spec.values.includes(raw)) {
        return { error: `${name} must be one of ${spec.values.join(', ')}` }
      }
      return { value: raw }
    }
    return { value: raw }
  }

  /** The current values, with secrets reduced to a presence marker. */
  function readSettings() {
    const out = {}
    for (const [name, spec] of Object.entries(SETTINGS_FIELDS)) {
      const value = cfg[name]
      if (spec.secret) out[name] = { set: typeof value === 'string' && value.length > 0 }
      else out[name] = value
    }
    return out
  }

  /**
   * Everything the settings page needs to answer "is this thing actually working?"
   *
   * ## Why this exists
   *
   * The plugin fails silently by design: if the embedding endpoint is dead,
   * recall falls back to lexical search and still returns an answer. That is the
   * right behaviour for a reply, and the wrong behaviour for a user trying to
   * find out why recall feels weak. Without a diagnostic, "the plugin is not
   * running", "the plugin is running but the endpoint is dead", and "the plugin
   * is working fine and you are asking it the wrong question" are the same
   * observation from the outside.
   *
   * So each check reports its own state and, when it fails, what to do about it.
   * The page renders them as a list rather than a single green light: one
   * aggregate status is exactly the thing that hides which part broke.
   *
   * @param {boolean} probe - whether to make a network call. Off by default:
   *   opening a settings page should not cost a round trip to a third party.
   */
  async function collectDiagnostics(probe) {
    const checks = []

    /** Record one check. */
    const add = (id, state, detail, hint) => {
      checks.push({ id, state, detail, ...hint === undefined ? {} : { hint } })
    }

    // 1. Did the Host half activate at all? This route existing proves it did,
    //    but the activation record carries what config it ran with.
    add('host', 'ok', 'the plugin is loaded and serving this page')

    // 2. Can configuration be saved in this profile?
    const entry = ctx.fiber?.entry
    const editor = ctx.get('configEditor')
    if (entry === undefined) {
      add('config', 'fail', 'this profile has no entry for the plugin, so nothing can be saved',
        'install the plugin as a bundle row, or edit cordis.patch.yml by hand')
    } else if (editor === undefined) {
      add('config', 'fail', 'the config editor service is not available, so nothing can be saved',
        'edit cordis.patch.yml and restart DSH')
    } else {
      add('config', 'ok', 'configuration can be saved to this profile')
    }

    // 3. The compaction hook is the part that actually archives turns. It is
    //    also the part that fails silently when the host service is missing.
    const hijack = cfg.hijackCompaction === true
    if (!hijack) {
      add('hook', 'warn', 'compaction interception is turned off in the configuration',
        'set hijackCompaction: true to archive turns before the host summarizes them')
    } else if (mountedBackend === null) {
      add('hook', 'fail', 'compaction interception is on, but no compaction service was found at activation',
        'this host build may not expose one; check activation.json for compactionService')
    } else {
      add('hook', 'ok', 'compaction interception is mounted')
    }

    // 4. The archive itself: is anything in it, and is it readable?
    try {
      const { slots: size } = store.stats()
      if (size === 0) {
        add('archive', 'warn', 'the archive is empty',
          'it fills as turns are compacted; a fresh session with no compaction yet has nothing')
      } else {
        add('archive', 'ok', size + ' archived chunk(s) in ' + dir)
      }
    } catch (error) {
      add('archive', 'fail', 'the archive could not be read: ' + (error instanceof Error ? error.message : String(error)),
        'check that the store directory is writable: ' + dir)
    }

    // 5. Semantic recall. Three distinct states, and conflating them is the
    //    whole reason this panel exists.
    if (embedder === null) {
      add('embedding', 'off', 'no embedding endpoint is configured',
        'semantic recall is off; recall uses lexical search only. Set an endpoint above to enable it')
    } else {
      const described = embedder.describe()
      if (described.state === 'disabled') {
        // A previously working client that gave up. The reason is the point.
        add('embedding', 'fail', 'the endpoint stopped working: ' + (described.reason ?? 'unknown reason'),
          'recall has fallen back to lexical search. Fix the endpoint above, then test again')
      } else if (probe) {
        const ok = await embedder.probe()
        if (ok) {
          add('embedding', 'ok', 'endpoint reachable — ' + (described.endpoint ?? '') + ', ' + (described.dim ?? '?') + ' dimensions')
        } else {
          add('embedding', 'fail', 'the endpoint did not answer: ' + (embedder.describe().reason ?? 'unknown reason'),
            'check the URL, the API key and that the model name exists')
        }
      } else {
        add('embedding', 'ok', 'configured — ' + (described.endpoint ?? '') + ' (not probed yet)',
          'press Test connection to make a request')
      }
    }

    return checks
  }

  /** JSON reply helper. */
  function sendJson(res, status, body) {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify(body))
  }

  /** Read a request body with a hard size cap. */
  function readBody(req, limit = 64 * 1024) {
    return new Promise((resolve, reject) => {
      let size = 0
      const parts = []
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > limit) { reject(new Error('request body too large')); req.destroy(); return }
        parts.push(chunk)
      })
      req.on('end', () => { resolve(Buffer.concat(parts).toString('utf8')) })
      req.on('error', reject)
    })
  }

  // The settings route needs a web server, but a headless or TUI composition
  // has none — and no browser to show the page to. Declaring webServer in the
  // top-level `inject` would make the WHOLE plugin unloadable in those hosts,
  // which is a much worse failure than a missing settings page.
  //
  // So it is a child fiber: `ctx.inject` runs the callback only while the
  // service is present, and tears the route down cleanly when it goes away.
  try {
    ctx.inject(['webServer'], (child) => {
    const webServer = child.webServer
    if (webServer?.register) {
      child.effect(() => webServer.register({
        kind: 'exact',
        path: SETTINGS_PATH,
        handler: async (req, res) => {
          try {
            // Same-origin only. A browser always sends Origin on a cross-origin
            // fetch, and a hostile page cannot forge it.
            const origin = req.headers.origin
            if (origin !== undefined) {
              let expected
              try { expected = webServer.getOrigin?.() } catch { expected = undefined }
              if (expected !== undefined && origin !== expected) {
                sendJson(res, 403, { error: 'cross-origin request refused' })
                return
              }
            }

            if (req.method === 'GET' || req.method === 'HEAD') {
              const includeProbe = new URL(req.url ?? '/', 'http://x').searchParams.get('probe') === '1'
              sendJson(res, 200, {
                fields: SETTINGS_FIELDS,
                values: readSettings(),
                semantic: embedder !== null,
                writable: ctx.get('configEditor') !== undefined && ctx.fiber?.entry !== undefined,
                diagnostics: await collectDiagnostics(includeProbe),
              })
              return
            }

            if (req.method !== 'POST') { sendJson(res, 405, { error: 'use GET or POST' }); return }

            // Probe mode: build a throwaway client from the values in the body
            // and ask it for one vector. Nothing is persisted — the point is to
            // tell the user whether an endpoint works before they commit it.
            const probe = new URL(req.url ?? '/', 'http://x').searchParams.get('probe') === '1'

            const raw = await readBody(req)
            let parsed
            try { parsed = JSON.parse(raw) } catch { sendJson(res, 400, { error: 'body must be JSON' }); return }
            if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
              sendJson(res, 400, { error: 'body must be a JSON object' }); return
            }

            // Validate everything before writing anything: a half-applied
            // settings save is worse than a rejected one.
            const patch = {}
            for (const [name, value] of Object.entries(parsed)) {
              const spec = SETTINGS_FIELDS[name]
              if (spec === undefined) { sendJson(res, 400, { error: 'unknown field "' + name + '"' }); return }
              const got = coerceSetting(name, spec, value)
              if (got.error !== undefined) { sendJson(res, 400, { error: got.error }); return }
              patch[name] = got.value
            }
            if (Object.keys(patch).length === 0) { sendJson(res, 400, { error: 'no fields to write' }); return }

            if (probe) {
              const merged = { ...cfg, ...patch }
              if (merged.embeddingApiKey === undefined || merged.embeddingApiKey === '') {
                sendJson(res, 400, { error: 'no API key configured' })
                return
              }
              if (typeof merged.embeddingBaseUrl !== 'string' || merged.embeddingBaseUrl.trim() === '') {
                sendJson(res, 400, { error: 'no endpoint configured' })
                return
              }
              const probeClient = new EmbeddingClient({
                baseUrl: merged.embeddingBaseUrl,
                apiKey: merged.embeddingApiKey,
                model: merged.embeddingModel,
                dim: merged.embeddingDim,
              }, { warn })
              const vector = await probeClient.embed('pseudo-context connection probe')
              if (vector === null) {
                sendJson(res, 502, { error: probeClient.reason ?? 'the endpoint returned no vector' })
                return
              }
              sendJson(res, 200, { ok: true, dim: vector.length })
              return
            }

            const entry = ctx.fiber?.entry
            const editor = ctx.get('configEditor')
            if (entry === undefined || editor === undefined) {
              sendJson(res, 409, {
                error: 'configuration cannot be saved in this profile',
                hint: 'edit cordis.patch.yml and restart DSH instead',
              })
              return
            }

            // Merge onto the row's complete config, so fields this page does
            // not manage survive the write.
            await editor.edit(entry, (current) => ({ ...current, ...patch }))

            // Reflect the new values in this process. The embedding client is
            // rebuilt so a saved endpoint takes effect without a restart.
            //
            // `recallLevel` needs no rebuild: the prompt section reads it
            // through a provider function and the tool description is built
            // from it on each assembly, so the next turn sees the new policy.
            // The store and chunker are unaffected by all five fields.
            Object.assign(cfg, patch)
            rebuildEmbedder()

            sendJson(res, 200, { ok: true, values: readSettings(), semantic: embedder !== null })
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            warn('settings route failed: ' + message)
            if (!res.headersSent) sendJson(res, 500, { error: message })
            else res.end()
          }
        },
      }), 'pseudo-context: settings route')
    }
    })
  } catch (error) {
    warn('settings route not registered: ' + (error instanceof Error ? error.message : String(error)))
  }

}

export default { name, inject, Config, apply }
