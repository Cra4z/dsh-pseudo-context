#!/usr/bin/env node
/**
 * Dump the compaction-hook diagnostics in full.
 *
 * `tools/check.mjs` gives a verdict; this gives the raw service table that the
 * failing path records. Use it when the verdict is "钩子未安装" and you need to
 * know *why* — which service names the plugin can actually see, what the
 * registry holds, and where the fiber chain diverges.
 *
 * Usage:
 *   node dsh-plugin/pseudo-context/tools/diag.mjs
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const DIR = join(homedir(), '.dsh', 'pseudo-context')
const hookPath = join(DIR, 'compaction-hook.json')

if (!existsSync(hookPath)) {
  console.log('没有 compaction-hook.json —— 插件还没尝试装过钩子。')
  process.exit(1)
}

const hook = JSON.parse(readFileSync(hookPath, 'utf8'))
console.log('\ncompaction-hook.json')
console.log('='.repeat(60))
console.log(`at        ${hook.at}`)
console.log(`via       ${hook.via}`)
console.log(`installed ${hook.installed}`)
console.log(`reason    ${hook.reason ?? '(none)'}`)

if (!hook.diagnostics) {
  console.log('\n没有 diagnostics 字段。')
  console.log('这通常意味着：这次写入发生在加诊断之前，或者失败走的不是事件路径。')
  console.log('触发一次压缩后重新运行本脚本。')
  process.exit(0)
}

const d = hook.diagnostics

if (d.error) {
  console.log(`\ndiagnostics 采集时抛错: ${d.error}`)
}

if (d.probes) {
  console.log('\n--- 各种取法 ---')
  for (const [k, v] of Object.entries(d.probes)) {
    console.log(`  ${k.padEnd(20)} ${v}`)
  }
}

if (d.registered) {
  console.log(`\n--- reflect.store 里的真实注册项 (${d.registered.length}) ---`)
  if (d.registered.length === 0) {
    console.log('  （空）—— 说明这个 ctx 的 store 里一个服务都没有')
  }
  for (const r of d.registered) {
    const flag = r.hasSummarize ? ' ← 有 summarize' : ''
    console.log(`  ${String(r.name).padEnd(24)} fiberState=${r.fiberState}${flag}`)
  }
}

if (d.isolateKeys) {
  console.log(`\n--- isolate keys (${d.isolateKeys.length}) ---`)
  console.log('  ' + d.isolateKeys.join(', '))
}

if (d.fiberChain) {
  console.log('\n--- fiber 链（当前 → 根）---')
  for (const f of d.fiberChain) {
    console.log(`  uid=${String(f.uid).padEnd(6)} state=${String(f.state).padEnd(4)} name=${f.name}`)
  }
}

console.log('\n判读提示：')
console.log('  · registered 里有 compaction 且 hasSummarize=true，但 probes 全是 undefined')
console.log('    → 服务确实存在，是「取不到」。看 isolateKeys 与 fiberChain 的 state。')
console.log('  · registered 里根本没有 compaction')
console.log('    → 这个 ctx 的 store 看不到它，可能是另一个 ctx 提供的。')
console.log('  · probes 里 get(via root) 有值')
console.log('    → root 回退应已生效；若仍失败，说明代码版本没生效（需要重启）。')
console.log('')
