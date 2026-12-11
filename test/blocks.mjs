/**
 * Verify content-block flattening against the block types DSH actually records.
 * Discovered by scanning real session logs: text, reasoning, tool-call, image.
 */

import { blocksToText, collectTurn, splitChunks } from '../lib/chunker.js'

let pass = 0, fail = 0
function check(name, got, want) {
  const ok = got === want
  if (ok) { pass++; console.log(`  ✅ ${name}`) }
  else { fail++; console.log(`  ❌ ${name}\n       got:  ${JSON.stringify(got)}\n       want: ${JSON.stringify(want)}`) }
}

console.log('== 真实块类型 ==')
check('text', blocksToText([{ type: 'text', text: 'hello' }]), 'hello')
check('reasoning 被排除',
  blocksToText([{ type: 'reasoning', text: 'thinking...' }, { type: 'text', text: 'answer' }]),
  'answer')
check('tool-call 的 arguments 是 JSON 字符串',
  blocksToText([{ type: 'tool-call', name: 'bash', arguments: '{"cmd":"ls"}' }]),
  '[tool bash] {"cmd":"ls"}')
check('tool-call 的 arguments 是对象',
  blocksToText([{ type: 'tool-call', name: 'bash', arguments: { cmd: 'ls' } }]),
  '[tool bash] {"cmd":"ls"}')
check('image', blocksToText([{ type: 'image' }]), '[image]')
check('空数组', blocksToText([]), '')
check('未知类型不丢', blocksToText([{ type: 'future', x: 1 }]), '{"type":"future","x":1}')
check('多个 text 拼接',
  blocksToText([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]),
  'a\nb')

console.log('\n== 防止双重编码 ==')
const escaped = blocksToText([{ type: 'tool-call', name: 'w', arguments: '{"p":"C:\\\\x"}' }])
check('反斜杠不被二次转义', escaped, '[tool w] {"p":"C:\\\\x"}')
check('不含 \\\\\\\\ 三重转义', escaped.includes('\\\\\\\\'), false)

console.log('\n== collectTurn ==')
const fakeSession = {
  snapshotEvents: () => [
    { type: 'user/message', data: { turn: 1, content: [{ type: 'text', text: '问题一' }] } },
    { type: 'assistant/message', data: { turn: 1, message: { content: [
      { type: 'reasoning', text: '让我想想' },
      { type: 'text', text: '答案一' },
    ] } } },
    { type: 'user/message', data: { turn: 2, content: [{ type: 'text', text: '问题二' }] } },
    { type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: '答案二' }] } } },
  ],
}

const t1 = await collectTurn(fakeSession, 1)
check('turn1 用户部分', t1.userText, '问题一')
check('turn1 助手部分', t1.assistantText, '答案一')
check('turn1 完整文本', t1.text, '用户：问题一\n助手：答案一')
check('turn1 不含 reasoning', t1.text.includes('让我想想'), false)
check('turn1 不含 turn2', t1.text.includes('问题二'), false)

const t2 = await collectTurn(fakeSession, 2)
check('turn2 只取自己', t2.text, '用户：问题二\n助手：答案二')

check('不存在的 turn 返回 null', await collectTurn(fakeSession, 99), null)

console.log('\n== system-reminder 被过滤 ==')
const withReminder = {
  snapshotEvents: () => [
    { type: 'user/message', data: { turn: 1, content: [{ type: 'text', text: '<system-reminder>harness noise</system-reminder>' }] } },
    { type: 'user/message', data: { turn: 1, content: [{ type: 'text', text: '真正的问题' }] } },
    { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '答案' }] } } },
  ],
}
const tr = await collectTurn(withReminder, 1)
check('reminder 不进入归档', tr.userText, '真正的问题')

console.log('\n== 分块 ==')
const long = Array.from({ length: 20 }, (_, i) => `段落${i} ` + 'x'.repeat(120)).join('\n\n')
const pieces = splitChunks(long, 600)
check('长文本被切开', pieces.length > 1, true)
// join(''), not join('\n\n'): splitChunks slices and never consumes a
  // separator, so the pieces concatenate byte-for-byte. The old assertion
  // assumed separators were eaten, which hid a 2-byte loss.
  check('切分不丢内容', pieces.join(''), long)

console.log('\n' + '='.repeat(50))
console.log(`通过 ${pass} / 失败 ${fail}`)
process.exit(fail === 0 ? 0 : 1)
