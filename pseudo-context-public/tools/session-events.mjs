/**
 * Print the message-bearing events of one session, with their turn numbers.
 *
 * Used to answer a question the plugin's own trace could not: when a compacted
 * span yields no turn numbers at all, is that because the session never had
 * assistant replies, or because the span genuinely excluded them?
 *
 * Run: node tools/session-events.mjs <session-id-fragment>
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, basename } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const fragment = process.argv[2]
if (!fragment) {
  console.error('usage: node tools/session-events.mjs <session-id-fragment>')
  process.exit(1)
}

const root = join(homedir(), '.dsh', 'sessions')

function walk(dir, out = []) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}

const files = walk(root).filter(f => f.includes(fragment))
if (files.length === 0) {
  console.error(`no session files matching ${fragment} under ${root}`)
  process.exit(1)
}

for (const file of files) {
  console.log(`=== ${basename(file)} (${statSync(file).size} b) ===`)
  let text
  try {
    text = zstdDecompressSync(readFileSync(file)).toString('utf8')
  } catch (e) {
    console.log(`  cannot decompress: ${e.message}`)
    continue
  }

  const lines = text.split('\n').filter(Boolean)
  console.log(`  ${lines.length} events\n`)

  for (const line of lines) {
    let ev
    try {
      ev = JSON.parse(line)
    } catch {
      continue
    }
    const type = ev.type ?? ''
    if (!/compaction|assistant|user|turn/.test(type)) continue

    const d = ev.data ?? {}
    const when = typeof ev.time === 'number'
      ? new Date(ev.time).toISOString()
      : (typeof ev.time === 'string' ? ev.time : '?')

    let extra = ''
    if (type === 'user/message') {
      extra = `role=${d.role} keys=${Object.keys(d).join(',')}`
    } else if (type === 'assistant/message') {
      const mk = d.message !== null && typeof d.message === 'object' ? Object.keys(d.message).join(',') : 'none'
      extra = `turn=${d.turn} msgKeys=${mk}`
    } else if (type.startsWith('compaction/') || type.startsWith('turn/')) {
      extra = `turn=${JSON.stringify(d.turn)}`
    }
    console.log(`  ${when}  ${type.padEnd(20)} ${extra}`)
  }
  console.log('')
}
