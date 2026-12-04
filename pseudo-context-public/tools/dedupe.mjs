/**
 * Is the archive incremental or does it re-store the same text each compaction?
 *
 * A compaction shadows a *prefix* of the conversation. If the engine re-archived
 * that prefix on every compaction, the same text would appear under many chunk
 * ids and the archive would grow quadratically with the number of compactions.
 *
 * Run: node tools/dedupe.mjs [session-id-fragment]
 */
import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { join } from 'node:path'

const like = process.argv[2]
const db = new DatabaseSync(join(homedir(), '.dsh', 'pseudo-context', 'slots.db'), { readOnly: true })

const where = like ? 'WHERE session_id LIKE ?' : ''
const args = like ? [`${like}%`] : []

console.log('=== totals ===')
const total = db.prepare(`SELECT COUNT(*) AS rows, COUNT(DISTINCT sha256) AS distinct_sha, SUM(byte_length) AS bytes FROM slots ${where}`).get(...args)
console.log(`  rows            : ${total.rows}`)
console.log(`  distinct sha256 : ${total.distinct_sha}`)
console.log(`  stored bytes    : ${total.bytes}`)
console.log(`  duplicate rows  : ${total.rows - total.distinct_sha}`)

console.log('\n=== duplicate content (same sha256, >1 row) ===')
const dupes = db.prepare(`
  SELECT sha256, COUNT(*) AS n, SUM(byte_length) AS wasted, MIN(timestamp) AS first, MAX(timestamp) AS last
  FROM slots ${where}
  GROUP BY sha256 HAVING n > 1 ORDER BY wasted DESC LIMIT 10
`).all(...args)
if (dupes.length === 0) {
  console.log('  none — every stored chunk is unique')
} else {
  for (const d of dupes) {
    console.log(`  ${d.sha256.slice(0, 12)}  ×${d.n}  ${d.wasted} b  ${new Date(Number(d.first)).toISOString()} .. ${new Date(Number(d.last)).toISOString()}`)
  }
}

console.log('\n=== per session ===')
const rows = db.prepare(`
  SELECT session_id, COUNT(*) AS rows, COUNT(DISTINCT sha256) AS distinct_sha, SUM(byte_length) AS bytes
  FROM slots ${where} GROUP BY session_id ORDER BY rows DESC LIMIT 10
`).all(...args)
for (const r of rows) {
  const dup = r.rows - r.distinct_sha
  console.log(`  ${r.session_id.slice(0, 26).padEnd(28)} rows=${String(r.rows).padStart(4)}  distinct=${String(r.distinct_sha).padStart(4)}  dup=${String(dup).padStart(3)}  ${r.bytes} b`)
}

console.log('\n=== turn distribution (a re-archive shows as many rows per turn) ===')
const turns = db.prepare(`
  SELECT turn, COUNT(*) AS n FROM slots ${where} GROUP BY turn ORDER BY turn DESC LIMIT 12
`).all(...args)
for (const t of turns) console.log(`  turn ${String(t.turn).padStart(3)}: ${t.n} chunk(s)`)

db.close()
