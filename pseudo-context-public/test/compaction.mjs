/**
 * Compaction hijack tests.
 *
 * Two properties matter and they pull in opposite directions:
 *
 *  - when the archive succeeds, compaction must produce a manifest instead of
 *    a lossy summary, with no LLM call;
 *  - when anything about the archive fails, compaction must fall back to the
 *    untouched backend, because wedging the ability to condense would break
 *    the session — a far worse outcome than a lossy summary.
 */

import { buildManifest, topicLabels, installCompactionHook } from '../lib/compaction.js'

let pass = 0, fail = 0
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ✅ ${name}`) }
  else { fail++; console.log(`  ❌ ${name}${detail ? '\n       ' + detail : ''}`) }
}

/** A stand-in for BasicCompactionEngine, shaped the way the real one is. */
function makeEngine() {
  const calls = []
  class Engine {
    async summarize(input, agent, signal) {
      calls.push({ input, agent, signal })
      return {
        summary: [{ type: 'text', text: 'LOSSY SUMMARY' }],
        provider: 'deepseek',
        model: 'deepseek-v4',
        llmStreamCall: true,
        rawOutput: [{ type: 'text', text: 'LOSSY SUMMARY' }],
      }
    }
  }
  const engine = new Engine()
  engine.calls = calls
  return engine
}

function makeCtx(engine) {
  return { get: (name) => (name === 'compaction' ? engine : null) }
}

const messages = [
  { turn: 3, role: 'user', content: [{ type: 'text', text: 'Project Alpha: the cache uses quant-a, budget 6GB.' }] },
  { turn: 4, role: 'assistant', content: [{ type: 'text', text: 'Project Alpha: latency target 100 ms/token, recall under 40 ms.' }] },
]

console.log('== 1. manifest 内容 ==')
{
  const m = buildManifest({ turnFrom: 3, turnTo: 4, chunks: 2, chars: 120, topics: [{ label: 'topic · detail', turns: [] }] })
  check('声明了轮次范围', m.includes('Turns 3–4'))
  check('声明了块数与字符数', m.includes('2 chunk(s)') && m.includes('120 characters'))
  check('说明无损可检索', m.includes('archived verbatim'))
  check('指示调用 recall_context', m.includes('recall_context'))
  check('含 topic 索引', m.includes('Topic index') && m.includes('topic'))

  // Without a sessionId the head must still read correctly — an omitted id is
  // a fallback path, not a broken sentence.
  check('无 sessionId 时句子仍通顺', m.startsWith('[pseudo-context] Turns 3–4 were condensed.'))

  // Retrieval guidance. A condensed session cannot tell a real gap from a
  // scroll-off, so the manifest is the one place it can be told to rephrase
  // instead of concluding the text is gone.
  check('含检索指引', m.includes('How to search it:'))
  check('指引说明低分是措辞问题', m.includes('means the wording missed, not that the text is gone'))
  check('指引要求换措辞重查', m.includes('Rephrase with the'))
  check('无向量时说明是词法匹配', m.includes('lexical (keyword-based)'))
}

console.log('\n== 1b. manifest 带会话身份 ==')
{
  const id = 'session-abc123-def456'
  const m = buildManifest({
    turnFrom: 1, turnTo: 7, chunks: 9, chars: 500,
    topics: [], sessionId: id,
  })
  check('头部含 sessionId', m.includes(id), m.split('\n')[0])
  check('头部仍声明轮次', m.includes('Turns 1–7'))
  check('声明这是本会话', m.includes('of session'))

  // The claim the manifest makes has to be true: it must not imply the archive
  // spans other conversations, because recall cannot reach them.
  check('说明只含本会话', m.includes('of THIS conversation'))
  check('说明不含别的会话', m.includes('Nothing else'))

  const withSemantic = buildManifest({
    turnFrom: 1, turnTo: 7, chunks: 9, chars: 500, topics: [], sessionId: id, semantic: true,
  })
  check('有向量时说明双路', withSemantic.includes('lexical and semantic matching are active'))
  check('有向量时不再说纯词法', !withSemantic.includes('lexical (keyword-based)'))

  const withoutSemantic = buildManifest({
    turnFrom: 1, turnTo: 7, chunks: 9, chars: 500, topics: [], sessionId: id, semantic: false,
  })
  check('无向量时说明纯词法', withoutSemantic.includes('lexical (keyword-based)'))
}

console.log('\n== 2. topicLabels ==')
{
  const labels = topicLabels([
    'cache eviction 方案 quant-a 量化',
    'cache eviction 延迟 100ms',
    'cache eviction budget 6GB',
  ])
  check('提取到重复出现的词', labels.length > 0, JSON.stringify(labels))
  check('含 cache', labels.some(l => l.toLowerCase().includes('cache')), JSON.stringify(labels))
  check('过滤了停用词', !labels.includes('的') && !labels.includes('the'))
  check('空输入返回空数组', topicLabels([]).length === 0)
  check('全停用词返回空', topicLabels(['的 的 的', 'the the']).length === 0)
}

console.log('\n== 3. 成功归档时替换为 manifest，不调用 LLM ==')
{
  const engine = makeEngine()
  const ctx = makeCtx(engine)
  let archivedMessages = null
  const hook = installCompactionHook(ctx, {
    archive: async (msgs) => {
      archivedMessages = msgs
      // The real archiver reports the turn range it saw; `turn` is an event
      // field, so it cannot be read off the messages themselves.
      return { chunks: 2, chars: 120, texts: ['the topic', 'the topic 延迟'], turnFrom: 3, turnTo: 4 }
    },
    modelFree: true,
  })
  check('hook 安装成功', hook.installed === true, hook.reason)

  const result = await engine.summarize({ messages }, { id: 'session-1' })
  check('归档收到了原始消息', archivedMessages === messages)
  check('没有调用原 LLM summarizer', engine.calls.length === 0, `被调用 ${engine.calls.length} 次`)
  check('返回 provider=pseudo-context', result.provider === 'pseudo-context')
  check('返回 model=archive-manifest', result.model === 'archive-manifest')
  check('没有 llmStreamCall 标记', result.llmStreamCall === undefined)
  check('summary 是 manifest 文本', result.summary[0].text.includes('recall_context'))
  check('manifest 提到了轮次', result.summary[0].text.includes('Turns 3–4'))

  hook.uninstall()
  const after = await engine.summarize({ messages }, { id: 'session-1' })
  check('uninstall 后恢复原行为', after.provider === 'deepseek' && engine.calls.length === 1)
}

console.log('\n== 4. 归档失败时回退到原 summarizer ==')
{
  const engine = makeEngine()
  const ctx = makeCtx(engine)
  const hook = installCompactionHook(ctx, {
    archive: async () => { throw new Error('disk full') },
    modelFree: true,
    logger: { warn: () => {} },
  })
  const result = await engine.summarize({ messages }, { id: 's' })
  check('归档失败时压缩仍然成功', result.provider === 'deepseek')
  check('回退时调用了原 summarizer', engine.calls.length === 1)
  check('压缩没有被破坏', result.summary[0].text === 'LOSSY SUMMARY')
  hook.uninstall()
}

console.log('\n== 5. 归档为空时回退（manifest 不能指向空）==')
{
  const engine = makeEngine()
  const hook = installCompactionHook(makeCtx(engine), {
    archive: async () => ({ chunks: 0, chars: 0, texts: [] }),
    modelFree: true,
  })
  const result = await engine.summarize({ messages }, { id: 's' })
  check('0 块时回退到原 summarizer', engine.calls.length === 1 && result.provider === 'deepseek')
  hook.uninstall()
}

console.log('\n== 6. 没有 session 身份时回退（不猜）==')
{
  const engine = makeEngine()
  const hook = installCompactionHook(makeCtx(engine), {
    archive: async () => ({ chunks: 2, chars: 100, texts: ['x'] }),
    modelFree: true,
  })
  const result = await engine.summarize({ messages }, {})
  check('无身份时回退', engine.calls.length === 1 && result.provider === 'deepseek')
  hook.uninstall()
}

console.log('\n== 7. 没有压缩后端时不安装，也不抛 ==')
{
  let threw = false
  let hook
  try {
    hook = installCompactionHook({ get: () => null }, { archive: async () => ({}), modelFree: true })
  } catch { threw = true }
  check('不抛异常', !threw)
  check('installed=false', hook.installed === false)
  check('给出了原因', typeof hook.reason === 'string' && hook.reason.length > 0)
  check('uninstall 是空操作且不抛', (() => { try { hook.uninstall(); return true } catch { return false } })())
}

console.log('\n== 8. 重复安装是幂等的 ==')
{
  const engine = makeEngine()
  const ctx = makeCtx(engine)
  const h1 = installCompactionHook(ctx, { archive: async () => ({ chunks: 1, chars: 10, texts: ['a'] }), modelFree: true })
  const h2 = installCompactionHook(ctx, { archive: async () => ({ chunks: 1, chars: 10, texts: ['a'] }), modelFree: true })
  check('第一次 installed=true', h1.installed === true)
  check('第二次 installed=false', h2.installed === false)
  check('第二次说明已安装', h2.reason === 'already hooked')

  const r = await engine.summarize({ messages }, { id: 's' })
  check('仍然只替换一次（没有双重包装）', r.provider === 'pseudo-context')
  h1.uninstall()
}

console.log('\n== 9. modelFree=false 时归档但仍走原摘要 ==')
{
  const engine = makeEngine()
  let archived = false
  const hook = installCompactionHook(makeCtx(engine), {
    archive: async () => { archived = true; return { chunks: 2, chars: 100, texts: ['a'] } },
    modelFree: false,
  })
  const r = await engine.summarize({ messages }, { id: 's' })
  check('仍然归档', archived === true)
  check('但仍生成原摘要', r.provider === 'deepseek' && engine.calls.length === 1)
  hook.uninstall()
}

console.log('\n== 10. 畸形输入不抛 ==')
{
  const engine = makeEngine()
  const hook = installCompactionHook(makeCtx(engine), {
    archive: async () => ({ chunks: 1, chars: 1, texts: [] }),
    modelFree: true,
  })
  let threw = false
  try {
    await engine.summarize({}, { id: 's' })
    await engine.summarize({ messages: [] }, { id: 's' })
    await engine.summarize({ messages: [null, {}, { turn: 'x' }] }, { id: 's' })
  } catch (e) { threw = true; console.log('     ' + e.message) }
  check('缺 messages / null 项 / 非数字 turn 都不抛', !threw)
  hook.uninstall()
}

console.log('\n' + '='.repeat(52))
console.log(`通过 ${pass} / 失败 ${fail}`)
process.exit(fail === 0 ? 0 : 1)
