/**
 * Diagnostic: enumerate every `compaction` implementation in the live store.
 *
 * This is the question the status files could not answer. `resolved: "self"`
 * came from `ctx.get('compaction', false)`, which returns the *nearest* impl in
 * this context's scope — not necessarily the one a caller in another scope
 * resolves. Scanning `ctx.reflect.store` directly shows every registration,
 * which fiber owns it, and whether that fiber is active.
 *
 * Run: node tools/store.mjs
 * Reads: $DSH_HOME/pseudo-context/store-dump.json (written by the plugin)
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const file = join(homedir(), '.dsh', 'pseudo-context', 'store-dump.json')
let dump
try {
  dump = JSON.parse(readFileSync(file, 'utf8'))
} catch (e) {
  console.error(`cannot read ${file}: ${e.message}`)
  console.error('restart DSH so the plugin writes it, then run this again')
  process.exit(1)
}

console.log(`dumped at ${dump.at}`)
console.log(`store keys: ${JSON.stringify(dump.keys)}`)
console.log('')

for (const impl of dump.impls ?? []) {
  console.log(`--- impl ${impl.name} ---`)
  console.log(`  value.constructor : ${impl.constructorName}`)
  console.log(`  has summarize     : ${impl.hasSummarize}`)
  console.log(`  isPseudoContext   : ${impl.isPseudoContext}`)
  console.log(`  isolate           : ${impl.isolate}`)
  console.log(`  fiber.uid         : ${impl.fiberUid}`)
  console.log(`  fiber.state       : ${impl.fiberState}  (2 = active)`)
  console.log(`  fiber.name        : ${impl.fiberName}`)
  console.log('')
}

if ((dump.impls ?? []).length === 0) console.log('no compaction impls found')
