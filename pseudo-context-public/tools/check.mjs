#!/usr/bin/env node
/**
 * One-command health check for the pseudo-context compaction hijack.
 *
 * Reads the plugin's own diagnostics, the session logs, and the archive, then
 * prints a single verdict. Built because "看不出任何痕迹" is the expected
 * experience when the hook silently declines — the evidence lives in files
 * nobody browses.
 *
 * Usage:
 *   node dsh-plugin/pseudo-context/tools/check.mjs
 *   node dsh-plugin/pseudo-context/tools/check.mjs --verbose
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { zstdDecompressSync } from 'node:zlib'

const VERBOSE = process.argv.includes('--verbose')
const DIR = join(homedir(), '.dsh', 'pseudo-context')
const SESSIONS = join(homedir(), '.dsh', 'sessions')

const ok = (m) => console.log(`  \x1b[32m✅\x1b[0m ${m}`)
const bad = (m) => console.log(`  \x1b[31m❌\x1b[0m ${m}`)
const warn = (m) => console.log(`  \x1b[33m⚠️\x1b[0m ${m}`)
const info = (m) => console.log(`     ${m}`)

function readJson(p) {
  try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null }
}

function ago(iso) {
  if (!iso) return 'never'
  const ms = Date.now() - new Date(iso).getTime()
  if (ms < 0) return 'just now'
  const m = Math.floor(ms / 60000)
  if (m < 1) return `${Math.floor(ms / 1000)}s ago`
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ${m % 60}m ago`
  return `${Math.floor(h / 24)}d ago`
}

console.log('\n\x1b[1m伪上下文 · 压缩劫持体检\x1b[0m')
console.log('='.repeat(58))

// ---------------------------------------------------------------- activation
console.log('\n\x1b[1m1. 插件是否加载\x1b[0m')
const act = readJson(join(DIR, 'activation.json'))
if (!act) {
  bad(`没有 activation.json —— 插件从未加载过`)
  info(`期望路径: ${join(DIR, 'activation.json')}`)
} else {
  ok(`已加载，${ago(act.at)}（${act.at}）`)
  info(`hijackCompaction=${act.hijackCompaction}  modelFree=${act.modelFreeCompaction}  autoArchive=${act.autoArchive}`)
  info(`apply 时 compaction 服务: ${act.compactionService}`)
  if (act.compactionService === 'absent') {
    info('（正常：插件加载时压缩后端还没挂载，靠事件兜底）')
  }
}

// --------------------------------------------------------------------- hook
console.log('\n\x1b[1m2. 钩子是否装上\x1b[0m')
const hook = readJson(join(DIR, 'compaction-hook.json'))
if (!hook) {
  bad('没有 compaction-hook.json —— 钩子从未尝试安装')
} else {
  const t = hook.at
  if (hook.installed) {
    ok(`已安装（via=${hook.via}，${ago(t)}）`)
  } else {
    bad(`未安装（via=${hook.via}，${ago(t)}）`)
    info(`reason: ${hook.reason}`)
    if (hook.diagnostics) {
      info('\n  服务表诊断:')
      const d = hook.diagnostics
      if (d.probes) for (const [k, v] of Object.entries(d.probes)) info(`    ${k}: ${v}`)
      if (d.registered) {
        info(`    reflect.store 注册项: ${d.registered.length}`)
        for (const r of d.registered) info(`      ${r.name}  fiberState=${r.fiberState}  hasSummarize=${r.hasSummarize}`)
      }
      if (d.isolateKeys) info(`    isolate keys: ${d.isolateKeys.join(', ')}`)
      if (d.fiberChain) for (const f of d.fiberChain) info(`    fiber ${f.uid} ${f.name} state=${f.state}`)
    }
  }
}

// -------------------------------------------------------------------- trail
console.log('\n\x1b[1m3. 钩子调用记录（compaction-hook.jsonl）\x1b[0m')
const trailPath = join(DIR, 'compaction-hook.jsonl')
if (!existsSync(trailPath)) {
  warn('没有调用记录 —— 说明钩子装上了但从未被调用，或压根没装上')
  info('（只有在钩子成功安装后才会产生此文件）')
} else {
  const lines = readFileSync(trailPath, 'utf8').trim().split('\n').filter(Boolean)
  ok(`${lines.length} 条记录`)
  const entries = lines.map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  const hijacked = entries.filter((e) => e.decision === 'hijacked').length
  const fallback = entries.filter((e) => e.decision === 'fallback').length
  info(`hijacked=${hijacked}  fallback=${fallback}`)
  for (const e of entries.slice(VERBOSE ? -10 : -3)) {
    info(`  ${e.at ?? ''} ${e.decision}${e.reason ? ` (${e.reason})` : ''}`)
  }
}

// ------------------------------------------------------------------ archive
console.log('\n\x1b[1m4. 归档\x1b[0m')
const dbPath = join(DIR, 'slots.db')
if (!existsSync(dbPath)) {
  bad('没有 slots.db —— 什么都没归档')
} else {
  const mb = (statSync(dbPath).size / 1024 / 1024).toFixed(2)
  ok(`slots.db ${mb} MB，最后写入 ${ago(new Date(statSync(dbPath).mtime).toISOString())}`)
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(dbPath, { readOnly: true })
    const n = db.prepare('SELECT COUNT(*) AS n FROM slots').get().n
    const s = db.prepare('SELECT COUNT(DISTINCT session_id) AS n FROM slots').get().n
    info(`共 ${n} 个槽位，跨 ${s} 个会话`)
    const newest = db.prepare('SELECT session_id, turn, timestamp FROM slots ORDER BY timestamp DESC LIMIT 3').all()
    for (const r of newest) {
      info(`  ${new Date(Number(r.timestamp)).toISOString()}  ${r.session_id.slice(0, 24)} turn${r.turn}`)
    }
    db.close()
  } catch (e) {
    warn(`无法读取 slots.db: ${e.message}`)
  }
}

// ------------------------------------------------------------- session logs
console.log('\n\x1b[1m5. 最近的真实压缩（会话日志）\x1b[0m')
let found = 0
try {
  const dirs = readdirSync(SESSIONS)
  const rows = []
  for (const d of dirs) {
    const base = join(SESSIONS, d)
    let entries
    try { entries = readdirSync(base) } catch { continue }
    for (const e of entries) {
      const f = join(base, e, 'session.v4.jsonl.zstd')
      if (!existsSync(f)) continue
      if (Date.now() - statSync(f).mtimeMs > 12 * 3600 * 1000) continue
      try {
        const raw = zstdDecompressSync(readFileSync(f)).toString('utf8')
        for (const line of raw.split('\n')) {
          if (!line.includes('compaction/summary')) continue
          const ev = JSON.parse(line)
          rows.push({ at: ev.time, provider: ev.data?.provider, session: e })
        }
      } catch { /* skip unreadable */ }
    }
  }
  rows.sort((a, b) => new Date(b.at) - new Date(a.at))
  if (rows.length === 0) {
    warn('最近 12 小时没有压缩记录')
  } else {
    for (const r of rows.slice(0, 5)) {
      const hijacked = r.provider === 'pseudo-context'
      const line = `${new Date(r.at).toISOString()}  provider=${r.provider ?? '(none)'}  ${r.session.slice(0, 20)}`
      if (hijacked) ok(line); else bad(line)
      found++
    }
  }
} catch (e) {
  warn(`扫描会话日志失败: ${e.message}`)
}

// ------------------------------------------------------------------ verdict
console.log('\n' + '='.repeat(58))
const providerHijacked = found > 0
if (hook?.installed && trailPath && existsSync(trailPath)) {
  console.log('\x1b[32m\x1b[1m结论：钩子已安装且有调用记录 —— 应已生效\x1b[0m')
} else if (hook?.installed) {
  console.log('\x1b[33m\x1b[1m结论：钩子已安装，但还没被调用过\x1b[0m')
  info('触发一次压缩（/compact）后再跑本脚本')
} else if (hook) {
  console.log('\x1b[31m\x1b[1m结论：钩子未安装\x1b[0m')
  info(`原因: ${hook.reason}`)
  if (hook.diagnostics) info('诊断信息见上方第 2 节')
} else {
  console.log('\x1b[31m\x1b[1m结论：插件没有产生任何诊断文件\x1b[0m')
  info('检查插件是否在 profile 的 bundles 列表里，以及是否需要重启 DSH')
}
console.log('')
