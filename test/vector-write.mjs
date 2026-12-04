/**
 * Vector write path: archiving must store an embedding when one is configured.
 *
 * This suite exists because of a real bug: `store.put` accepted a `vector`
 * argument and no caller ever passed one, so the embedding column was always
 * NULL. Semantic recall then had nothing to compare against and silently did
 * nothing — the plugin reported "working" while the vector path was dead.
 *
 * The rule being protected: if an embedder is available at write time, the
 * chunk's vector is stored; if not, archiving still succeeds and lexical search
 * still finds the chunk.
 *
 * Run: node test/vector-write.mjs
 */
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ArchiveStore } from '../lib/store.js'
import { EmbeddingClient } from '../lib/embed.js'
import { tempDir, trackClose, cleanup } from './temp.mjs'

let pass = 0
let fail = 0
function check(label, ok, detail) {
  if (ok) { pass++; console.log(`  ok   ${label}`) }
  else { fail++; console.log(`  FAIL ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

// Registered for removal on exit, not just after the last assertion: this file
// ends with `process.exit()`, which abandons any pending promise, so an
// `await rm(...)` placed just before it is not guaranteed to run.
const dir = tempDir('pc-vec-')
const store = await new ArchiveStore(dir).open()
// Windows cannot unlink an open SQLite file, so the handle must be released
// before the exit handler removes the directory.
trackClose(dir, () => store.close())

console.log('== 1. put 存下传入的 vector ==')
{
  const slot = await store.put({
    sessionId: 's1', turn: 1, step: 1, chunkId: 0,
    text: 'the cache eviction policy uses LRU', tokenStart: 0,
    vector: [0.1, 0.2, 0.3, 0.4],
  })
  check('返回了 slot', slot !== null)
  check('embedding 列非空', slot?.embedding !== null && slot?.embedding !== undefined,
    String(slot?.embedding?.length))

  const vecs = store.loadVectors()
  check('loadVectors 含这一条', vecs.keys.includes(slot.key), JSON.stringify(vecs.keys))
  check('维度正确', vecs.dim === 4, String(vecs.dim))

  // Round-trip the values, not just the count: a transposed or truncated
  // buffer would pass a length check and corrupt every score.
  const off = vecs.keys.indexOf(slot.key) * vecs.dim
  const got = [0, 1, 2, 3].map(i => vecs.matrix[off + i])
  const close = got.every((v, i) => Math.abs(v - [0.1, 0.2, 0.3, 0.4][i]) < 1e-6)
  check('分量值往返一致', close, JSON.stringify(got))
}

console.log('\n== 2. 不传 vector 时仍然成功，只是没有向量 ==')
{
  const slot = await store.put({
    sessionId: 's1', turn: 2, step: 1, chunkId: 0,
    text: 'a chunk archived without an embedder', tokenStart: 0,
  })
  check('归档成功', slot !== null)
  check('embedding 为空', slot?.embedding === null || slot?.embedding === undefined)
  const vecs = store.loadVectors()
  check('向量表只含第一条', vecs.keys.length === 1, String(vecs.keys.length))
  check('无向量的块仍可读回', (await store.read(slot.key))?.text?.includes('without an embedder'))
}

console.log('\n== 3. 写入时真的调用了端点 ==')
let server
let port
let embedCalls = 0

function startServer() {
  return new Promise((resolve) => {
    server = createServer((req, res) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        embedCalls++
        let parsed = {}
        try { parsed = JSON.parse(body) } catch { /* ignore */ }
        const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input]
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({
          data: inputs.map((t, i) => ({
            embedding: [0.5, 0.25, 0.125, 0.0625].map(v => v + i * 0.001),
            index: i,
          })),
        }))
      })
    })
    server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve() })
  })
}
function stopServer() {
  return new Promise((resolve) => server.close(resolve))
}

await startServer()
{
  const embedder = new EmbeddingClient({ baseUrl: `127.0.0.1:${port}` }, {})
  const ok = await embedder.probe()
  check('探测成功', ok === true, embedder.reason)
  const before = embedCalls

  // Mirror archiveTurn's behaviour: embed, then put with the vector.
  const text = 'Project Alpha: latency target 100 ms/token.'
  const vector = await embedder.embed(text)
  check('embed 返回向量', vector !== null)
  const slot = await store.put({
    sessionId: 's2', turn: 1, step: 1, chunkId: 0,
    text, tokenStart: 0, vector: vector ? Array.from(vector) : null,
  })
  check('写入后 embedding 非空', slot?.embedding !== null && slot?.embedding !== undefined)
  check('确实发出了请求', embedCalls > before, `${embedCalls} vs ${before}`)

  const vecs = store.loadVectors()
  check('向量表含新块', vecs.keys.includes(slot.key))
}
await stopServer()

console.log('\n== 4. 端点挂掉时归档仍然成功 ==')
{
  const warnings = []
  const dead = new EmbeddingClient({ baseUrl: '127.0.0.1:1' }, { warn: (m) => warnings.push(m) })
  const vec = await dead.embed('anything')
  check('embed 返回 null 而非抛错', vec === null)

  // This is the contract archiveTurn relies on: a dead endpoint degrades the
  // chunk to lexical-only instead of failing the archive.
  const slot = await store.put({
    sessionId: 's3', turn: 1, step: 1, chunkId: 0,
    text: 'archived while the embedder was down', tokenStart: 0,
    vector: vec === null ? null : Array.from(vec),
  })
  check('归档仍成功', slot !== null)
  check('无向量', slot?.embedding === null || slot?.embedding === undefined)
  check('文本可读回', (await store.read(slot.key))?.text?.includes('embedder was down'))
}

console.log('\n== 5. 去重命中时不重复写向量 ==')
{
  const stamp = Date.now()
  const first = await store.put({
    sessionId: 's4', turn: 1, step: 1, chunkId: 0,
    text: 'duplicated span content', tokenStart: 0,
    vector: [0.9, 0.8, 0.7, 0.6], timestamp: stamp,
  })
  const before = store.loadVectors().keys.length

  // A later compaction re-archives the same text: same session, same sha256,
  // different timestamp → deduped to the existing slot.
  const second = await store.put({
    sessionId: 's4', turn: 1, step: 2, chunkId: 0,
    text: 'duplicated span content', tokenStart: 0,
    vector: [0.1, 0.1, 0.1, 0.1], timestamp: stamp + 1000,
  })
  const after = store.loadVectors().keys.length
  check('去重返回已有 slot', second?.key === first?.key, `${second?.key} vs ${first?.key}`)
  check('向量表没有增长', after === before, `${after} vs ${before}`)

  const vecs = store.loadVectors()
  const off = vecs.keys.indexOf(first.key) * vecs.dim
  const kept = vecs.matrix[off]
  check('保留的是原向量，未被覆盖', Math.abs(kept - 0.9) < 1e-6, String(kept))
}

console.log('\n== 6. 混合维度不污染向量表 ==')
{
  // A chunk archived before the embedder was configured has no vector; one
  // archived after does. loadVectors must skip the null rather than emit
  // garbage rows that would score against every query.
  const vecs = store.loadVectors()
  const keys = store.allKeys?.() ?? []
  check('维度统一', typeof vecs.dim === 'number', String(vecs.dim))
  check('矩阵长度是 dim 的整数倍',
    vecs.dim === 0 || vecs.matrix.length % vecs.dim === 0,
    `${vecs.matrix.length} / ${vecs.dim}`)
  check('向量数等于键数', vecs.keys.length * vecs.dim === vecs.matrix.length,
    `${vecs.keys.length} keys, ${vecs.matrix.length} floats, dim ${vecs.dim}`)
}

// Explicit, while handles can still be released. The exit handler cannot
// do this on Windows: it runs before the OS frees the SQLite file.
cleanup()

console.log(`\n${'='.repeat(52)}`)
console.log(`通过 ${pass} / 失败 ${fail}`)
process.exit(fail === 0 ? 0 : 1)
