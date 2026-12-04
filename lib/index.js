/**
 * Exact cosine search over the archived slot vectors.
 *
 * At the scale this plugin operates (thousands of slots) an exact scan beats
 * an approximate index: 5000×1024 floats is 20 MB, one matmul is sub-millisecond,
 * and there is no recall loss or dependency to maintain. HNSW only earns its
 * complexity past ~10^5 vectors.
 *
 * Vectors are stored L2-normalized, so cosine similarity is a dot product.
 *
 * @module dsh-pseudo-context/lib/index
 */

/**
 * Top-k by dot product over a flat row-major matrix.
 *
 * `filter` runs before a row is scored into the result set, so documents the
 * caller may not see neither consume the k budget nor perturb the ordering.
 * Filtering afterwards would leak the existence of better matches in other
 * conversations.
 *
 * @param {{keys: string[], matrix: Float32Array, dim: number}} index
 * @param {Float32Array} query - normalized query vector
 * @param {number} k
 * @param {(key: string, i: number) => boolean} [filter] - must return true to include a row
 * @returns {{key: string, score: number}[]} descending by score
 */
export function cosineTopK(index, query, k, filter) {
  const { keys, matrix, dim } = index
  if (!dim || keys.length === 0 || query.length !== dim) return []

  const n = keys.length
  const candidates = []
  for (let i = 0; i < n; i++) {
    if (filter !== undefined && !filter(keys[i], i)) continue
    let s = 0
    const off = i * dim
    for (let d = 0; d < dim; d++) s += matrix[off + d] * query[d]
    candidates.push({ key: keys[i], score: s })
  }

  candidates.sort((a, b) => b.score - a.score)
  return candidates.slice(0, Math.min(k, candidates.length))
}

/** Normalize in place; returns the same array. */
export function normalize(vec) {
  let n = 0
  for (let i = 0; i < vec.length; i++) n += vec[i] * vec[i]
  n = Math.sqrt(n)
  if (n > 1e-12) {
    for (let i = 0; i < vec.length; i++) vec[i] /= n
  }
  return vec
}
