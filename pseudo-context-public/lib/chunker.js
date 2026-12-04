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
 */
export function blocksToText(blocks) {
  if (!Array.isArray(blocks)) return typeof blocks === 'string' ? blocks : ''
  const parts = []
  for (const b of blocks) {
    if (b == null) continue
    if (typeof b === 'string') { parts.push(b); continue }
    switch (b.type) {
      case 'text':
        parts.push(b.text ?? '')
        break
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
      case 'tool-result':
        parts.push(`[result] ${blocksToText(b.content) || formatArgs(b.output)}`)
        break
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
      // Injected system-reminders and harness bookkeeping are not the user
      // speaking; archiving them would fill recall with machinery.
      if (t && !t.startsWith('<system-reminder>') && !t.startsWith('Time sampled')) {
        userParts.push(t)
      }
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
 * Split oversized text on paragraph boundaries so one huge turn cannot
 * dominate a single slot. Small text passes through untouched.
 *
 * A paragraph with no blank lines inside it — a minified file, a base64 blob,
 * one very long log line — would otherwise pass through whole, defeating the
 * cap entirely. Those get hard-sliced at the limit instead. Slicing is safe
 * for losslessness because the pieces concatenate back to the original.
 */
export function splitChunks(text, maxChars = 2000) {
  if (text.length <= maxChars) return [text]
  const out = []
  let cur = ''
  for (const para of text.split(/\n{2,}/)) {
    if (para.length > maxChars) {
      // Flush what we have, then slice the oversized paragraph itself.
      if (cur) { out.push(cur); cur = '' }
      for (let i = 0; i < para.length; i += maxChars) {
        out.push(para.slice(i, i + maxChars))
      }
      continue
    }
    if (cur && cur.length + para.length + 2 > maxChars) {
      out.push(cur)
      cur = para
    } else {
      cur = cur ? `${cur}\n\n${para}` : para
    }
  }
  if (cur) out.push(cur)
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
