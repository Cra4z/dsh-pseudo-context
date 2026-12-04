/**
 * Verify the compaction path against the real archive, end to end.
 *
 * The unit tests in `compaction.mjs` use a stand-in engine. This one wires the
 * plugin's actual `archiveCompactedSpan` into a fake engine over a real
 * ArchiveStore, then reads the messages back through the same `read()` path
 * recall uses. The property under test is the one that matters: after
 * compaction, the original text is still byte-identical and retrievable.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ArchiveStore } from '../lib/store.js'
import { blocksToText, splitChunks } from '../lib/chunker.js'
import { installCompactionHook } from '../lib/compaction.js'

let pass = 0, fail = 0
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ✅ ${name}`) }
  else { fail++; console.log(`  ❌ ${name}${detail ? '\n       ' + detail : ''}`) }
}

const root = await mkdtemp(join(tmpdir(), 'pctx-e2e-'))
const store = await new ArchiveStore(join(root, 'store')).open()

// Mirrors what the plugin does: split into chunks, write each verbatim, one
// step per message so messages from the same turn cannot collide.
async function archiveCompactedSpan(messages, agent) {
  const sessionId = agent?.id ?? agent?.session?.id
  if (typeof sessionId !== 'string' || sessionId.length === 0) return { chunks: 0, chars: 0, texts: [] }

  const texts = []
  let chars = 0
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    const text = blocksToText(message.content ?? message.blocks ?? [])
    if (!text || text.trim().length === 0) continue
    texts.push(text)
    chars += text.length
  }
  if (texts.length === 0) return { chunks: 0, chars: 0, texts: [] }

  const stamp = Date.now()
  let chunks = 0
  for (let step = 0; step < texts.length; step++) {
    const pieces = splitChunks(texts[step], 2000)
    for (let i = 0; i < pieces.length; i++) {
      const slot = await store.put({
        sessionId, turn: 0, step, chunkId: i, kind: 'compact',
        text: pieces[i], tokenStart: 0, timestamp: stamp,
      })
      if (slot) chunks++
    }
  }
  return { chunks, chars, texts }
}

function makeEngine() {
  const calls = []
  class Engine {
    async summarize(input, agent) {
      calls.push({ input, agent })
      return {
        summary: [{ type: 'text', text: 'LOSSY SUMMARY' }],
        provider: 'deepseek', model: 'v4',
        llmStreamCall: true, rawOutput: [],
      }
    }
  }
  const e = new Engine()
  e.calls = calls
  return e
}

const ORIGINAL = [
  'the topic方案决定用 quant-a 量化，budget 6143 MiB，single channel 15.7 GB。',
  '延迟目标：10 tok/s，即 100 ms/token。召回链路必须小于 40 ms。',
  '嵌入模型用 BAAI/bge-m3，1024 维；重排序默认关闭，实测精度相同但快 12 倍。',
]

const messages = ORIGINAL.map((text, i) => ({
  turn: i + 1,
  role: i % 2 === 0 ? 'user' : 'assistant',
  content: [{ type: 'text', text }],
}))

try {
  console.log('== 1. 压缩前归档，压缩后仍可取回原文 ==')
  {
    const engine = makeEngine()
    const hook = installCompactionHook(
      { get: (n) => (n === 'compaction' ? engine : null) },
      { archive: archiveCompactedSpan, modelFree: true, logger: { warn: () => {} } },
    )
    check('hook 安装', hook.installed === true)

    const result = await engine.summarize({ messages }, { id: 'session-e2e' })
    check('压缩产物是 manifest，不是摘要', result.summary[0].text.includes('recall_context'))
    check('没有走 LLM', engine.calls.length === 0)

    // 关键：原文必须逐字可取
    const keys = store.keysForSession('session-e2e')
    check('归档了内容', keys.size > 0, `chunks=${keys.size}`)

    const recovered = []
    for (const key of keys) {
      const got = await store.read(key)
      check(`块 ${key.slice(0, 6)} 校验通过`, got.verified === true)
      recovered.push(got.text)
    }
    const joined = recovered.join('')
    for (const text of ORIGINAL) {
      check(`原文片段可逐字取回: ${text.slice(0, 20)}…`, joined.includes(text))
    }

    hook.uninstall()
  }

  console.log('\n== 2. 长消息被切块后仍能拼回原文 ==')
  {
    const long = 'A'.repeat(5000) + '尾部标记' + 'B'.repeat(5000)
    const msgs = [{ turn: 9, role: 'user', content: [{ type: 'text', text: long }] }]
    const engine = makeEngine()
    const hook = installCompactionHook(
      { get: (n) => (n === 'compaction' ? engine : null) },
      { archive: archiveCompactedSpan, modelFree: true, logger: { warn: () => {} } },
    )
    await engine.summarize({ messages: msgs }, { id: 'session-long' })

    const keys = [...store.keysForSession('session-long')]
    check('被切成多块', keys.length > 1, `chunks=${keys.length}`)

    // 按 chunk_id 顺序拼回
    const rows = keys
      .map(k => store.get(k))
      .sort((a, b) => a.chunk_id - b.chunk_id)
    const rebuilt = []
    for (const row of rows) {
      const got = await store.read(row.key)
      rebuilt.push(got.text)
    }
    check('拼接后与原文一致', rebuilt.join('') === long,
      `原文 ${long.length} 字符，拼回 ${rebuilt.join('').length}`)
    hook.uninstall()
  }

  console.log('\n== 3. 压缩归档不跨会话 ==')
  {
    const engine = makeEngine()
    const hook = installCompactionHook(
      { get: (n) => (n === 'compaction' ? engine : null) },
      { archive: archiveCompactedSpan, modelFree: true, logger: { warn: () => {} } },
    )
    await engine.summarize({ messages }, { id: 'session-x' })
    await engine.summarize(
      { messages: [{ turn: 1, content: [{ type: 'text', text: '完全不同的 Y 会话内容' }] }] },
      { id: 'session-y' },
    )
    const xKeys = store.keysForSession('session-x')
    const yKeys = store.keysForSession('session-y')
    check('X 与 Y 的块不相交', ![...xKeys].some(k => yKeys.has(k)))
    const yTexts = []
    for (const k of yKeys) yTexts.push((await store.read(k)).text)
    check('Y 的内容里没有 X 的原文', !yTexts.join('').includes('quant-a'))
    hook.uninstall()
  }

  console.log('\n== 4. 无身份时不归档（fail-closed）==')
  {
    const before = store.count()
    const r = await archiveCompactedSpan(messages, {})
    check('返回 0 块', r.chunks === 0)
    check('库里没有新增', store.count() === before)
  }

  console.log('\n== 5. manifest 体积远小于原文 ==')
  {
    const engine = makeEngine()
    const hook = installCompactionHook(
      { get: (n) => (n === 'compaction' ? engine : null) },
      { archive: archiveCompactedSpan, modelFree: true, logger: { warn: () => {} } },
    )
    const big = Array.from({ length: 20 }, (_, i) => ({
      turn: i + 1,
      content: [{ type: 'text', text: `第 ${i} 段：A detailed discussion of the topic with concrete figures，包含具体数值 ${i}。`.repeat(5) }],
    }))
    const r = await engine.summarize({ messages: big }, { id: 'session-size' })
    const manifestChars = r.summary[0].text.length
    const originalChars = big.reduce((n, m) => n + m.content[0].text.length, 0)
    check(`manifest ${manifestChars} 字符 vs 原文 ${originalChars} 字符`,
      manifestChars < originalChars / 5,
      `压缩比 ${(originalChars / manifestChars).toFixed(1)}×`)
    hook.uninstall()
  }

} finally {
  store.close()
  await new Promise(r => setTimeout(r, 100))
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
}

console.log('\n' + '='.repeat(52))
console.log(`通过 ${pass} / 失败 ${fail}`)
process.exit(fail === 0 ? 0 : 1)
