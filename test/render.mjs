/**
 * recall_context detail levels: tool calls are omitted by default, never lost.
 *
 * The risk being tested against is silent omission. If a chunk comes back
 * looking complete but is missing the commands, the caller has no way to know —
 * which is the failure mode this project exists to avoid. So the assertions
 * check three things for every elision: the prose survives, the tool text is
 * gone, and the result *says so*.
 */
import { renderChunk, partitionLines } from '../lib/render.js'

let pass = 0
let fail = 0
function check(name, ok, detail) {
  if (ok) { pass++; console.log(`  ok   ${name}`) }
  else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}

const CHUNK = [
  '旧数据是 21:32–21:44 的残留。现在验证召回。',
  '[tool pwsh] {"command":"$d = \\"$env:USERPROFILE\\\\.dsh\\\\pseudo-context\\"\\nWrite-Host \\"=== 归档验证 ===\\"\\nnode -e \\"const fs=require(\'fs\')...\\""}',
  '结果：归档文件逐行验证通过。',
  '[tool node] {"command":"node analyze-archive.mjs"}',
  '最后确认：448 行，644 KB。',
].join('\n')

console.log('\n== 1. partition separates the two kinds ==')
{
  const { prose, tools } = partitionLines(CHUNK)
  check('two tool lines found', tools.length === 2, String(tools.length))
  check('three prose lines found', prose.length === 3, String(prose.length))
  check('no tool line leaked into prose', prose.every((l) => !l.startsWith('[tool ')))
  check('no prose line leaked into tools', tools.every((l) => l.startsWith('[tool ')))
}

console.log('\n== 2. prose mode drops tool calls and says so ==')
{
  const r = renderChunk(CHUNK, 'prose')
  check('prose survives', r.text.includes('旧数据是 21:32'), r.text.slice(0, 80))
  check('later prose survives', r.text.includes('最后确认：448 行'))
  check('command text is gone', !r.text.includes('$env:USERPROFILE'))
  check('omission is announced', /tool call\(s\)/.test(r.text), r.text)
  check('omission is countable', r.omittedCalls === 2, String(r.omittedCalls))
  check('omitted chars are counted', r.omittedChars > 100, String(r.omittedChars))
  check('marker names the escape hatch', r.text.includes("detail:'full'"), r.text)
  check('shorter than the original', r.text.length < CHUNK.length, `${r.text.length} vs ${CHUNK.length}`)
}

console.log('\n== 3. full mode returns the chunk untouched ==')
{
  const r = renderChunk(CHUNK, 'full')
  check('byte-for-byte identical', r.text === CHUNK)
  check('nothing reported as omitted', r.omittedChars === 0 && r.omittedCalls === 0)
  check('command text present', r.text.includes('$env:USERPROFILE'))
}

console.log('\n== 4. a chunk with no tool calls is never marked ==')
{
  const plain = '用户：这个怎么处理\n助手：改成 B 方案，归档保持完整。'
  const r = renderChunk(plain, 'prose')
  check('returned unchanged', r.text === plain, r.text)
  check('no omission claimed', r.omittedCalls === 0)
  check('no marker appended', !r.text.includes('omitted'))
}

console.log('\n== 5. a chunk that is *only* tool calls stays informative ==')
{
  // The pathological case: eliding everything must not return an empty string,
  // or recall would answer "nothing" when it actually found something.
  const only = '[tool pwsh] {"command":"npm test"}\n[tool pwsh] {"command":"npm run build"}'
  const r = renderChunk(only, 'prose')
  check('result is not empty', r.text.length > 0, JSON.stringify(r.text))
  check('still announces the omission', r.text.includes('tool call(s)'), r.text)
  check('counts both calls', r.omittedCalls === 2, String(r.omittedCalls))
}

console.log('\n== 6. blank-line runs do not survive elision ==')
{
  // Removing tool lines from a command-heavy chunk leaves vertical gaps; those
  // cost tokens and read as noise.
  const gappy = '正文一\n[tool a] {"x":1}\n\n\n正文二\n[tool b] {"y":2}\n\n\n正文三'
  const r = renderChunk(gappy, 'prose')
  check('no triple newline', !/\n{3,}/.test(r.text), JSON.stringify(r.text))
  check('both prose lines kept', r.text.includes('正文一') && r.text.includes('正文三'))
}

console.log('\n== 7. real archive text, not a fixture ==')
{
  // The 45% figure came from real data; confirm the shape matches what this
  // module assumes. A chunk whose tool line spans multiple lines would defeat
  // line-based partitioning, and this is where that would show.
  const real = '现在验证新数据能否端到端召回。\n'
    + '[tool pwsh] {"command":"$d = \\"$env:USERPROFILE\\\\.dsh\\\\pseudo-context\\"\\nWrite-Host \\"=== 清掉孤儿槽位 ===\\""}\n'
    + '清掉 77 条孤儿槽位后重新验证。'
  const { tools } = partitionLines(real)
  check('real-shaped tool line is one line', tools.length === 1, String(tools.length))
  const r = renderChunk(real, 'prose')
  check('real-shaped chunk shrinks', r.text.length < real.length)
  check('real-shaped prose kept', r.text.includes('清掉 77 条孤儿槽位后重新验证'))
}

console.log('\n' + '='.repeat(52))
console.log(`通过 ${pass} / 失败 ${fail}`)
process.exit(fail === 0 ? 0 : 1)
