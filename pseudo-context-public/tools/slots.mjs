/** Inspect archive slots: what was written, when, and of which kind. */
import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { join } from 'node:path'

const db = new DatabaseSync(join(homedir(), '.dsh', 'pseudo-context', 'slots.db'), { readOnly: true })

console.log('=== kinds ===')
for (const r of db.prepare('SELECT kind, COUNT(*) AS n FROM slots GROUP BY kind').all()) {
  console.log(`  ${r.kind}: ${r.n}`)
}

console.log('\n=== newest 8 slots ===')
const rows = db.prepare(
  'SELECT session_id, turn, kind, chunk_id, length(summary) AS len, timestamp FROM slots ORDER BY timestamp DESC LIMIT 8',
).all()
for (const r of rows) {
  console.log(`  ${new Date(Number(r.timestamp)).toISOString()}  ${r.session_id.slice(0, 22)}  turn${r.turn}  ${r.kind}  len=${r.len}`)
}

console.log('\n=== distinct sessions ===')
for (const r of db.prepare('SELECT session_id, COUNT(*) AS n, MAX(timestamp) AS last FROM slots GROUP BY session_id ORDER BY last DESC').all()) {
  console.log(`  ${r.session_id.slice(0, 26)}  ${r.n} slots  last=${new Date(Number(r.last)).toISOString()}`)
}
db.close()
