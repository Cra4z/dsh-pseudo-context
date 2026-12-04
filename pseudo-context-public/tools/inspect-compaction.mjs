/**
 * Did the pseudo-context compaction hook actually run?
 *
 * Two independent witnesses, because they fail in different ways:
 *
 *   1. `compaction-hook.jsonl` — written by the hook itself, every call,
 *      naming the decision and (on fallback) why. This is the only place a
 *      *declined* interception is visible.
 *   2. The session log — `compaction/summary.data.provider`. Ground truth for
 *      what actually replaced the history, and independent of my own code
 *      being correct.
 *
 * Reading only (2) cannot distinguish "hook never attached" from "hook ran and
 * fell back", which are opposite bugs with opposite fixes.
 *
 *   node test/inspect-compaction.mjs [session-id-fragment]
 */

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { join } from 'node:path'
import { homedir } from 'node:os'

const ROOT = join(process.env.USERPROFILE ?? homedir(), '.dsh', 'sessions')
const DATA = join(process.env.USERPROFILE ?? homedir(), '.dsh', 'pseudo-context')
const NEEDLE = process.argv[2] ?? '7ec4b24c'

/** Find the newest session log matching the needle. */
function findLog() {
  let best = null
  for (const ws of readdirSync(ROOT)) {
    const wsDir = join(ROOT, ws)
    let entries
    try { entries = readdirSync(wsDir) } catch { continue }
    for (const sid of entries) {
      if (!sid.includes(NEEDLE)) continue
      const p = join(wsDir, sid, 'session.v4.jsonl.zstd')
      try {
        const st = statSync(p)
        if (!best || st.mtimeMs > best.mtime) best = { path: p, mtime: st.mtimeMs, sid }
      } catch { /* not this one */ }
    }
  }
  return best
}

// ---------------------------------------------------------------- hook trail

console.log('== 钩子自身记录 ==')
const statusFile = join(DATA, 'compaction-hook.json')
const trailFile = join(DATA, 'compaction-hook.jsonl')

if (existsSync(statusFile)) {
  try {
    const s = JSON.parse(readFileSync(statusFile, 'utf8'))
    console.log(`  安装状态   : ${s.installed ? '✅ 已安装' : '❌ 未安装'}${s.reason ? ` (${s.reason})` : ''}`)
    console.log(`  modelFree  : ${s.modelFree}`)
    console.log(`  写入时间   : ${s.at}`)
  } catch (e) {
    console.log(`  ⚠️ 状态文件损坏: ${e.message}`)
  }
} else {
  console.log('  ⚠️ 无状态文件：当前运行的进程加载的是写入该文件之前的版本')
}

let trail = []
if (existsSync(trailFile)) {
  trail = readFileSync(trailFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => { try { return JSON.parse(line) } catch { return null } })
    .filter(Boolean)
  console.log(`  调用记录   : ${trail.length} 条`)
  for (const e of trail.slice(-5)) {
    const verdict = e.decision === 'hijacked' ? '✅ 劫持' : '↩️ 回退'
    console.log(`    ${e.at}  ${verdict}  ${e.reason ?? `${e.chunks} 块 / ${e.chars} 字符`}`)
  }
} else {
  console.log('  调用记录   : 无（钩子从未被调用过）')
}

// ------------------------------------------------------------- session log

const found = findLog()
if (!found) {
  console.log(`\n❌ 找不到会话日志（片段 "${NEEDLE}"）`)
  process.exit(1)
}

let raw
try {
  raw = zstdDecompressSync(readFileSync(found.path)).toString('utf8')
} catch (e) {
  console.log(`\n❌ 解压失败: ${e.message}`)
  process.exit(1)
}

const events = raw.split('\n').filter(Boolean).map(l => {
  try { return JSON.parse(l) } catch { return null }
}).filter(Boolean)

const compaction = events.filter(e => typeof e.type === 'string' && e.type.startsWith('compaction/'))
const summaries = compaction.filter(e => e.type === 'compaction/summary')

console.log(`\n== 会话日志 ==`)
console.log(`  文件       : ${found.sid}`)
console.log(`  事件总数   : ${events.length}`)
console.log(`  compaction : ${compaction.length} 条`)

const byType = {}
for (const e of compaction) byType[e.type] = (byType[e.type] ?? 0) + 1
for (const [t, n] of Object.entries(byType)) console.log(`    ${t}: ${n}`)

console.log('\n== summary 的 provider 分布 ==')
const byProvider = {}
for (const s of summaries) {
  const p = s.data?.provider ?? '(缺失)'
  byProvider[p] = (byProvider[p] ?? 0) + 1
}
for (const [p, n] of Object.entries(byProvider)) console.log(`  ${p}: ${n}`)

if (summaries.length > 0) {
  const last = summaries[summaries.length - 1]
  console.log('\n== 最后一次 summary ==')
  console.log(`  provider     : ${last.data?.provider}`)
  console.log(`  model        : ${last.data?.model}`)
  console.log(`  llmStreamCall: ${last.data?.llmStreamCall ?? false}`)
  const text = (last.data?.summary ?? []).map(b => b.text ?? '').join('')
  console.log(`  长度         : ${text.length} 字符`)
  console.log(`  开头         : ${text.slice(0, 160).replace(/\n/g, ' ⏎ ')}`)
}

// ---------------------------------------------------------------- verdict

console.log('\n== 判定 ==')
const hijacked = summaries.filter(s => s.data?.provider === 'pseudo-context')
const fellBack = trail.filter(e => e.decision === 'fallback')
const called = trail.filter(e => e.decision === 'hijacked')

if (hijacked.length > 0) {
  console.log(`  ✅ 钩子生效：${hijacked.length} 次压缩由 pseudo-context 写成（零 LLM 调用）`)
  const lastH = hijacked[hijacked.length - 1]
  if (lastH.data?.llmStreamCall) console.log('  ❌ 但仍标记了 llmStreamCall，与设计不符')
} else if (called.length > 0) {
  console.log(`  ⚠️ 钩子被调用了 ${called.length} 次且返回了 manifest，但日志里没有 pseudo-context 记录`)
  console.log('     说明 manifest 被后端拒绝（多半是"摘要不比原文小"这条校验）')
} else if (fellBack.length > 0) {
  console.log(`  ⚠️ 钩子装上了、被调用了，但每次都回退：`)
  for (const f of fellBack.slice(-3)) console.log(`     - ${f.reason}`)
  console.log('     这是"钩子在工作但拒绝接管"，不是"钩子没装上"')
} else if (summaries.length > 0) {
  console.log('  ❌ 钩子未生效：全部压缩由其它 provider 写成，且钩子从未被调用')
  console.log('     可能原因：插件未加载 / 加载在 compaction 之后 / hijackCompaction=false')
} else {
  console.log('  ❌ 没有任何压缩记录')
}

const lossy = summaries.filter(s => s.data?.provider !== 'pseudo-context')
if (lossy.length > 0) {
  console.log(`  ℹ️ ${lossy.length} compaction(s) still used a lossy summary (if those spans were never archived, their original text is gone)`)
}
