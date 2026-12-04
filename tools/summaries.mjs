/**
 * List compaction summaries with their real provider, newest first.
 *
 * The `provider` field is what distinguishes a hijacked compaction
 * (`pseudo-context`) from a stock LLM summary. Earlier ad-hoc greps read the
 * wrong line and produced a false `bing` reading, so this script is the
 * single source of truth for that question.
 *
 * Usage: node tools/summaries.mjs [hours]
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { zstdDecompressSync } from 'node:zlib'

const hours = Number(process.argv[2] ?? 24)
const cutoff = Date.now() - hours * 3600 * 1000
const SESSIONS = join(homedir(), '.dsh', 'sessions')

const rows = []

function walk(dir) {
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p)
    else if (e.name.startsWith('session.v4')) {
      let mtime
      try { mtime = statSync(p).mtimeMs } catch { continue }
      if (mtime < cutoff) continue
      let text
      try {
        text = zstdDecompressSync(readFileSync(p)).toString('utf8')
      } catch { continue }
      for (const line of text.split('\n')) {
        if (!line.includes('"compaction/summary"')) continue
        let ev
        try { ev = JSON.parse(line) } catch { continue }
        if (ev.type !== 'compaction/summary') continue
        rows.push({
          at: ev.time,
          provider: ev.data?.provider,
          model: ev.data?.model,
          llmStreamCall: ev.data?.llmStreamCall,
          session: p.split(/[\\/]/).slice(-2)[0],
        })
      }
    }
  }
}

walk(SESSIONS)
rows.sort((a, b) => new Date(b.at) - new Date(a.at))

if (rows.length === 0) {
  console.log(`最近 ${hours} 小时没有 compaction/summary 事件。`)
  process.exit(0)
}

console.log(`最近 ${hours} 小时的压缩摘要（新 → 旧）\n`)
for (const r of rows) {
  const hijacked = r.provider === 'pseudo-context'
  const mark = hijacked ? '\x1b[32m✅\x1b[0m' : '\x1b[31m❌\x1b[0m'
  const when = new Date(r.at).toISOString()
  console.log(
    `${mark} ${when}  provider=${String(r.provider).padEnd(16)} `
    + `llmStreamCall=${String(r.llmStreamCall).padEnd(5)} model=${r.model ?? '-'}  ${r.session.slice(0, 24)}`,
  )
}

const hijackedCount = rows.filter((r) => r.provider === 'pseudo-context').length
console.log(`\n合计 ${rows.length} 次压缩，其中劫持成功 ${hijackedCount} 次。`)
