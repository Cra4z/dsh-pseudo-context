/**
 * The production failure, pinned.
 *
 * In the real host `activation.json` reported `compactionService: "absent"`
 * at apply() time, the synchronous attach correctly failed, and the deferred
 * `ctx.inject` callback never ran — so no hook was installed and every
 * `/compact` produced a lossy summary.
 *
 * The fix is an event-driven install: `compaction/start` is appended
 * immediately before the backend calls `summarize`, so hooking from that
 * event cannot lose the race regardless of load order.
 *
 * This test reproduces the exact ordering (consumer first, backend second)
 * and proves the hook still lands.
 */

import { loadCordis } from './cordis-loader.mjs'
import { apply, Config } from '../index.js'
import { existsSync, readFileSync } from 'node:fs'
import { tempDir, trackClose, cleanup, releaseTempDir } from './temp.mjs'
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
  console.log('   加载顺序测试需要真实 cordis 运行时。')
  console.log('\n' + '='.repeat(52))
  console.log('通过 0 / 失败 0（跳过）')
  process.exit(0)
}
const { Context, Service } = loaded.cordis

const dir = tempDir('pc-order-')

const ctx = new Context()
ctx.provide('tools', { register() { return () => {} } })
ctx.provide('sessions', { list: () => [], get: () => null })
ctx.provide('systemPrompt', { section() { return () => {} } })
ctx.logger = { warn() {}, info() {}, error() {} }

console.log('== 1. 插件先加载（此时后端不存在）==')
const cfg = Config['~standard'].validate({
  storeDir: dir, enabled: true, hijackCompaction: true, modelFreeCompaction: true,
})
await apply(ctx, cfg.value ?? cfg)

const act = JSON.parse(readFileSync(join(dir, 'activation.json'), 'utf8'))
check('activation 记录服务缺席', act.compactionService === 'absent', act.compactionService)
const status1 = JSON.parse(readFileSync(join(dir, 'compaction-hook.json'), 'utf8'))
check('同步安装如实失败', status1.installed === false && status1.via === 'sync', JSON.stringify(status1))

console.log('\n== 2. 后端后加载（模拟真实加载顺序）==')
class Engine extends Service {
  constructor(c) { super(c, 'compaction'); this.calls = 0 }
  async summarize() {
    this.calls++
    return { summary: [{ type: 'text', text: 'LOSSY' }], provider: 'provider-b', model: 'v4', llmStreamCall: true }
  }
}
const engine = new Engine(ctx)
await new Promise(r => setTimeout(r, 50))

console.log('\n== 3. 压缩触发：先 append start，再 summarize ==')
// Real Message shape — `content` is required or the archive yields 0 chunks.
const session = {
  id: 'sess-1',
  append(type, data) { ctx.emit('session/event', session, { type, data }) },
}
session.append('compaction/start', { compactionId: 'c1', turn: 1 })
const r = await engine.summarize({
  messages: [
    { id: 'm1', role: 'user', source: {}, content: [{ type: 'text', text: '帮我把 README 写完，务必精密' }] },
    { id: 'm2', role: 'assistant', source: {}, content: [{ type: 'text', text: '好的，我先读一遍现有 README。' }] },
  ],
}, { id: 'sess-1' })

check('压缩被劫持（不依赖加载顺序）', r?.provider === 'pseudo-context', String(r?.provider))
check('零 LLM 调用', engine.calls === 0, `calls=${engine.calls}`)
check('没有 llmStreamCall', r?.llmStreamCall === undefined, String(r?.llmStreamCall))

console.log('\n== 4. 同步路径写下了状态 ==')
const status2 = JSON.parse(readFileSync(join(dir, 'compaction-hook.json'), 'utf8'))
// The synchronous wrap now always runs: it covers engines in isolated preset
// realms, which the root-realm subclass cannot reach. A deferred path is no
// longer required to win — but whichever path installed, the hook must be
// recorded as installed.
check('via 是 sync、inject 或 event',
  status2.via === 'sync' || status2.via === 'inject' || status2.via === 'event', JSON.stringify(status2))
check('installed=true', status2.installed === true, status2.reason)

console.log('\n== 5. 重复 compaction/start 不会重复安装 ==')
const before = engine.summarize
session.append('compaction/start', { compactionId: 'c2', turn: 2 })
// The listener re-runs `attach` on every start, by design: a new preset realm
// can appear at any time and its engine needs wrapping. Idempotence is about
// the engine, not the status file — an already-hooked engine keeps its wrapper.
check('同一个 wrapper 没有被重复包裹', engine.summarize === before)
check('仍然只装了一次', engine.__pseudoContextHooked === true)

console.log('\n== 5b. 即使 inject 从不触发，event 路径也能救场 ==')
{
  // Simulate the real host: a context whose `inject` never calls back.
  const ctx2 = new Context()
  ctx2.provide('tools', { register() { return () => {} } })
  ctx2.provide('sessions', { list: () => [], get: () => null })
  ctx2.provide('systemPrompt', { section() { return () => {} } })
  ctx2.logger = { warn() {}, info() {}, error() {} }
  // Break the deferred path on purpose, keeping only the event one.
  ctx2.inject = () => { /* never fires, like production */ }

  const dir2 = tempDir('pc-noinject-')
  const cfg2 = Config['~standard'].validate({
    storeDir: dir2, enabled: true, hijackCompaction: true, modelFreeCompaction: true,
  })
  await apply(ctx2, cfg2.value ?? cfg2)

  const e2 = new Engine(ctx2)
  await new Promise(r => setTimeout(r, 30))
  const s2 = {
    id: 'sess-2',
    append(type, data) { ctx2.emit('session/event', s2, { type, data }) },
  }
  s2.append('compaction/start', { compactionId: 'c9', turn: 1 })
  const r2 = await e2.summarize({
    messages: [{ id: 'x', role: 'user', source: {}, content: [{ type: 'text', text: 'README 需要精密' }] }],
  }, { id: 'sess-2' })

  check('inject 失效时仍然劫持', r2?.provider === 'pseudo-context', String(r2?.provider))
  check('inject 失效时零 LLM 调用', e2.calls === 0, `calls=${e2.calls}`)
  const st2 = JSON.parse(readFileSync(join(dir2, 'compaction-hook.json'), 'utf8'))
  check('由 event 路径安装', st2.via === 'event', JSON.stringify(st2))
  // Close the store apply() created before removing the directory: an open
  // SQLite handle makes the directory unremovable on Windows. Only stop
  // tracking it if the removal actually succeeded — otherwise leave it for the
  // exit handler to retry.
  ctx2.pseudoContextStore?.close?.()
  try {
    rmSync(dir2, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    releaseTempDir(dir2)
  } catch {
    // Still locked; `cleanup()` will try again at exit.
  }
}

console.log('\n== 6. 归档确实写入了该会话 ==')
const { ArchiveStore } = await import('../lib/store.js')
const store = await new ArchiveStore(dir).open()
trackClose(dir, () => store.close())
const keys = store.keysForSession('sess-1')
check('有槽位', keys.size > 0, String(keys.size))
let found = false
for (const k of keys) {
  const got = await store.read(k)
  if (got?.text?.includes('README')) { found = true; break }
}
check('能取回原文', found)
store.close()

// Both contexts created a store; close them before removing the dirs.
ctx.pseudoContextStore?.close?.()
cleanup()
loaded.cleanup()

console.log('\n' + '='.repeat(52))
console.log(`通过 ${pass} / 失败 ${fail}`)
process.exit(fail === 0 ? 0 : 1)
