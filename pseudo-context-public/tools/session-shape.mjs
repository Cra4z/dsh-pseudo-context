/**
 * What does the live session expose about the current turn?
 *
 * The manifest read "Turns 0–0" because the compacted span held only
 * `user/message` payloads (`{role, content, source, id}`) — no `turn` field at
 * all. This enumerates the session object the summarizer receives, so the
 * fallback can name a real turn instead of guessing at property names.
 *
 * Run: node tools/session-shape.mjs
 * Reads: $DSH_HOME/pseudo-context/session-shape.json (written by the plugin)
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const file = join(homedir(), '.dsh', 'pseudo-context', 'session-shape.json')
let dump
try {
  dump = JSON.parse(readFileSync(file, 'utf8'))
} catch (e) {
  console.error(`cannot read ${file}: ${e.message}`)
  console.error('run a compaction so the plugin writes it, then try again')
  process.exit(1)
}

console.log(`captured at ${dump.at}\n`)
console.log(`agent keys     : ${JSON.stringify(dump.agentKeys)}`)
console.log(`agent.session  : ${dump.sessionType ?? 'none'}`)
console.log(`session keys   : ${JSON.stringify(dump.sessionKeys)}`)
console.log('')
console.log('turn-ish values on session:')
for (const [k, v] of Object.entries(dump.sessionTurnValues ?? {})) {
  console.log(`  ${k.padEnd(20)} ${JSON.stringify(v)}`)
}
if (Object.keys(dump.sessionTurnValues ?? {}).length === 0) {
  console.log('  (none found)')
}
console.log('')
console.log('turn-ish values on agent:')
for (const [k, v] of Object.entries(dump.agentTurnValues ?? {})) {
  console.log(`  ${k.padEnd(20)} ${JSON.stringify(v)}`)
}
if (Object.keys(dump.agentTurnValues ?? {}).length === 0) {
  console.log('  (none found)')
}
