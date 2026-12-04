/**
 * Lexical index for recall that needs no model call.
 *
 * The semantic path needs an embedding of the query, which costs a network
 * round-trip (or a local model load). That is fine once per turn, but it is
 * wasteful for the cheap case: most recalls are triggered by the user naming
 * something explicitly — a file, a version, an error code.
 *
 * This index answers those directly. CJK text has no word boundaries, so it
 * indexes character bigrams alongside latin words; both are scored with IDF
 * so common filler contributes little.
 *
 * @module dsh-pseudo-context/lib/lexical
 */

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'of', 'to', 'in', 'on', 'at', 'for',
  'is', 'are', 'was', 'were', 'be', 'been', 'it', 'this', 'that', 'with', 'as',
  '的', '了', '是', '在', '我', '你', '他', '就', '也', '都', '和', '与',
])

/** Split into searchable terms: latin words plus CJK character bigrams. */
export function tokenize(text) {
  const terms = []
  const lower = text.toLowerCase()

  for (const m of lower.matchAll(/[a-z0-9_]{2,}/g)) {
    const w = m[0]
    if (!STOPWORDS.has(w)) terms.push(w)
  }

  // CJK: bigrams carry most of the signal without a segmenter.
  const cjk = lower.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g) ?? []
  for (const run of cjk) {
    if (run.length === 1) { terms.push(run); continue }
    for (let i = 0; i + 1 < run.length; i++) terms.push(run.slice(i, i + 2))
  }

  return terms
}

export class LexicalIndex {
  constructor() {
    /** @type {Map<string, Map<string, number>>} term -> key -> term frequency */
    this.postings = new Map()
    /** @type {Map<string, number>} key -> document length */
    this.lengths = new Map()
    this.totalLength = 0
  }

  add(key, text) {
    const terms = tokenize(text)
    this.lengths.set(key, terms.length)
    this.totalLength += terms.length
    for (const t of terms) {
      let doc = this.postings.get(t)
      if (!doc) { doc = new Map(); this.postings.set(t, doc) }
      doc.set(key, (doc.get(key) ?? 0) + 1)
    }
  }

  remove(key) {
    const len = this.lengths.get(key)
    if (len === undefined) return
    this.totalLength -= len
    this.lengths.delete(key)
    for (const [term, doc] of this.postings) {
      if (doc.delete(key) && doc.size === 0) this.postings.delete(term)
    }
  }

  /**
   * BM25-ish scoring, restricted to documents the caller owns.
   *
   * `filter` is applied while scoring, not after ranking. That matters for
   * two reasons: another session's text never influences which candidates
   * win, and the top-k budget cannot be consumed by documents the caller is
   * not allowed to see. Filtering a ranked list afterwards would leak both.
   *
   * @param {string} query
   * @param {number} k
   * @param {(key: string) => boolean} [filter] - must return true to consider a document
   * @returns {{key: string, score: number}[]}
   */
  search(query, k = 10, filter) {
    const terms = tokenize(query)
    if (terms.length === 0) return []

    const nDocs = Math.max(1, this.lengths.size)
    const avgLen = this.totalLength / nDocs || 1
    const k1 = 1.2
    const b = 0.75

    const scores = new Map()
    for (const term of new Set(terms)) {
      const doc = this.postings.get(term)
      if (!doc) continue
      const df = doc.size
      const idf = Math.log(1 + (nDocs - df + 0.5) / (df + 0.5))
      for (const [key, tf] of doc) {
        if (filter !== undefined && !filter(key)) continue
        const len = this.lengths.get(key) ?? avgLen
        const norm = tf * (k1 + 1) / (tf + k1 * (1 - b + b * (len / avgLen)))
        scores.set(key, (scores.get(key) ?? 0) + idf * norm)
      }
    }

    return [...scores.entries()]
      .sort((a, b2) => b2[1] - a[1])
      .slice(0, k)
      .map(([key, score]) => ({ key, score }))
  }

  get size() { return this.lengths.size }
}
