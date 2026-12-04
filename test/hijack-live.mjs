/**
 * Does the compaction hook actually attach to the live engine?
 *
 * The plugin logs "compaction hook not installed" when it cannot patch the
 * backend. That warning is swallowed by the host's logger, so the only
 * reliable check is to look at the engine the way the plugin does and see
 * whether the patch landed.
 *
 * This runs standalone: it builds a stand-in engine shaped exactly like
 * BasicCompactionEngine (a prototype method, called through `this`), then
 * verifies the same patch strategy the plugin uses actually intercepts it.
 */

import { installCompactionHook } from '../lib/compaction.js'

let pass = 0, fail = 0
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ✅ ${name}`) }
  else { fail++; console.log(`  ❌ ${name}${detail ? '\n       ' + detail : ''}`) }
}

// Exactly the shape of BasicCompactionEngine: `summarize` lives on the
// prototype, and the engine calls it through `this`.
class FakeEngine {
  constructor() { this.calls = 0 }
  async summarize(input, agent) {
    this.calls++
    return { summary: [{ type: 'text', text: 'LOSSY' }], provider: 'deepseek', model: 'v4' }
  }
  async compactIfNeeded(agent) {
    // The real backend calls `this.summarize(...)` from here.
    return this.summarize({ messages: [] }, agent)
  }
}

console.log('== 1. 钩子能否遮蔽原型方法 ==')
{
  const engine = new FakeEngine()
  const proto = Object.getPrototypeOf(engine)
  check('summarize 在原型上（不是自有属性）',
    typeof proto.summarize === 'function' && !Object.hasOwn(engine, 'summarize'))

  const hook = installCompactionHook(
    { get: n => (n === 'compaction' ? engine : null) },
    { archive: async () => ({ chunks: 2, chars: 100, texts: ['the topic'] }), modelFree: true },
  )
  check('installed=true', hook.installed === true, hook.reason)
  check('现在有了自有属性', Object.hasOwn(engine, 'summarize'))
  check('原型未被修改（其他实例不受影响）',
    typeof proto.summarize === 'function' && !Object.hasOwn(proto, '__pseudoContextHooked'))

  const r = await engine.summarize({ messages: [{ turn: 1 }] }, { id: 's' })
  check('调用被拦截，返回 manifest', r.provider === 'pseudo-context', JSON.stringify(r.provider))
  check('原 summarizer 未被调用', engine.calls === 0)
}

console.log('\n== 2. 通过 compactIfNeeded 间接调用也能拦截 ==')
{
  const engine = new FakeEngine()
  const hook = installCompactionHook(
    { get: n => (n === 'compaction' ? engine : null) },
    { archive: async () => ({ chunks: 1, chars: 10, texts: ['x'] }), modelFree: true },
  )
  // 关键：真实后端从 compactIfNeeded 里用 this.summarize 调，必须同样被拦截
  const r = await engine.compactIfNeeded({ id: 's' })
  check('this.summarize 调用被拦截', r.provider === 'pseudo-context', JSON.stringify(r.provider))
  check('原 summarizer 未被调用', engine.calls === 0)
  hook.uninstall()
}

console.log('\n== 3. uninstall 后原型恢复 ==')
{
  const engine = new FakeEngine()
  const hook = installCompactionHook(
    { get: n => (n === 'compaction' ? engine : null) },
    { archive: async () => ({ chunks: 1, chars: 10, texts: ['x'] }), modelFree: true },
  )
  hook.uninstall()
  check('自有属性已删除', !Object.hasOwn(engine, 'summarize'))
  const r = await engine.summarize({ messages: [] }, { id: 's' })
  check('恢复原型行为', r.provider === 'deepseek' && engine.calls === 1)
}

console.log('\n== 4. 多个引擎实例互不干扰 ==')
{
  const a = new FakeEngine()
  const b = new FakeEngine()
  const hookA = installCompactionHook(
    { get: n => (n === 'compaction' ? a : null) },
    { archive: async () => ({ chunks: 1, chars: 10, texts: ['x'] }), modelFree: true },
  )
  check('A 被拦截', (await a.summarize({}, { id: 's' })).provider === 'pseudo-context')
  check('B 未受影响', (await b.summarize({}, { id: 's' })).provider === 'deepseek')
  hookA.uninstall()
}

console.log('\n== 5. 与真实后端的接口形状对照 ==')
{
  // BasicCompactionEngine 的签名：summarize(input, agent, signal)
  const engine = new FakeEngine()
  let sawSignal = null
  const hook = installCompactionHook(
    { get: n => (n === 'compaction' ? engine : null) },
    { archive: async () => ({ chunks: 1, chars: 10, texts: ['x'] }), modelFree: true },
  )
  const ac = new AbortController()
  // modelFree 路径下不应消费 signal，但要确认不因多传参数而崩
  const r = await engine.summarize({ messages: [] }, { id: 's' }, ac.signal)
  check('三参数调用不抛', r.provider === 'pseudo-context')
  hook.uninstall()
}

console.log('\n== 6. 后端没有 summarize 时不装（如实报告）==')
{
  const bare = {}
  const hook = installCompactionHook(
    { get: n => (n === 'compaction' ? bare : null) },
    { archive: async () => ({ chunks: 1, chars: 10, texts: ['x'] }), modelFree: true },
  )
  check('installed=false', hook.installed === false)
  check('说明了原因', hook.reason === 'no compaction backend mounted', hook.reason)
  check('没有污染对象', !Object.hasOwn(bare, 'summarize'))
}

console.log('\n== 7. 每次回退都必须留痕并说明原因 ==')
{
  // 本次线上事故的根因：钩子装上了、也确实被调用了，但归档产出 0 块，
  // 于是静默回退到原 summarizer。日志被宿主吞掉，外部看起来就像"钩子没生效"。
  // 这一组保证任何回退都会在 record 里留下明确理由。
  const cases = [
    ['modelFree 关闭', { modelFree: false, archive: async () => ({ chunks: 3, chars: 9, texts: ['a'] }) }, 'modelFreeCompaction disabled'],
    ['归档抛异常', { modelFree: true, archive: async () => { throw new Error('disk full') } }, 'archive threw: disk full'],
    ['归档 0 块', { modelFree: true, archive: async () => ({ chunks: 0, chars: 0, texts: [] }) }, 'archive produced no chunks'],
  ]
  for (const [label, deps, expected] of cases) {
    const engine = new FakeEngine()
    const seen = []
    const hook = installCompactionHook(
      { get: n => (n === 'compaction' ? engine : null) },
      { ...deps, record: e => seen.push(e) },
    )
    const r = await engine.summarize({ messages: [{ turn: 1 }] }, { id: 's' })
    // 安装时会先记一条 `patched-all`；决策记录要按 decision 找。
    const fallbackRecords = seen.filter(e => e.decision !== 'patched-all')
    check(`${label}：回退到原 summarizer`, r.provider === 'deepseek', r.provider)
    check(`${label}：留下了记录`, fallbackRecords.length === 1, String(fallbackRecords.length))
    check(`${label}：理由正确`, fallbackRecords[0]?.decision === 'fallback' && fallbackRecords[0]?.reason === expected,
      JSON.stringify(fallbackRecords[0]))
    hook.uninstall()
  }

  // 无 session 身份也必须回退，否则会写进别人的归档
  const engine = new FakeEngine()
  const seen = []
  const hook = installCompactionHook(
    { get: n => (n === 'compaction' ? engine : null) },
    { modelFree: true, archive: async () => ({ chunks: 1, chars: 5, texts: ['a'] }), record: e => seen.push(e) },
  )
  const r = await engine.summarize({ messages: [] }, {})
  check('无身份：回退', r.provider === 'deepseek')
  const noId = seen.find(e => e.decision === 'fallback')
  check('无身份：理由正确', noId?.reason === 'no session identity on agent', JSON.stringify(noId))
  hook.uninstall()
}

console.log('\n== 8. 成功劫持也要留痕 ==')
{
  const engine = new FakeEngine()
  const seen = []
  const hook = installCompactionHook(
    { get: n => (n === 'compaction' ? engine : null) },
    { modelFree: true, archive: async () => ({ chunks: 4, chars: 500, texts: ['the topic', 'latency'] }), record: e => seen.push(e) },
  )
  const r = await engine.summarize({ messages: [{ turn: 3 }, { turn: 4 }] }, { id: 'sess-1' })
  // 安装时现在会先记一条 `patched-all`（覆盖了多少个引擎），所以按 decision 找，
  // 不能假定成功记录就是第一条。
  const hit = seen.find(e => e.decision === 'hijacked')
  check('劫持成功', r.provider === 'pseudo-context')
  check('记录 decision=hijacked', hit?.decision === 'hijacked', JSON.stringify(hit))
  check('记录块数', hit?.chunks === 4, String(hit?.chunks))
  check('记录会话 id', hit?.sessionId === 'sess-1', String(hit?.sessionId))
  check('记录 manifest 体积', typeof hit?.manifestChars === 'number' && hit.manifestChars > 0)
  hook.uninstall()
}

console.log('\n== 9. record 抛异常不影响压缩 ==')
{
  const engine = new FakeEngine()
  const hook = installCompactionHook(
    { get: n => (n === 'compaction' ? engine : null) },
    { modelFree: true, archive: async () => ({ chunks: 1, chars: 5, texts: ['a'] }), record: () => { throw new Error('trail broken') } },
  )
  let threw = null
  let r = null
  try { r = await engine.summarize({ messages: [] }, { id: 's' }) } catch (e) { threw = e }
  check('不抛', threw === null, String(threw))
  check('仍然劫持成功', r?.provider === 'pseudo-context', JSON.stringify(r?.provider))
  hook.uninstall()
}

console.log('\n' + '='.repeat(52))
console.log(`通过 ${pass} / 失败 ${fail}`)
process.exit(fail === 0 ? 0 : 1)
