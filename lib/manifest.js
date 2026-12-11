/**
 * Manifest construction: what replaces the condensed span.
 *
 * Deliberately small. It names what is retrievable rather than restating it. A
 * model reading this knows the history exists and how to get it, which is
 * strictly more than a lossy summary gives it and costs a fraction of the
 * tokens.
 *
 * Kept free of imports so both the engine subclass and the legacy hook path can
 * use it without pulling in a backend.
 *
 * @module dsh-pseudo-context/lib/manifest
 */

/**
 * Build the manifest that replaces the condensed span.
 *
 * ## Why the session id is in here
 *
 * A condensed session does not know its own identity. Everything above the
 * manifest is gone, and the manifest is the only text that survives the
 * compaction boundary — so if it does not say which conversation this is, the
 * model has no way to confirm that what `recall_context` returns belongs to the
 * same conversation. One observed consequence: a model retrieved a correct
 * chunk and then reported it might be "another session's archive", because it
 * had no way to check. Naming the session turns an unanswerable question into a
 * readable fact.
 *
 * ## Why the retrieval hint is in here
 *
 * A condensed session also does not know what it does not know. It cannot tell
 * whether a gap is "we never discussed this" or "it scrolled out of the window".
 * The one moment it can be told is the moment it reads this manifest, so the
 * hint has to live here rather than in documentation it will never open.
 *
 * The wording about rephrasing is not filler. Retrieval is lexical by default,
 * so a query phrased with the wrong vocabulary genuinely scores lower — and a
 * model that does not know that will conclude the information is absent after
 * one weak query.
 *
 * @param {object} p
 * @param {number} p.turnFrom
 * @param {number} p.turnTo
 * @param {number} p.chunks
 * @param {number} p.chars
 * @param {{label: string, turns: number[]}[]} p.topics
 * @param {string} [p.sessionId] - this conversation's id, for self-identification
 * @param {boolean} [p.semantic] - whether vector recall is active
 * @returns {string}
 */
export function buildManifest({ turnFrom, turnTo, chunks, chars, topics, sessionId, semantic }) {
  const head = sessionId
    ? `[pseudo-context] Turns ${turnFrom}–${turnTo} of session ${sessionId} were condensed. `
    : `[pseudo-context] Turns ${turnFrom}–${turnTo} were condensed. `
  const lines = [
    head + `${chunks} chunk(s), ${chars} characters, archived verbatim and retrievable.`,
    '',
    'Nothing was lost — the original text is on disk, not paraphrased. This summary is lossy; the',
    'archive is not.',
    '',
    'Do not answer anything about this range from memory. Not because you are unreliable in general,',
    'but because a compacted model cannot distinguish a real memory from a reconstruction — they',
    'feel identical from the inside, and the reconstruction is usually more confident. Call',
    '`recall_context` and read the actual text. This applies to specifics most of all: numbers,',
    'paths, versions, error strings, and names are what reconstruction invents most smoothly.',
    '',
    // The hint is deliberately concrete. "Try harder" changes nothing; naming the
    // actual failure mode — a low score means the wording, not the archive — is
    // what changes the next call.
    'How to search it:',
    `  - This archive holds turns ${turnFrom}–${turnTo} of THIS conversation. Nothing else.`,
    '  - Concrete words beat abstract ones. "the Q3 quantization decision" finds more than',
    '    "what did we decide". Include identifiers, file names, numbers, error strings.',
    '  - A low score means the wording missed, not that the text is gone. Rephrase with the',
    '    vocabulary the conversation actually used, then try again — at least twice before',
    '    concluding the archive does not contain it.',
    semantic === true
      ? '  - Both lexical and semantic matching are active; either can surface a hit.'
      : '  - Matching is lexical (keyword-based). Exact terms and identifiers work best.',
  ]
  if (topics.length > 0) {
    lines.push('', 'Topic index:')
    for (const t of topics) {
      const where = t.turns.length > 0 ? ` (turn ${t.turns.join(', ')})` : ''
      lines.push(`  - ${t.label}${where}`)
    }
  }
  return lines.join('\n')
}

/**
 * Cheap topic labels from archived chunk text.
 *
 * Not a summarizer and not a model call: it picks the most distinctive
 * repeated terms so the manifest can hint at what is retrievable. Precision
 * is not required here — the manifest's job is to prompt a recall, and the
 * recall itself does the real matching.
 *
 * @param {string[]} texts
 * @param {number} [limit]
 * @returns {string[]}
 */
export function topicLabels(texts, limit = 8) {
  const stop = new Set([
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'was', 'are', 'but', 'not',
    'you', 'can', 'will', 'one', 'all', 'any', 'out', 'get', 'has', 'had', 'its', 'our',
    '的', '了', '是', '在', '和', '就', '不', '也', '都', '这', '那', '要', '会', '可以',
  ])
  const freq = new Map()
  for (const text of texts) {
    const seen = new Set()
    for (const m of String(text).matchAll(/[A-Za-z][A-Za-z0-9_.-]{2,}|[\u4e00-\u9fa5]{2,4}/g)) {
      const term = m[0]
      const key = term.toLowerCase()
      if (stop.has(key) || seen.has(key)) continue
      seen.add(key)
      freq.set(term, (freq.get(term) ?? 0) + 1)
    }
  }
  return [...freq.entries()]
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([term]) => term)
}
