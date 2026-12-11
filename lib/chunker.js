/**
 * Turn session events into archive chunks.
 *
 * The unit of memory here is a *turn*: one user message plus everything the
 * assistant did in response. Archiving per turn (rather than per token or per
 * event) matches how recall actually works — a question later in the session
 * refers back to a coherent exchange, not to a lone tool result.
 *
 * Losslessness is the hard constraint: the archived text is the literal
 * message content, never a summary. A summary would defeat the entire point
 * of the mechanism, which is to be able to put the *original* back into the
 * window.
 *
 * @module dsh-pseudo-context/lib/chunker
 */

/**
 * Flatten an array of content blocks into plain text, preserving all of it.
 *
 * Block types are the ones DSH actually records: `text`, `reasoning`,
 * `tool-call`, `image`. Anything unrecognised is JSON-stringified rather than
 * dropped, so a future block type degrades to ugly-but-complete instead of
 * silently vanishing from the archive.
 *
 * Machinery blocks are dropped here, individually. Filtering the joined string
 * would have been simpler and wrong: a user turn can carry a `<system-reminder>`
 * block followed by the actual question, and testing only the concatenation's
 * prefix throws the question away with the reminder.
 */
export function blocksToText(blocks) {
  if (!Array.isArray(blocks)) {
    if (typeof blocks !== 'string') return ''
    return isMachinery(blocks) ? '' : blocks
  }
  // An instruction message is rejected whole, before per-block filtering can
  // keep its later paragraphs.
  if (isInstructionMessage(blocks)) return ''
  const parts = []
  for (const b of blocks) {
    if (b == null) continue
    if (typeof b === 'string') {
      if (!isMachinery(b)) parts.push(b)
      continue
    }
    switch (b.type) {
      case 'text': {
        const t = b.text ?? ''
        if (!isMachinery(t)) parts.push(t)
        break
      }
      case 'reasoning':
      case 'thinking':
        // Reasoning is not part of the durable answer; keep it out so recall
        // returns what was said, not how it was derived.
        break
      case 'tool-call':
        parts.push(`[tool ${b.name ?? '?'}] ${formatArgs(b.arguments)}`)
        break
      case 'tool_use':
        parts.push(`[tool ${b.name ?? '?'}] ${formatArgs(b.arguments ?? b.input)}`)
        break
      case 'tool_result':
      case 'tool-result': {
        // Tool output is machinery too. A `glob` that spills 442 paths into the
        // transcript is the single largest thing that used to reach the archive;
        // it is reproducible by running the command again, so it is not memory.
        const body = blocksToText(b.content) || formatArgs(b.output)
        if (!isMachinery(body)) parts.push(`[result] ${body}`)
        break
      }
      case 'image':
        parts.push('[image]')
        break
      default:
        parts.push(formatArgs(b))
    }
  }
  return parts.filter(Boolean).join('\n').trim()
}

/**
 * First-block patterns that identify an instruction message.
 *
 * The agent's instructions do not arrive as one text block. Measured on a real
 * session, the system prompt came through as four sibling blocks — "You are an
 * AI agent…", "Track every background job id…", "Start independent
 * delegations…", "The runtime context names…" — of which only the first matches
 * a prefix rule. Filtering block by block kept three of the four, which is how
 * 46,095 of 56,972 machinery characters survived the first attempt.
 *
 * When the opening block is one of these *and* nothing else in the message is
 * real text, every sibling is instructions and the message goes. The "nothing
 * else" half matters: a turn that opens with the system prompt and then carries
 * an actual question must keep the question, and an earlier version of this
 * function dropped it.
 */
const INSTRUCTION_OPENER = [
  /^You are an AI agent powered by /,
  /^You are a coding agent\b/,
]

/**
 * Continuation paragraphs of the agent's own instructions.
 *
 * The prompt is not one block. On a real session it arrived as four siblings —
 * the opener above, then these — and only the opener is distinctive. Without
 * this list `isInstructionMessage` sees three unexplained text blocks and keeps
 * them, which is how 46,095 machinery characters survived the first fix.
 *
 * These are matched only *inside* an instruction message, never standalone, so a
 * user who happens to write "Track every background job id" is unaffected.
 */
const INSTRUCTION_CONTINUATION = [
  /^Track every background job id /,
  /^Start independent delegations with /,
  /^The runtime context names the /,
  /^Tokens prefixed with @ are paths /,
  /^Use the read tool /,
  /^Prefer showing the primary results /,
]

/**
 * True when a block array is nothing but the agent's own instructions.
 *
 * @param {unknown[]} blocks
 * @returns {boolean}
 */
function isInstructionMessage(blocks) {
  let opened = false
  let realText = 0
  for (const b of blocks) {
    if (b == null) continue
    const text = typeof b === 'string' ? b : (b.type === 'text' ? (b.text ?? '') : null)
    if (text == null) continue
    const t = text.trimStart()
    if (!t) continue
    if (!opened) {
      opened = INSTRUCTION_OPENER.some((re) => re.test(t))
      if (!opened) return false
      continue
    }
    // Every later text block must also be part of the instructions for this to
    // be an instruction message. A question in any of them keeps the message.
    const isContinuation = INSTRUCTION_CONTINUATION.some((re) => re.test(t)) || isMachinery(t)
    if (!isContinuation) realText++
  }
  return opened && realText === 0
}

/**
 * Text that is harness machinery, not conversation.
 *
 * Measured on a real session: 56,972 of its 77,391 archived characters (73.6%)
 * were one of these. The cost is not just storage — recall would surface a
 * 2,000-character slice of a directory listing where the user expected a
 * decision, and the token budget went to tool definitions that are already in
 * the window.
 *
 * These are matched at the *block* level, before chunking. The previous filter
 * only rejected a whole user message whose text began with a marker, which meant
 * a system-reminder that arrived as one block among several survived, and a
 * large spill file survived because only its first chunk still started with the
 * marker — `splitChunks` had already cut the head off the rest.
 */
const MACHINERY_PATTERNS = [
  // The agent's own instructions, injected as a user message at turn 0.
  /^You are an AI agent powered by /,
  /^You are a coding agent powered by /,
  /^You are a coding agent\b/,
  // Harness bookkeeping injected into the user turn.
  /^<system-reminder>/,
  /^<system-reminder\b/,
  /^Time sampled /,
  // A compaction checkpoint's own summary, replayed as context.
  /^This is an automatically generated checkpoint /,
  /^<path>/,
]

/**
 * True when a block is machinery that recall should never return.
 *
 * Deliberately conservative: only anchored, well-known prefixes. A user who
 * genuinely writes "You are an AI agent powered by..." loses that turn, which is
 * the accepted cost of keeping 73% of an archive free of instructions the model
 * already has.
 *
 * @param {string} text
 * @returns {boolean}
 */
export function isMachinery(text) {
  const t = String(text ?? '').trimStart()
  if (!t) return true
  if (MACHINERY_PATTERNS.some((re) => re.test(t))) return true
  return looksLikeListing(t)
}

/**
 * True for text that is overwhelmingly file paths.
 *
 * A spilled `glob` continuation has no distinguishing prefix — it starts in the
 * middle of a path. What it does have is a shape: nearly every line is a path and
 * almost none is prose.
 *
 * This is the most dangerous rule in the file, because source code is full of
 * backslashes (escapes, JSON strings, regexes). An earlier version counted any
 * `a\b` pair as a path and dropped 17 chunks of real source from the archive —
 * `"/)) {\n if (cur && cur.length…"` reads as path-like to a loose regex.
 *
 * The rules below are what keep it safe:
 *
 * - a real path segment ends in a file extension, not an identifier;
 * - code lines contain `{ } ( ) = ; < >` and paths do not;
 * - an overwhelming majority of lines must qualify, not just many of them.
 *
 * @param {string} text
 * @returns {boolean}
 */
function looksLikeListing(text) {
  const lines = text.split('\n').filter((l) => l.trim())
  if (lines.length < 4) return false

  let pathy = 0
  for (const line of lines) {
    const l = line.trim()
    // Code, JSON, or prose: anything with these is not a listing line.
    if (/[{}();=<>]/.test(l)) continue
    // A path line: one or more `\`-separated segments, ending in an extension,
    // optionally prefixed by `N: ` (a numbered glob result).
    if (/^(?:\d+:\s*)?[\w.@\-]+(?:\\[\w.@\- ]+)+\\?[\w.@\-]*\.[A-Za-z0-9]{1,8}$/.test(l)) pathy++
    else if (/^(?:\d+:\s*)?[A-Za-z]:\\/.test(l)) pathy++
  }
  return pathy / lines.length >= 0.8
}

/**
 * Render tool arguments readably.
 *
 * `arguments` arrives as a JSON *string* on the wire, so naively
 * JSON.stringify-ing the block would double-encode it and fill the archive
 * with escaped backslashes. Parse it back to an object first.
 */
function formatArgs(v) {
  if (v == null) return ''
  if (typeof v === 'string') {
    try { return JSON.stringify(JSON.parse(v)) } catch { return v }
  }
  try { return JSON.stringify(v) } catch { return String(v) }
}

/**
 * Collect one turn's model-visible text from the session's event log.
 *
 * Reads only committed events, so the archive is reconstructable from the log
 * alone — the store is a derived index, never the source of truth.
 *
 * `snapshotEvents()` is deprecated for new production callers, but the
 * replacement (projections) is per-agent and would couple this plugin to the
 * agent loop. Reading the committed snapshot is the narrowest correct option
 * here; it is the same data the projection folds over.
 *
 * @param {object} session - a DSH Session
 * @param {number} turn - the turn number to collect
 * @returns {Promise<{userText: string, assistantText: string, text: string}|null>}
 */
export async function collectTurn(session, turn) {
  const userParts = []
  const assistantParts = []

  let events = []
  try {
    if (typeof session.snapshotEvents === 'function') {
      events = session.snapshotEvents() ?? []
    } else if (typeof session.events === 'object' && session.events != null) {
      events = session.events
    }
  } catch {
    return null
  }

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue
    const data = ev.data ?? {}
    if (data.turn !== turn) continue

    if (ev.type === 'user/message') {
      const t = blocksToText(data.content ?? data.message?.content)
      if (t) userParts.push(t)
    } else if (ev.type === 'assistant/message') {
      const t = blocksToText(data.message?.content ?? data.content)
      if (t) assistantParts.push(t)
    }
  }

  if (userParts.length === 0 && assistantParts.length === 0) return null

  const userText = userParts.join('\n')
  const assistantText = assistantParts.join('\n')
  const text = [
    userText ? `用户：${userText}` : '',
    assistantText ? `助手：${assistantText}` : '',
  ].filter(Boolean).join('\n')

  return { userText, assistantText, text }
}

/**
 * Split oversized text on the best boundary available, so one huge turn cannot
 * dominate a single slot. Small text passes through untouched.
 *
 * ## Why paragraph-only splitting was not enough
 *
 * The previous version split on blank lines (`\n{2,}`) and hard-sliced anything
 * longer than the cap. Measured on a real archive, **50.1% of all chunks were
 * exactly 2,000 characters** and 307 ended mid-sentence. The cause: a turn whose
 * blocks are joined by single newlines — which is what `blocksToText` produces,
 * one line per tool call — contains no blank lines at all, so every such turn
 * fell straight through to the hard slice.
 *
 * The cost is not cosmetic. A `[tool read]` line cut in half becomes two chunks:
 * the first half is a command, the second is the file content, and both are
 * indexed as independent memories. Recall for "how does the filter work" then
 * returns a slice of source code that merely shares vocabulary with the
 * question.
 *
 * ## Losslessness is byte-exact, not approximate
 *
 * Splitting on a regex like `/\n{2,}/` silently eats the separator, and the
 * pieces no longer concatenate back to the original — measured at 2 bytes lost
 * on a 4,989-character turn. An earlier version of this function did exactly
 * that and called it "safe because the pieces concatenate", which was not true.
 *
 * So this walks the text and only ever *slices* it: every character lands in
 * exactly one output piece, in order. `parts.join('') === text` is an invariant,
 * asserted by the tests for every boundary case.
 *
 * ## Boundaries, best first
 *
 * 1. blank line — a paragraph break is a real semantic boundary;
 * 2. single newline — a block boundary; this keeps tool-call lines whole;
 * 3. hard slice — only when a single line exceeds the cap (minified, base64).
 *
 * @param {string} text
 * @param {number} [maxChars]
 * @returns {string[]}
 */
export function splitChunks(text, maxChars = 2000) {
  if (text.length <= maxChars) return [text]

  const out = []
  let start = 0

  while (start < text.length) {
    if (text.length - start <= maxChars) {
      out.push(text.slice(start))
      break
    }

    const limit = start + maxChars
    let cut = -1

    // Best: the last paragraph break that fits.
    const blank = text.lastIndexOf('\n\n', limit)
    if (blank > start) {
      // Keep the separator with the following piece so nothing is lost.
      cut = blank
    } else {
      // Next: the last line break that fits.
      const nl = text.lastIndexOf('\n', limit)
      if (nl > start) cut = nl
    }

    if (cut <= start) {
      // No usable boundary: one line is longer than the cap.
      out.push(text.slice(start, limit))
      start = limit
      continue
    }

    out.push(text.slice(start, cut))
    start = cut
  }

  return out.length ? out : [text]
}

/**
 * Read the turn range covered by a session's live history.
 *
 * `turn` is an EVENT field, never a message field. `deriveEventMessage` returns
 * `event.data` for a user message and `event.data.message` for an assistant one,
 * and neither carries the turn number — so any code that tries to read turns off
 * replayed messages will always see 0, no matter how many replies the
 * conversation had.
 *
 * Shared by the three call sites that need a turn range (the subclass engine,
 * the in-place hook, and the archiver), so they cannot drift apart.
 *
 * The scan is bounded: a long conversation must not turn a summary into O(n)
 * work. Returns null when the session exposes no readable log, so callers keep
 * whatever they had instead of inventing a number.
 *
 * @param {object} session - agent.session
 * @returns {{from: number, to: number} | null}
 */
export function sessionTurnRange(session) {
  try {
    const last = session?.seq
    if (typeof last !== 'number' || !Number.isFinite(last) || last < 0) return null
    if (typeof session.eventAt !== 'function') return null

    let min = Infinity
    let max = -Infinity
    const floor = Math.max(0, last - 400)
    for (let seq = last; seq >= floor; seq--) {
      let event
      try {
        event = session.eventAt(seq)
      } catch {
        continue
      }
      const turn = event?.data?.turn
      if (typeof turn === 'number' && Number.isFinite(turn) && turn > 0) {
        if (turn < min) min = turn
        if (turn > max) max = turn
      }
    }
    if (max < 0) return null
    return { from: min === Infinity ? max : min, to: max }
  } catch {
    return null
  }
}
