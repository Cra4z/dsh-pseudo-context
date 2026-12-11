/**
 * Machinery filtering: harness instructions must never reach the archive.
 *
 * The measured cost of getting this wrong, on one real session: 56,972 of
 * 77,391 archived characters (73.6%) were system prompts, injected reminders,
 * compaction summaries and a spilled `glob` listing. Recall would return a
 * 2,000-character slice of a directory tree where the user asked about a
 * decision.
 *
 * The harder half is not dropping machinery — it is *not* dropping a real
 * question that arrived in the same message as a reminder. That is what most of
 * these assertions are about.
 */
import { blocksToText, isMachinery } from '../lib/chunker.js'

let pass = 0
let fail = 0
function check(name, ok, detail) {
  if (ok) { pass++; console.log(`  ok   ${name}`) }
  else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}

console.log('\n== 1. each kind of machinery is recognised ==')
{
  const cases = [
    ['agent instructions', 'You are an AI agent powered by DeepSeek Harness.'],
    ['coding agent variant', 'You are a coding agent powered by the glm-5.3-flash model.'],
    ['injected reminder', '<system-reminder>\nThe available skill catalog changed.'],
    ['reminder without newline', '<system-reminder> catalog'],
    ['timestamp', 'Time sampled while preparing turn 1, step 1: 2026-12-04T20:33'],
    ['checkpoint replay', 'This is an automatically generated checkpoint condensing an earlier span'],
    ['spilled path', '<path>/tmp/dsh-spill-4beJ/session-a3148</path>'],
  ]
  for (const [name, text] of cases) check(name, isMachinery(text) === true, text.slice(0, 40))
}

console.log('\n== 2. real conversation is kept ==')
{
  const cases = [
    ['chinese question', '我觉得我们需要研究一下下一版'],
    ['chinese answer', '助手：这个问题问对了人。'],
    ['english question', 'Why did the recall return nothing?'],
    ['short greeting', '你好'],
    ['starts with the word You', 'You should check the archive first.'],
    ['mentions system-reminder mid-text', '那个 <system-reminder> 是怎么注入的？'],
  ]
  for (const [name, text] of cases) check(name, isMachinery(text) === false, text.slice(0, 40))
}

console.log('\n== 3. empty and whitespace are machinery ==')
{
  check('empty string', isMachinery('') === true)
  check('whitespace only', isMachinery('   \n\t ') === true)
  check('null', isMachinery(null) === true)
  check('undefined', isMachinery(undefined) === true)
}

console.log('\n== 4. leading whitespace does not defeat the match ==')
{
  check('indented prompt', isMachinery('  \n  You are an AI agent powered by X') === true)
  check('indented reminder', isMachinery('\n\n<system-reminder>hi') === true)
}

console.log('\n== 5. a reminder does not take the question with it ==')
{
  // This is the regression that matters: the old filter tested the joined
  // string's prefix, so a reminder block followed by a real question was
  // dropped whole.
  const blocks = [
    { type: 'text', text: '<system-reminder>\nskill catalog changed' },
    { type: 'text', text: '这个压缩方案可行吗？' },
  ]
  const out = blocksToText(blocks)
  check('question survives', out === '这个压缩方案可行吗？', JSON.stringify(out))
  check('reminder is gone', !out.includes('system-reminder'))
}

console.log('\n== 6. a question followed by a reminder also survives ==')
{
  const blocks = [
    { type: 'text', text: '先看看归档有没有写进去' },
    { type: 'text', text: '<system-reminder>\nsomething injected' },
  ]
  const out = blocksToText(blocks)
  check('question survives', out === '先看看归档有没有写进去', JSON.stringify(out))
}

console.log('\n== 7. tool calls are still archived (they are not machinery) ==')
{
  // The whole point of `detail: 'full'` is that commands remain recoverable, so
  // the filter must not touch them.
  const blocks = [
    { type: 'text', text: '先查一下' },
    { type: 'tool-call', name: 'pwsh', arguments: { command: 'npm test' } },
  ]
  const out = blocksToText(blocks)
  check('prose kept', out.includes('先查一下'))
  check('tool call kept', out.includes('[tool pwsh]'), out)
  check('arguments kept', out.includes('npm test'))
}

console.log('\n== 8. spilled tool output is dropped, its call is not ==')
{
  // The 12,306 characters of `glob` results came back through a tool_result
  // block. Dropping the output is right — rerunning the command reproduces it —
  // but the fact that the command ran must stay.
  const blocks = [
    { type: 'tool-call', name: 'glob', arguments: { pattern: '*' } },
    { type: 'tool_result', content: [{ type: 'text', text: '<path>C:\\Temp\\dsh-spill-x' }] },
  ]
  const out = blocksToText(blocks)
  check('tool call survives', out.includes('[tool glob]'), out)
  check('spilled output dropped', !out.includes('dsh-spill-x'), out)
}

console.log('\n== 9. ordinary tool output is kept ==')
{
  // Only machinery-shaped output is dropped. A short result is real content.
  const blocks = [
    { type: 'tool_result', content: [{ type: 'text', text: '464 pass, 0 fail' }] },
  ]
  const out = blocksToText(blocks)
  check('short result kept', out.includes('[result]') && out.includes('464 pass'), out)
}

console.log('\n== 10. mixed turn keeps only what the user said ==')
{
  const blocks = [
    { type: 'text', text: 'You are an AI agent powered by DeepSeek Harness.' },
    { type: 'text', text: '<system-reminder>\ncontext injected' },
    { type: 'text', text: '我在 session-xxx 里触发了一次压缩' },
    { type: 'tool-call', name: 'read', arguments: { file_path: 'a.txt' } },
  ]
  const out = blocksToText(blocks)
  check('real question kept', out.includes('我在 session-xxx 里触发了一次压缩'), out)
  check('tool call kept', out.includes('[tool read]'))
  check('system prompt gone', !out.includes('You are an AI agent'))
  check('reminder gone', !out.includes('system-reminder'))
}

console.log('\n== 11. source code is never mistaken for a path listing ==')
{
  // The regression that cost 17 chunks: an early `looksLikeListing` treated any
  // `a\b` pair as a path, and source code is full of backslashes.
  const cases = [
    ['json fragment', '\\dsh-plugin\\\\pseudo-context\\\\index.js","limit":60,"offset":46}\n[tool read] {"file_path":"C:\\\\a\\\\b.js"}'],
    ['code with braces', 'if (cur && cur.length + para.length + 2 > maxChars) {\n  out.push(cur)\n  cur = para\n}'],
    ['powershell command', 'r\\\\.mjs\\" } | Sort-Object Name | ForEach-Object { $out = & node $_.FullName 2>&1'],
    ['js return', 's\\n  return engine\\n}\\n\\n// PseudoContextEngine extends the real Basic'],
  ]
  for (const [name, text] of cases) check(name, isMachinery(text) === false, text.slice(0, 50))
}

console.log('\n== 12. a real directory dump is still dropped ==')
{
  // The other half: tightening the rule must not let the 12,306-character glob
  // spill back in.
  const listing = [
    'pavise_re\\ilspy\\Newtonsoft.Json.dll',
    'pavise_re\\ilspy\\System.Security.Cryptography.ProtectedData.dll',
    'pavise_re\\ilspy\\Iced.dll',
    'pavise_re\\ilspy\\K4os.Compression.LZ4.dll',
    'pavise_re\\ilspy\\Mono.Cecil.dll',
  ].join('\n')
  check('plain listing dropped', isMachinery(listing) === true)

  const numbered = [
    '45: pavise_re\\ilspy\\Xaml.Behaviors.Interactions.Events.dll',
    '46: pavise_re\\ilspy\\Xaml.Behaviors.Interactions.Responsive.dll',
    '47: pavise_re\\ilspy\\Xaml.Behaviors.Interactivity.dll',
    '48: pavise_re\\ilspy\\Xaml.Behaviors.dll',
  ].join('\n')
  check('numbered listing dropped', isMachinery(numbered) === true)
}

console.log('\n== 13. a short list of paths is not a dump ==')
{
  // Below the line threshold the shape test does not fire, so a message that
  // mentions two files stays.
  const two = '看一下 C:\\a\\b.js 和 C:\\a\\c.js 这两个文件'
  check('prose with paths kept', isMachinery(two) === false, two)
}

console.log('\n== 14. instructions plus a real question keeps the question ==')
{
  // A turn can open with the system prompt and still carry a question. Dropping
  // the whole message here would lose the user's words.
  const blocks = [
    { type: 'text', text: 'You are an AI agent powered by DeepSeek Harness.' },
    { type: 'text', text: '我在 session-xxx 里触发了一次压缩' },
  ]
  const out = blocksToText(blocks)
  check('question survives', out.includes('我在 session-xxx 里触发了一次压缩'), out)
  check('instructions gone', !out.includes('You are an AI agent'))
}

console.log('\n== 15. instructions alone are dropped whole ==')
{
  // The measured case: four sibling blocks that are all instructions, only the
  // first matching a prefix rule.
  const blocks = [
    { type: 'text', text: 'You are an AI agent powered by DeepSeek Harness.' },
    { type: 'text', text: 'Track every background job id you start.' },
    { type: 'text', text: 'Start independent delegations with subagent.' },
    { type: 'text', text: 'The runtime context names the checkout.' },
  ]
  const out = blocksToText(blocks)
  check('all four dropped', out === '', JSON.stringify(out))
}

console.log('\n' + '='.repeat(52))
console.log(`通过 ${pass} / 失败 ${fail}`)
process.exit(fail === 0 ? 0 : 1)
