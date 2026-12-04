/** Inspect one session's archived chunks, including their turn numbers. */
import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { join } from 'node:path'

const like = process.argv[2] ?? 'session-7b236d5b'
const db = new DatabaseSync(join(homedir(), '.dsh', 'pseudo-context', 'slots.db'), { readOnly: true })

const rows = db.prepare(
  'SELECT chunk_id, turn, kind, length(summary) AS len, token_start, token_end, timestamp FROM slots WHERE session_id LIKE ? ORDER BY timestamp DESC LIMIT 15',
).all(`${like}%`)

for (const r of rows) {
  console.log(
    `${new Date(Number(r.timestamp)).toISOString()}  ${r.chunk_id}  turn=${r.turn}  ${r.kind}  len=${r.len}  tok=${r.token_start}..${r.token_end}`,
  )
}
console.log(`\n${rows.length} rows for ${like}*`)
db.close()
