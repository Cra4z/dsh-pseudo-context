/**
 * Chunk boundaries: split at a seam, never through one.
 *
 * Measured on a real archive before this was fixed: **50.1% of all chunks were
 * exactly 2,000 characters** and 307 ended mid-sentence. `blocksToText` joins
 * blocks with single newlines, so a tool-heavy turn has no blank lines and fell
 * straight through the paragraph-only splitter to the hard slice.
 *
 * What that cost: a `[tool read]` line cut in half became two chunks — a command
 * and a file's contents — indexed as independent memories. Recall for "how does
 * the filter work" returned a slice of source code that shared vocabulary with
 * the question and nothing else.
 *
 * The invariant asserted throughout: `splitChunks(t).join('') === t`. An earlier
 * attempt split on `/\n{2,}/`, which eats the separator and silently lost 2
 * bytes on a 4,989-character turn. Losslessness that is only approximate is not
 * losslessness.
 */
import { splitChunks } from '../lib/chunker.js'

let pass = 0
let fail = 0
function check(name, ok, detail) {
  if (ok) { pass++; console.log(`  ok   ${name}`) }
  else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}

const lossless = (text, max = 2000) => {
  const parts = splitChunks(text, max)
  return { parts, ok: parts.join('') === text, max: Math.max(...parts.map((p) => p.length)) }
}

console.log('\n== 1. losslessness holds for every shape ==')
{
  const cases = [
    ['short', 'hello'],
    ['exactly the cap', 'x'.repeat(2000)],
    ['one over the cap', 'x'.repeat(2001)],
    ['one under the cap', 'x'.repeat(1999)],
    ['single newlines only', Array.from({ length: 300 }, (_, i) => `line ${i} content`).join('\n')],
    ['blank-line separated', Array.from({ length: 100 }, (_, i) => `para ${i}\n\n`).join('')],
    ['one huge line', 'y'.repeat(7000)],
    ['tool lines', Array.from({ length: 150 }, (_, i) => `[tool x] {"i":${i}}`).join('\n')],
    ['mixed', 'a\n\nb\n' + 'c'.repeat(3000) + '\nd\n\ne'],
    ['only newlines', '\n'.repeat(5000)],
    ['cjk', '中文内容测试。'.repeat(800)],
  ]
  for (const [name, text] of cases) {
    const { ok } = lossless(text)
    check(name, ok)
  }
}

console.log('\n== 2. no chunk exceeds the cap ==')
{
  const text = Array.from({ length: 400 }, (_, i) => `line ${i} ` + 'z'.repeat(30)).join('\n')
  const { parts, max } = lossless(text)
  check('respects maxChars', max <= 2000, `max=${max}`)
  check('produced several chunks', parts.length > 1, String(parts.length))
}

console.log('\n== 3. tool-call lines are never cut in half ==')
{
  // This is the regression that prompted the fix: a half `[tool read]` line is
  // the difference between a command and a file's contents.
  const lines = Array.from({ length: 100 }, (_, i) => `[tool pwsh] {"command":"echo ${i}"}`)
  const { parts } = lossless(lines.join('\n'))
  let broken = 0
  for (const p of parts) {
    for (const line of p.split('\n')) {
      if (line && !/^\[tool [^\]]*\] \{.*\}$/.test(line.trim())) broken++
    }
  }
  check('every tool line intact', broken === 0, `${broken} broken`)
  check('more than one chunk', parts.length > 1, String(parts.length))
}

console.log('\n== 4. no chunk lands exactly on the cap by accident ==')
{
  // A chunk that is exactly maxChars long is the signature of a hard slice.
  const text = Array.from({ length: 200 }, (_, i) => `line ${i} with some words in it`).join('\n')
  const { parts } = lossless(text)
  const exact = parts.filter((p) => p.length === 2000).length
  check('no accidental hard slices', exact === 0, `${exact} at exactly 2000`)
}

console.log('\n== 5. boundaries prefer paragraphs, then lines ==')
{
  // With a blank line available near the cap, the cut should use it.
  const para = 'a'.repeat(1500) + '\n\n' + 'b'.repeat(1000)
  const { parts } = lossless(para)
  check('split at the paragraph break', parts.length === 2, String(parts.length))
  check('first part is the first paragraph', parts[0] === 'a'.repeat(1500), `${parts[0].length}`)
}

console.log('\n== 6. a single oversized line still gets sliced ==')
{
  // Minified files and base64 have no boundary. Slicing is the only option and
  // must stay lossless.
  const blob = 'q'.repeat(5500)
  const { parts, ok, max } = lossless(blob)
  check('lossless', ok)
  check('respects the cap', max <= 2000, `max=${max}`)
  check('three pieces', parts.length === 3, String(parts.length))
}

console.log('\n== 7. text under the cap is returned untouched ==')
{
  const t = 'a\n\nb\nc'.repeat(50)
  const parts = splitChunks(t, 2000)
  check('single piece', parts.length === 1, String(parts.length))
  check('identical to input', parts[0] === t)
}

console.log('\n== 8. empty and degenerate input ==')
{
  check('empty string', JSON.stringify(splitChunks('', 2000)) === '[""]')
  check('single char', JSON.stringify(splitChunks('a', 2000)) === '["a"]')
  const nl = splitChunks('\n'.repeat(10), 2000)
  check('newlines preserved', nl.join('') === '\n'.repeat(10))
}

console.log('\n' + '='.repeat(52))
console.log(`通过 ${pass} / 失败 ${fail}`)
process.exit(fail === 0 ? 0 : 1)
