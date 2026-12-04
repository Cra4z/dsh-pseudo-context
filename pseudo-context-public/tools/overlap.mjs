/**
 * How much does each compaction overlap the previous one?
 *
 * Grouping by the timestamp a compaction wrote (all chunks of one compaction
 * share a stamp) shows the actual overlap: if compaction N re-archived the same
 * text as compaction N-1, the same sha256 appears under both stamps.
 *
 * Run: node tools/overlap.mjs [session-id-fragment]
 */
import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { join } from 'node:path'

const like = process.argv[2]
const db = new DatabaseSync(join(homedir(), '.dsh', 'pseudo-context', 'slots.db'), { readOnly: true })

const where = like ? 'WHERE session_id LIKE ?' : ''
const args = like ? [`${like}%`] : []

// One "batch" = one archive call = one shared timestamp.
const batches = db.prepare(`
  SELECT session_id, timestamp, COUNT(*) AS chunks, SUM(byte_length) AS bytes,
         COUNT(DISTINCT sha256) AS distinct_sha
  FROM slots ${where}
  GROUP BY session_id, timestamp ORDER BY timestamp
`).all(...args)

console.log('=== archive batches (one per archiver call) ===')
for (const b of batches) {
  const when = new Date(Number(b.timestamp)).toISOString()
  console.log(`  ${when}  ${b.session_id.slice(0, 24).padEnd(26)} chunks=${String(b.chunks).padStart(3)}  distinct=${String(b.distinct_sha).padStart(3)}  ${b.bytes} b`)
}

console.log('\n=== overlap between consecutive batches of the same session ===')
const bySession = new Map()
for (const b of batches) {
  if (!bySession.has(b.session_id)) bySession.set(b.session_id, [])
  bySession.get(b.session_id).push(b)
}

let totalReStored = 0
let totalChunks = 0
for (const [sessionId, list] of bySession) {
  if (list.length < 2) continue
  console.log(`\n  ${sessionId.slice(0, 26)}`)
  let previous = new Set()
  for (const b of list) {
    const hashes = new Set(
      db.prepare('SELECT sha256 FROM slots WHERE session_id = ? AND timestamp = ?').all(sessionId, b.timestamp).map(r => r.sha256),
    )
    const overlap = [...hashes].filter(h => previous.has(h)).length
    const when = new Date(Number(b.timestamp)).toISOString().slice(11, 19)
    totalChunks += hashes.size
    totalReStored += overlap
    console.log(`    ${when}  chunks=${String(hashes.size).padStart(3)}  re-stored=${String(overlap).padStart(3)}  new=${String(hashes.size - overlap).padStart(3)}`)
    previous = hashes
  }
}

console.log(`\n=== summary ===`)
console.log(`  chunks across all batches : ${totalChunks}`)
console.log(`  re-stored (overlap)       : ${totalReStored}`)
console.log(`  overhead                  : ${totalChunks === 0 ? '0' : ((totalReStored / totalChunks) * 100).toFixed(1)}%`)

db.close()
