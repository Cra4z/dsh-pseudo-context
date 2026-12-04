/**
 * End-to-end: does `apply()` actually hook a live compaction backend?
 *
 * Every other compaction test calls `installCompactionHook` directly. That
 * misses the failures that actually happened in production:
 *
 *   - the hook installed but was never called (mount timing),
 *   - the hook was called but silently fell back (empty archive),
 *   - the whole compaction section never ran (wrong config).
 *
 * None of those are visible from a unit test on the hook alone, so this one
 * drives the real `apply()` against a real cordis `Service` subclass and
 * asserts the observable outcome: `provider === 'pseudo-context'`.
 *
 * Skips (exit 0) when cordis cannot be resolved, so the suite still runs
 * standalone outside a DSH install.
 */

import { loadCordis } from './cordis-loader.mjs'
import { existsSync, readFileSync } from 'node:fs'
import { tempDir, trackClose, cleanup } from './temp.mjs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let pass = 0, fail = 0
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ✅ ${name}`) }
  else { fail++; console.log(`  ❌ ${name}${detail ? '\n       ' + detail : ''}`) }
}

const loaded = await loadCordis()
if (loaded === null) {
  console.log('== 跳过：找不到 cordis ==')
  console.log('   端到端测试需要真实的 cordis 运行时；单元测试已覆盖钩子本身。')
  console.log('\n' + '='.repeat(52))
  console.log('通过 0 / 失败 0（跳过）')
  process.exit(0)
}

const { Context, Service } = loaded.cordis
const plugin = await import('../index.js')

const dir = tempDir('pc-e2e-')

/** Exactly the shape of BasicCompactionEngine: summarize on the prototype. */
class Engine extends Service {
  constructor(c) {
    super(c, 'compaction')
    this.calls = 0
  }
  async summarize() {
    this.calls++
    return {
      summary: [{ type: 'text', text: 'LOSSY SUMMARY' }],
      provider: 'provider-b',
      model: 'deepseek-v4.1-flash',
      llmStreamCall: true,
    }
  }
  /** The real backend calls `this.summarize(...)` from here. */
  async compactIfNeeded(agent) {
    // Real shape: buildSummarizationInput replays the surface, so messages are
    // { id, role, content: ContentBlock[], source } — `content` is required,
    // and a message without it archives to zero chunks (a real bug we hit).
    return this.summarize({
      messages: [
        { id: 'm1', role: 'user', source: { type: 'user' }, content: [{ type: 'text', text: '帮我把 README 写完，务必精密' }] },
        { id: 'm2', role: 'assistant', source: { type: 'model' }, content: [{ type: 'text', text: '好的，我先读一遍现有 README。' }] },
      ],
    }, agent)
  }
}

const ctx = new Context()
ctx.provide('tools', { register() { return () => {} } })
ctx.provide('sessions', { list: () => [], get: () => null })
ctx.provide('systemPrompt', { section() { return () => {} } })
ctx.logger = { warn() {}, info() {}, error() {} }

// Backend mounted BEFORE apply: the straightforward ordering.
const engine = new Engine(ctx)

console.log('== 1. apply() 对已挂载的后端 ==')
{
  const validated = plugin.Config['~standard'].validate({
    storeDir: dir,
    enabled: true,
    hijackCompaction: true,
    modelFreeCompaction: true,
  })
  check('配置校验通过', !validated.issues, JSON.stringify(validated.issues))
  const cfg = validated.value ?? validated

  let applyErr = null
  try { await plugin.apply(ctx, cfg) } catch (e) { applyErr = e }
  check('apply 不抛', applyErr === null, String(applyErr))
}

console.log('\n== 2. 激活记录说明看到了什么 ==')
{
  const f = join(dir, 'activation.json')
  check('activation.json 已写', existsSync(f))
  if (existsSync(f)) {
    const a = JSON.parse(readFileSync(f, 'utf8'))
    check('看到 compaction 服务', a.compactionService === 'present', a.compactionService)
    check('hijackCompaction=true', a.hijackCompaction === true, String(a.hijackCompaction))
  }
}

console.log('\n== 3. 钩子报告已安装 ==')
{
  const f = join(dir, 'compaction-hook.json')
  check('compaction-hook.json 已写', existsSync(f))
  if (existsSync(f)) {
    const s = JSON.parse(readFileSync(f, 'utf8'))
    check('installed=true', s.installed === true, s.reason)
    check('走同步路径', s.via === 'sync', s.via)
  }
}

console.log('\n== 4. 真实调用路径被劫持 ==')
{
  const r = await engine.compactIfNeeded({ id: 'session-abc', session: { id: 'session-abc' } })
  check('provider=pseudo-context', r?.provider === 'pseudo-context', String(r?.provider))
  check('没有调用 LLM', engine.calls === 0, `calls=${engine.calls}`)
  check('没有 llmStreamCall 标记', r?.llmStreamCall === undefined, String(r?.llmStreamCall))
  const text = (r?.summary ?? []).map(b => b.text ?? '').join('')
  check('manifest 指向 recall_context', /recall_context/.test(text), text.slice(0, 80))
  check('manifest 明确说了无损', /verbatim|not a summary/i.test(text), text.slice(0, 80))
}

console.log('\n== 5. 调用记录 decision=hijacked ==')
{
  const f = join(dir, 'compaction-hook.jsonl')
  check('jsonl 已写', existsSync(f))
  if (existsSync(f)) {
    const lines = readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
    const last = lines[lines.length - 1]
    check('decision=hijacked', last?.decision === 'hijacked', JSON.stringify(last))
    check('记录了会话 id', last?.sessionId === 'session-abc', String(last?.sessionId))
    check('记录了块数 > 0', last?.chunks > 0, String(last?.chunks))
  }
}

console.log('\n== 6. 归档内容真的能取回 ==')
{
  const { ArchiveStore } = await import('../lib/store.js')
  const store = await new ArchiveStore(dir).open()
// Registered so the exit handler can close the SQLite handle before removing
// the directory; Windows refuses to unlink an open file.
trackClose(dir, () => store.close())
  const keys = store.keysForSession('session-abc')
  check('归档里有该会话的槽位', keys.size > 0, String(keys.size))
  let found = false
  for (const k of keys) {
    const got = await store.read(k)
    if (got?.text && got.text.includes('README')) { found = true; break }
  }
  check('能取回原文片段', found)
  store.close()
}

// The store lives inside apply(), so it is closed through the context.
// An open SQLite handle makes the directory unremovable on Windows.
ctx.pseudoContextStore?.close?.()
cleanup()
loaded.cleanup()

console.log('\n' + '='.repeat(52))
console.log(`通过 ${pass} / 失败 ${fail}`)
process.exit(fail === 0 ? 0 : 1)
