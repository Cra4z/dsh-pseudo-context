/**
 * Embedding source isolation.
 *
 * The hazard this guards: two embedding models can return vectors of identical
 * width living in different semantic spaces. Cosine similarity between them is
 * well-defined arithmetic that means nothing — the score is finite, sorts
 * plausibly, and is garbage. A dimension check cannot detect it.
 *
 * So vectors carry their source, and a query is only compared against vectors
 * from the embedder that produced it.
 *
 * Run: node test/embed-source.mjs
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ArchiveStore } from '../lib/store.js'
import { EmbeddingClient } from '../lib/embed.js'
import { cosineTopK, normalize } from '../lib/index.js'
import { tempDir, trackClose, cleanup } from './temp.mjs'

let pass = 0
let fail = 0
function check(label, ok, detail) {
  if (ok) { pass++; console.log(`  ok   ${label}`) }
  else { fail++; console.log(`  FAIL ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

const dir = tempDir('pc-src-')
const store = await new ArchiveStore(dir).open()
trackClose(dir, () => store.close())

console.log('== 1. source label identifies the space ==')
{
  const a = new EmbeddingClient({ baseUrl: '127.0.0.1:8080', model: 'bge-m3' }, {})
  const b = new EmbeddingClient({ baseUrl: '127.0.0.1:8080', model: 'bge-m3' }, {})
  const c = new EmbeddingClient({ baseUrl: '127.0.0.1:8080', model: 'all-minilm' }, {})
  const d = new EmbeddingClient({ baseUrl: '127.0.0.1:9090', model: 'bge-m3' }, {})

  check('same host+model → same label', a.sourceLabel === b.sourceLabel, `${a.sourceLabel} vs ${b.sourceLabel}`)
  check('different model → different label', a.sourceLabel !== c.sourceLabel, `${a.sourceLabel} vs ${c.sourceLabel}`)
  check('different host → different label', a.sourceLabel !== d.sourceLabel, `${a.sourceLabel} vs ${d.sourceLabel}`)
  check('label names the model', a.sourceLabel.includes('bge-m3'), a.sourceLabel)
  check('label names the host', a.sourceLabel.includes('127.0.0.1:8080'), a.sourceLabel)

  const none = new EmbeddingClient({}, {})
  check('unconfigured client has no label', none.sourceLabel === null, String(none.sourceLabel))
}

console.log('\n== 2. two sources, same width, stored separately ==')
{
  // Deliberately identical width and deliberately different directions: this is
  // exactly the case a dimension check would wave through.
  await store.put({
    sessionId: 's1', turn: 1, step: 1, chunkId: 0,
    text: 'chunk embedded by model A', tokenStart: 0,
    vector: [1, 0, 0, 0], embedSource: 'http:a/model-a',
  })
  await store.put({
    sessionId: 's1', turn: 2, step: 1, chunkId: 0,
    text: 'chunk embedded by model B', tokenStart: 0,
    vector: [0, 1, 0, 0], embedSource: 'http:b/model-b',
  })

  const all = store.loadVectors()
  check('both stored', all.keys.length === 2, String(all.keys.length))
  check('same width', all.dim === 4, String(all.dim))
  check('both sources reported', all.sources.length === 2, JSON.stringify(all.sources))

  const onlyA = store.loadVectors('http:a/model-a')
  check('filter to A yields one', onlyA.keys.length === 1, String(onlyA.keys.length))
  check('filter to A has correct dim', onlyA.dim === 4)

  const onlyB = store.loadVectors('http:b/model-b')
  check('filter to B yields one', onlyB.keys.length === 1, String(onlyB.keys.length))

  const onlyC = store.loadVectors('http:c/model-c')
  check('unknown source yields nothing', onlyC.keys.length === 0, String(onlyC.keys.length))
}

console.log('\n== 3. the mixing hazard is real, and filtering prevents it ==')
{
  // A query in model A's space: [1,0,0,0].
  const q = normalize(Float32Array.from([1, 0, 0, 0]))

  // Against everything, the model-B chunk scores 0 — which looks like "no
  // match" rather than "incomparable". Worse, a model-B chunk that happened to
  // point the same way would score 1.0 and be returned as a perfect hit.
  const mixed = store.loadVectors()
  const mixedHits = cosineTopK(mixed, q, 10, () => true)
  const bInMixed = mixedHits.find(h => h.score === 0)
  check('mixed search sees the foreign chunk', mixedHits.length === 2, String(mixedHits.length))
  check('foreign chunk scores 0 (looks like a miss)', bInMixed !== undefined)

  // Filtered to A, the foreign chunk is not even a candidate.
  const filtered = store.loadVectors('http:a/model-a')
  const cleanHits = cosineTopK(filtered, q, 10, () => true)
  check('filtered search sees only its own space', cleanHits.length === 1, String(cleanHits.length))
  check('filtered top hit is the A chunk', Math.abs(cleanHits[0].score - 1) < 1e-6, String(cleanHits[0].score))
}

console.log('\n== 4. a coincidental direction match would be a false positive ==')
{
  // Model B happens to produce [1,0,0,0] for some text. Mixed, it is
  // indistinguishable from a perfect A-space hit. This is the failure that
  // filtering makes impossible rather than merely unlikely.
  await store.put({
    sessionId: 's2', turn: 1, step: 1, chunkId: 0,
    text: 'model B chunk that points the same way', tokenStart: 0,
    vector: [1, 0, 0, 0], embedSource: 'http:b/model-b',
  })
  const q = normalize(Float32Array.from([1, 0, 0, 0]))

  const mixed = store.loadVectors()
  const mixedPerfect = cosineTopK(mixed, q, 10, () => true).filter(h => Math.abs(h.score - 1) < 1e-6)
  check('mixed: two chunks look like perfect hits', mixedPerfect.length === 2, String(mixedPerfect.length))

  const filtered = store.loadVectors('http:a/model-a')
  const filteredPerfect = cosineTopK(filtered, q, 10, () => true).filter(h => Math.abs(h.score - 1) < 1e-6)
  check('filtered: only the real one', filteredPerfect.length === 1, String(filteredPerfect.length))
}

console.log('\n== 5. rows without a source are still readable ==')
{
  // Pre-migration archives have vectors but no label. They must not become
  // invisible: loadVectors(null) returns them, which is what recall uses when
  // the archive has no labels at all.
  const dir2 = tempDir('pc-src2-')
  const s2 = await new ArchiveStore(dir2).open()
  trackClose(dir2, () => s2.close())
  await s2.put({
    sessionId: 's3', turn: 1, step: 1, chunkId: 0,
    text: 'legacy chunk without a source label', tokenStart: 0,
    vector: [0.5, 0.5, 0.5, 0.5],
  })
  const all = s2.loadVectors()
  check('unlabelled vector is returned by null filter', all.keys.length === 1, String(all.keys.length))
  check('sources list is empty', all.sources.length === 0, JSON.stringify(all.sources))

  const byHost = s2.loadVectors('host')
  check('null-labelled row is not claimed by a named source', byHost.keys.length === 0, String(byHost.keys.length))
  await rm(dir2, { recursive: true, force: true }).catch(() => {})
}

console.log('\n== 6. mixed widths cannot corrupt the matrix ==')
{
  const dir3 = tempDir('pc-src3-')
  const s3 = await new ArchiveStore(dir3).open()
  trackClose(dir3, () => s3.close())
  await s3.put({
    sessionId: 's4', turn: 1, step: 1, chunkId: 0,
    text: 'four-dim chunk', tokenStart: 0,
    vector: [1, 0, 0, 0], embedSource: 'http:a/m',
  })
  // A different width under the same label: a misconfigured server, or a model
  // swapped behind a stable endpoint.
  await s3.put({
    sessionId: 's4', turn: 2, step: 1, chunkId: 0,
    text: 'eight-dim chunk', tokenStart: 0,
    vector: [1, 0, 0, 0, 0, 0, 0, 0], embedSource: 'http:a/m',
  })
  const vecs = s3.loadVectors('http:a/m')
  check('matrix stays consistent', vecs.matrix.length === vecs.keys.length * vecs.dim,
    `${vecs.keys.length} keys × ${vecs.dim} dim = ${vecs.keys.length * vecs.dim}, got ${vecs.matrix.length}`)
  check('the odd-width row is dropped, not misread', vecs.keys.length === 1, String(vecs.keys.length))
  await rm(dir3, { recursive: true, force: true }).catch(() => {})
}

console.log('\n== 7. cache is keyed by source ==')
{
  const a = store.loadVectors('http:a/model-a')
  const b = store.loadVectors('http:b/model-b')
  check('A and B differ', a.keys.length !== b.keys.length || a.keys[0] !== b.keys[0],
    `${JSON.stringify(a.keys)} vs ${JSON.stringify(b.keys)}`)
  const aAgain = store.loadVectors('http:a/model-a')
  check('A is stable across calls', JSON.stringify(aAgain.keys) === JSON.stringify(a.keys))
  check('cache did not hand back B for A', aAgain.keys.length === 1, String(aAgain.keys.length))
}

await rm(dir, { recursive: true, force: true }).catch(() => {})
cleanup()

console.log(`\n${'='.repeat(52)}`)
console.log(`通过 ${pass} / 失败 ${fail}`)
process.exit(fail === 0 ? 0 : 1)
