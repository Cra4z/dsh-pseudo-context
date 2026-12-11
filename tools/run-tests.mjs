/**
 * Run every test file and summarize.
 *
 * Each test is a standalone script that prints `通过 N / 失败 M` and exits
 * non-zero on failure. Running them as child processes rather than importing
 * keeps their global state (temp dirs, servers, module-level counters) from
 * leaking into one another.
 *
 * ## Why spawn failure is reported distinctly
 *
 * Some sandboxes refuse to let a process spawn another process (`EPERM`). When
 * that happens every test "fails" with an empty output and no summary line, and
 * a naive runner reports `0 pass` for all of them — indistinguishable from the
 * suite genuinely being broken. That is a misleading failure mode: it sends the
 * reader looking for a bug in the tests instead of at the environment.
 *
 * So a spawn error is reported as an environment problem, once, and stops the
 * run: there is nothing to learn from 23 identical EPERMs.
 *
 * Run: node tools/run-tests.mjs
 */
import { readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

const dir = 'test'

/**
 * Test files only.
 *
 * `*-probe.mjs` and `cordis-loader.mjs` are diagnostics that need a live
 * harness: they exit 0 without printing a summary, so including them silently
 * inflates the file count while contributing no assertions.
 *
 * `temp.mjs` is a helper the tests import, not a test. Running it as one printed
 * "0 pass" and made the file count look better than the assertion count
 * justified — the same kind of quiet miscount this project has been bitten by
 * before.
 */
const isTest = (f) => f.endsWith('.mjs')
  && !f.endsWith('-probe.mjs')
  && f !== 'cordis-loader.mjs'
  && f !== 'temp.mjs'

const files = readdirSync(dir).filter(isTest).sort()

if (files.length === 0) {
  console.error(`no test files found in ${dir}/`)
  process.exit(1)
}

let totalPass = 0
let totalFail = 0
const failures = []

for (const f of files) {
  const out = spawnSync(process.execPath, [join(dir, f)], { encoding: 'utf8' })

  // Environment refusal, not a test result. Report it as such and stop: every
  // remaining file would produce the same error.
  if (out.error) {
    console.error(`\ncannot spawn a child process: ${out.error.code ?? out.error.message}`)
    console.error('')
    console.error('This runner starts each test as a separate process. Some sandboxes')
    console.error('(including restricted DSH and CI environments) deny that, which makes')
    console.error('every test look like an empty failure. Run `npm test` in an environment')
    console.error('where spawning a child process is permitted, or run the files directly:')
    console.error(`  node ${join(dir, files[0])}`)
    process.exit(2)
  }

  const text = `${out.stdout ?? ''}${out.stderr ?? ''}`
  // Three summary formats exist in this suite, and all three have to be parsed
  // or the total silently under-counts:
  //
  //   - the Chinese summary from the original tests:  通过 12 / 失败 0
  //   - the English summary from later tests:         12 passed, 0 failed
  //   - `node --test`'s own reporter:                 ℹ pass 21 / ℹ fail 0
  //
  // The third one is what every test written against `node:test` emits, and it
  // was missing here: four files reported `0 pass` while their assertions ran
  // and passed. A counter that under-reports is worse than no counter, because
  // it looks like coverage while hiding it.
  const zh = text.match(/通过\s+(\d+)\s*\/\s*失败\s+(\d+)/)
  const en = text.match(/(\d+)\s+passed,\s+(\d+)\s+failed/)
  // `node --test` prints its summary as `ℹ pass 21` / `ℹ fail 0`. Matching the
  // label rather than the prefix keeps this working if the reporter's bullet
  // changes; requiring the line to end after the number avoids catching a
  // per-test line that happens to contain the word.
  const tapPass = text.match(/^\W*pass\s+(\d+)\s*$/m)
  const tapFail = text.match(/^\W*fail\s+(\d+)\s*$/m)
  const tap = tapPass !== null && tapFail !== null
    ? [null, tapPass[1], tapFail[1]]
    : null
  const m = zh ?? en ?? tap
  const pass = m ? Number(m[1]) : 0
  const fail = m ? Number(m[2]) : 0
  const exitOk = out.status === 0

  totalPass += pass
  totalFail += fail

  // A file that exits non-zero without a summary line never ran properly: it
  // crashed during import or before the first check. Counting it as `0 pass`
  // hides that, so it is called out separately from an assertion failure.
  const crashed = !m && !exitOk
  if (crashed || fail > 0) failures.push(f)

  const status = crashed
    ? `CRASHED (exit ${out.status})`
    : !exitOk
      ? `EXIT ${out.status}`
      : fail > 0
        ? `${fail} failed`
        : 'ok'

  console.log(`${f.padEnd(32)} ${String(pass).padStart(4)} pass  ${status}`)

  if (crashed) {
    for (const line of text.trim().split('\n').slice(-4)) console.log(`    ${line}`)
  }
}

console.log('-'.repeat(52))
console.log(`${files.length} files, ${totalPass} pass, ${totalFail} fail`)
if (failures.length > 0) {
  console.log(`failing: ${failures.join(', ')}`)
  process.exit(1)
}
console.log('all green')
