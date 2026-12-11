/**
 * Pre-publication check: encoding, syntax, private references, packaging.
 *
 * Run: node tools/audit.mjs
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, relative, extname } from 'node:path'
import { execFileSync } from 'node:child_process'

const root = process.cwd()
const SKIP = new Set(['node_modules', '.git', '.cordis'])

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue
    const p = join(dir, entry.name)
    if (entry.isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}

const files = walk(root)
const textFiles = files.filter(f => ['.js', '.mjs', '.json', '.md', '.yml'].includes(extname(f)))
let problems = 0

console.log('=== 1. encoding ===')
let enc = 0
for (const f of textFiles) {
  const text = readFileSync(f, 'utf8')
  const bad = (text.match(/\uFFFD/g) ?? []).length
  if (bad > 0) { enc++; problems++; console.log(`  BROKEN ${relative(root, f)}: ${bad} replacement char(s)`) }
}
if (enc === 0) console.log('  clean (no U+FFFD)')

console.log('\n=== 2. JSON ===')
for (const f of files.filter(f => extname(f) === '.json')) {
  try {
    JSON.parse(readFileSync(f, 'utf8'))
    console.log(`  ok ${relative(root, f)}`)
  } catch (e) {
    problems++
    console.log(`  BROKEN ${relative(root, f)}: ${e.message}`)
  }
}

console.log('\n=== 3. JS syntax ===')
let syn = 0
for (const f of files.filter(f => ['.js', '.mjs'].includes(extname(f)))) {
  try {
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' })
  } catch (e) {
    syn++
    problems++
    console.log(`  BROKEN ${relative(root, f)}: ${String(e.stderr).split('\n')[0]}`)
  }
}
if (syn === 0) console.log(`  clean (${files.filter(f => ['.js', '.mjs'].includes(extname(f))).length} files)`)

console.log('\n=== 4. private references ===')
// The pattern list is built from fragments so this file does not match itself.
// A literal `MoE-Offload-80B` in the source would make the audit report its own
// rule text as a leak, which trains the reader to ignore the output.
const PATTERNS = [
  [new RegExp('MoE' + '-' + 'Offload' + '-' + '80B', 'g'), 'project path'],
  [/workbuddy|siliconflow/gi, 'private provider'],
  [new RegExp('The' + 'or', 'g'), 'user name'],
  [/专家卸载|显存|Q3_K_M|Q5_K_M/g, 'domain term'],
  [/C:\\\\?Users\\\\?[A-Za-z]+/g, 'user path'],
  [/sk-[A-Za-z0-9]{10,}/g, 'API key shape'],
  // Session ids are user data. A real one pasted into a bug report is someone's
  // conversation identifier, and it is exactly the kind of detail that gets
  // copied out of a log without being noticed — this rule exists because one did.
  [/session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'session id'],
  // Windows user paths in any drive, not just C:, and the POSIX form too.
  [/\b[A-Za-z]:\\\\?Users\\\\?[A-Za-z0-9._-]+/g, 'user path'],
  [/\/(?:home|Users)\/[A-Za-z0-9._-]+\/(?:Documents|AppData|\.dsh)/g, 'user path'],
]
// Public product names that legitimately appear in a supported-endpoint list.
const ALLOWED = new Set(['SiliconFlow', 'trae'])
let refs = 0
for (const f of textFiles) {
  // The audit script necessarily contains the rules; skip it.
  if (f.endsWith('audit.mjs')) continue
  const text = readFileSync(f, 'utf8')
  for (const [re, label] of PATTERNS) {
    const hits = (text.match(re) ?? []).filter(h => !ALLOWED.has(h))
    if (hits.length > 0) {
      refs += hits.length
      problems++
      console.log(`  ${relative(root, f)}: ${hits.length}× ${label} (${[...new Set(hits)].slice(0, 3).join(', ')})`)
    }
  }
}
if (refs === 0) console.log('  clean')

console.log('\n=== 5. packaging ===')
const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
console.log(`  name       : ${pkg.name}`)
console.log(`  version    : ${pkg.version}`)
console.log(`  license    : ${pkg.license ?? '(none)'}`)
console.log(`  private    : ${pkg.private ?? false}`)
console.log(`  engines    : ${pkg.engines?.node ?? '(unset)'}`)
for (const f of ['LICENSE', 'README.md', 'DEVLOG.md', '.gitignore', 'cordis.patch.yml']) {
  const ok = existsSync(f)
  if (!ok) problems++
  console.log(`  ${f.padEnd(20)}: ${ok ? 'present' : 'MISSING'}`)
}
if (pkg.private === true) { console.log('  WARNING: private=true blocks publishing'); problems++ }
if (!pkg.license) { console.log('  WARNING: no license field'); problems++ }

console.log('\n=== 6. stray files ===')
let stray = 0
for (const f of files) {
  const base = relative(root, f)
  if (/(^|[\\/])_|corrupt-backup|\.bak$|\.orig$|\.tmp$/.test(base)) {
    stray++
    problems++
    console.log(`  ${base} (${statSync(f).size} b)`)
  }
}
if (stray === 0) console.log('  none')

console.log('\n=== 7. capability summary ===')
const src = files
  .filter(f => ['.js', '.mjs'].includes(extname(f)))
  .map(f => readFileSync(f, 'utf8'))
  .join('\n')
for (const [label, re] of [
  ['HTTP embedding client', /EmbeddingClient/],
  ['endpoint probe', /async probe\(/],
  ['lexical BM25', /bm25|idf/i],
  ['vector cosine', /cosineTopK/],
  ['cross-batch dedupe', /timestamp <> \?/],
  ['turn from events', /sessionTurnRange/],
]) {
  console.log(`  ${label.padEnd(26)}: ${re.test(src) ? 'present' : 'ABSENT'}`)
}

console.log(`\n${'='.repeat(50)}`)
console.log(problems === 0 ? 'ready to publish' : `${problems} problem(s) above`)
process.exit(problems === 0 ? 0 : 1)
