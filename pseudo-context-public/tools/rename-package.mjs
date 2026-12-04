/**
 * One-shot: rename the package scope from @local/dsh-pseudo-context to
 * dsh-pseudo-context across source, tests and the bundle patch.
 *
 * Run from the project root: node tools/rename-package.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs'

const FILES = [
  'index.js',
  'cordis.patch.yml',
  'lib/chunker.js',
  'lib/compaction.js',
  'lib/embed.js',
  'lib/engine.js',
  'lib/index.js',
  'lib/lexical.js',
  'lib/manifest.js',
  'lib/schema.js',
  'lib/store.js',
  'test/boot-safety.mjs',
]

const FROM = '@local/dsh-pseudo-context'
const TO = 'dsh-pseudo-context'

let changed = 0
for (const f of FILES) {
  let text
  try {
    text = readFileSync(f, 'utf8')
  } catch (e) {
    console.log(`  skip ${f}: ${e.code}`)
    continue
  }
  if (!text.includes(FROM)) continue
  const before = (text.match(new RegExp(FROM.replace(/[/@]/g, '\\$&'), 'g')) ?? []).length
  writeFileSync(f, text.split(FROM).join(TO), 'utf8')
  changed++
  console.log(`  ${f}: ${before} occurrence(s)`)
}
console.log(`\nrewrote ${changed} file(s)`)
