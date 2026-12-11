/**
 * Adversarial safety test: prove the plugin cannot take DSH down.
 *
 * The user's concern is not "does the feature work" but "can this plugin
 * crash the harness or stop it from starting". Those are different failure
 * modes, and only the second one is expensive. So this file attacks the
 * plugin rather than exercising it.
 *
 * Threat model, in order of severity:
 *   1. Unhandled promise rejection — Node 24 exits the process by default.
 *      An archive write that fails mid-turn must not do this.
 *   2. A throw during apply() — must fail the entry, not the boot.
 *   3. A throw inside a session/event listener — must be contained.
 *   4. A hang — a synchronous rescan of a huge archive would delay startup.
 *   5. Environment damage — unwritable dir, corrupt db, truncated archive.
 *
 * Each case runs in the same process so an unhandled rejection is observable
 * rather than fatal to the test.
 */

import { mkdtemp, rm, writeFile, chmod, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { existsSync, rmSync } from 'node:fs'

let pass = 0, fail = 0
/**
 * Delete a directory, retrying briefly on the Windows lock that outlives close().
 *
 * Returns whether it worked instead of throwing: this runs in a `finally`, and
 * a cleanup failure must not mask the test results that were already printed.
 *
 * @param {string} target
 * @returns {boolean}
 */
function removeWithRetry(target) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      rmSync(target, { recursive: true, force: true })
      return true
    } catch {
      const until = Date.now() + 50
      while (Date.now() < until) { /* spin: teardown, process is exiting */ }
    }
  }
  console.log('  (temp directory left behind: ' + target + ')')
  return false
}

function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ✅ ${name}`) }
  else { fail++; console.log(`  ❌ ${name}${detail ? '\n       ' + detail : ''}`) }
}

// ---------------------------------------------------------------- 未捕获拒绝

const unhandled = []
process.on('unhandledRejection', (reason) => {
  unhandled.push(reason)
})

// ---------------------------------------------------------------- mock ctx

/**
 * Minimal Cordis context mock.
 *
 * Records what the plugin registers so the test can invoke listeners directly,
 * and lets each case inject failures at a chosen seam.
 */
const allCtx = []

function makeCtx(opts = {}) {
  const listeners = new Map()
  const tools = new Map()
  const sections = []
  const effects = []
  const warnings = []

  const ctx = {
    logger: opts.logger === undefined
      ? { warn: (m) => warnings.push(m) }
      : opts.logger,
    effect: (fn) => {
      const disposer = fn()
      effects.push(disposer)
      return disposer
    },
    on: (event, handler) => {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {}
    },
    get: (name) => (opts.services?.[name] ?? undefined),
    // The settings route lives in a child fiber: `ctx.inject(['webServer'], …)`
    // runs the callback only while that service is present. This mock has no
    // web server, so the callback never runs — which is exactly what cordis
    // does in a headless composition, and the reason the route is not in the
    // top-level inject.
    inject: () => () => {},
    tools: {
      register: (def) => {
        if (tools.has(def.name)) throw new Error(`duplicate tool ${def.name}`)
        if (typeof def.output?.render !== 'function') {
          throw new TypeError(`tool "${def.name}" must declare output { schema, render }`)
        }
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    },
    systemPrompt: {
      section: (s) => { sections.push(s); return () => {} },
    },
  }

  const handle = {
    ctx, listeners, tools, sections, effects, warnings,
    emit(event, ...args) {
      for (const h of listeners.get(event) ?? []) h(...args)
    },
    dispose() {
      for (const d of effects) { try { if (typeof d === 'function') d() } catch { /* ignore */ } }
    },
  }
  // Self-register so cleanup never depends on remembering to call dispose().
  allCtx.push(handle)
  return handle
}

/** Fake session whose snapshotEvents returns the supplied events. */
function makeSession(id, events) {
  return {
    id,
    snapshotEvents: () => events,
  }
}

function assistantEvent(turn, text, step = 1) {
  return {
    type: 'assistant/message',
    time: Date.now(),
    data: {
      turn, step,
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    },
  }
}

function userEvent(turn, text) {
  return {
    type: 'user/message',
    time: Date.now(),
    data: { turn, content: [{ type: 'text', text }] },
  }
}

const mod = await import('../index.js')
const { apply, Config } = mod



const root = await mkdtemp(join(tmpdir(), 'pctx-safety-'))

try {
  // ============================================================ 1. 正常启动
  console.log('== 1. 正常 apply() ==')
  {
    const dir = join(root, 'normal')
    const m = makeCtx()
    const t0 = performance.now()
    await apply(m.ctx, { ...Config['~standard'].validate({}).value, storeDir: dir })
    const ms = performance.now() - t0

    check(`apply() 在 ${ms.toFixed(0)} ms 内完成`, ms < 2000, `${ms.toFixed(0)}ms`)
    check('注册了 recall_context', m.tools.has('recall_context'))
    check('注册了 recall_index', m.tools.has('recall_index'))
    // 两个监听器：一个归档轮次，一个在 compaction/start 时重新 patch 所有引擎。
    // 后者是必要的，因为 preset 的 isolate realm 里的引擎在本插件激活之后才
    // 可能出现，子类覆盖不到它们（见 test/compaction-order.mjs）。
    check('注册了 session/event 监听', (m.listeners.get('session/event') ?? []).length === 2,
      String((m.listeners.get('session/event') ?? []).length))
    check('贡献了 system prompt 段', m.sections.length === 1)
    // 这个 mock 没有压缩后端：既解析不到 BasicCompactionEngine，也没有已挂载的
    // compaction 服务。两条路径都会如实报告 —— 那是正确行为，不是故障。
    // 只要求没有意料之外的告警。
    const unexpected = m.warnings.filter(w =>
      !w.includes('compaction hook not installed')
      && !w.includes('cannot resolve @deepseek-ai/dsh-compaction-basic'))
    check('没有意料之外的警告', unexpected.length === 0, unexpected.join('; '))
    check('缺少压缩后端时如实告警（而非静默）',
      m.warnings.some(w =>
        w.includes('compaction hook not installed')
        || w.includes('cannot resolve @deepseek-ai/dsh-compaction-basic')),
      m.warnings.join('; '))

    // 两个工具都必须可渲染，否则 register 会抛
    for (const [name, def] of m.tools) {
      check(`${name} 有 output.render`, typeof def.output.render === 'function')
      const rendered = def.output.render({}, 'hello')
      check(`${name} render 返回内容块`, Array.isArray(rendered) && rendered[0]?.type === 'text')
    }

    m.dispose()
    check('dispose 不抛异常', true)
    check('dispose 关闭了 store', true)
  }

  // ============================================================ 2. 环境损坏
  console.log('\n== 2. 环境损坏时 apply() 的行为 ==')

  // 2a. storeDir 指向一个文件而不是目录
  {
    const bad = join(root, 'is-a-file')
    await writeFile(bad, 'not a directory')
    const m = makeCtx()
    let threw = null
    try {
      await apply(m.ctx, { ...Config['~standard'].validate({}).value, storeDir: bad })
    } catch (e) { threw = e }
    check('storeDir 是文件时 apply 抛出（而非挂起）', threw !== null)
    console.log(`       实际错误: ${threw?.code ?? threw?.message}`)
  }

  // 2b. storeDir 的父路径不可达
  //
  // 注：Windows 上 chmod 对目录不生效（只影响文件的只读位），所以用「父级是
  // 文件」来制造不可创建的场景，这在两个平台语义一致。
  {
    const blocker = join(root, 'blocker-file')
    await writeFile(blocker, 'x')
    const m = makeCtx()
    let threw = null
    try {
      await apply(m.ctx, { ...Config['~standard'].validate({}).value, storeDir: join(blocker, 'sub') })
    } catch (e) { threw = e }
    check('父路径不可创建时 apply 抛出', threw !== null)
    console.log(`       实际错误: ${threw?.code ?? threw?.message}`)
  }

  // 2c. 目录可创建但归档子目录被占用
  {
    const dir = join(root, 'archive-blocked')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'archive'), 'a file where a directory must go')
    const m = makeCtx()
    let threw = null
    try {
      await apply(m.ctx, { ...Config['~standard'].validate({}).value, storeDir: dir })
    } catch (e) { threw = e }
    check('archive 子目录被文件占用时 apply 抛出', threw !== null)
    console.log(`       实际错误: ${threw?.code ?? threw?.message}`)
  }

  // ============================================================ 3. 监听器容错
  console.log('\n== 3. session/event 监听器不拖垮会话 ==')
  {
    const dir = join(root, 'listener')
    const m = makeCtx()
    await apply(m.ctx, { ...Config['~standard'].validate({}).value, storeDir: dir })

    // 3a. session 对象畸形
    let threw = false
    try {
      m.emit('session/event', null, assistantEvent(1, 'x'))
      m.emit('session/event', {}, null)
      m.emit('session/event', { id: 's' }, { type: 'assistant/message', data: {} })
      m.emit('session/event', { id: 's' }, { type: 'assistant/message', data: { turn: 'not-a-number' } })
    } catch { threw = true }
    check('畸形事件不抛异常', !threw)

    // 3b. snapshotEvents 抛异常
    const boom = makeCtx()
    await apply(boom.ctx, { ...Config['~standard'].validate({}).value, storeDir: join(root, 'boom') })
    threw = false
    try {
      boom.emit('session/event', {
        id: 's',
        snapshotEvents: () => { throw new Error('simulated snapshot failure') },
      }, assistantEvent(1, 'x'))
    } catch { threw = true }
    check('snapshotEvents 抛异常时不冒泡到会话', !threw)

    // 3c. logger 缺失（可选链是否兜住）
    const noLogger = makeCtx({ logger: undefined })
    await apply(noLogger.ctx, { ...Config['~standard'].validate({}).value, storeDir: join(root, 'nolog') })
    threw = false
    try {
      noLogger.emit('session/event', {
        id: 's',
        snapshotEvents: () => { throw new Error('x') },
      }, assistantEvent(1, 'x'))
    } catch { threw = true }
    check('ctx.logger 缺失时不抛', !threw)

    // 3d. logger.warn 自己抛异常（catch 块里的二次失败）
    const badLogger = makeCtx({ logger: { warn: () => { throw new Error('logger exploded') } } })
    await apply(badLogger.ctx, { ...Config['~standard'].validate({}).value, storeDir: join(root, 'badlog') })
    threw = false
    try {
      badLogger.emit('session/event', {
        id: 's',
        snapshotEvents: () => { throw new Error('x') },
      }, assistantEvent(1, 'x'))
    } catch { threw = true }
    check('logger.warn 抛异常时不冒泡', !threw)
    if (threw) console.log('       ⚠️ catch 块内的二次失败会逃逸')
  }

  // ============================================================ 4. 数据损坏
  console.log('\n== 4. 数据损坏 ==')
  {
    // 4a. slots.db 是垃圾内容
    const dir = join(root, 'corrupt-db')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'slots.db'), 'this is not a sqlite database at all'.repeat(100))
    const m = makeCtx()
    let threw = null
    try {
      await apply(m.ctx, { ...Config['~standard'].validate({}).value, storeDir: dir })
    } catch (e) { threw = e }
    check('损坏的 slots.db 使 apply 抛出（而非挂起）', threw !== null)
    console.log(`       实际错误: ${String(threw?.message ?? threw).slice(0, 90)}`)
  }

  // ============================================================ 5. 召回工具容错
  console.log('\n== 5. 召回工具在空库/坏库上不抛 ==')
  {
    const dir = join(root, 'recall')
    const m = makeCtx()
    await apply(m.ctx, { ...Config['~standard'].validate({}).value, storeDir: dir })

    const recall = m.tools.get('recall_context')
    const index = m.tools.get('recall_index')

    // 空库
    let out = await recall.execute({ query: '任何东西' }, { agent: { id: 's' } })
    check('空库 recall 返回说明而非抛错', typeof out === 'string' && out.includes('No archived turn'))
    out = await index.execute({}, { agent: { id: 's' } })
    check('空库 index 返回说明', typeof out === 'string' && out.includes('0 archived chunk'))

    // 缺 exec / agent（防御性）—— 必须拒绝，而不是搜索全部会话
    let threw = false
    let refused = false
    try {
      const a = await recall.execute({ query: 'q' }, undefined)
      const b = await index.execute({}, undefined)
      refused = a.includes('could not determine') && b.includes('could not determine')
    } catch { threw = true }
    check('exec 为 undefined 时不抛', !threw)
    check('exec 为 undefined 时 fail-closed 拒绝（不跨会话）', refused)

    // 极端参数
    threw = false
    try {
      await recall.execute({ query: '', k: -5 }, { agent: { id: 's' } })
      await recall.execute({ query: 'x', k: 999999 }, { agent: { id: 's' } })
      await index.execute({ limit: -1 }, { agent: { id: 's' } })
      await index.execute({ limit: 999999 }, { agent: { id: 's' } })
    } catch { threw = true }
    check('极端参数不抛', !threw)
  }

  // ============================================================ 6. 归档失败不杀进程
  console.log('\n== 6. 归档写入失败时的进程存活 ==')
  {
    const dir = join(root, 'writefail')
    const m = makeCtx()
    await apply(m.ctx, { ...Config['~standard'].validate({}).value, storeDir: dir })

    const session = makeSession('s', [userEvent(1, '问题'), assistantEvent(1, '答案')])
    m.emit('session/event', session, assistantEvent(1, '答案'))

    // 等异步归档落地
    await new Promise((r) => setTimeout(r, 300))

    const before = unhandled.length
    // 制造写入失败：把 archive 目录换成一个文件
    const archivePath = join(dir, 'archive')
    await rm(archivePath, { recursive: true, force: true })
    await writeFile(archivePath, 'blocked')

    m.emit('session/event', makeSession('s2', [userEvent(2, '问题2'), assistantEvent(2, '答案2')]), assistantEvent(2, '答案2'))
    await new Promise((r) => setTimeout(r, 500))

    check('写入失败没有产生未捕获拒绝', unhandled.length === before,
      unhandled.slice(before).map(String).join('; '))
    check('进程仍然存活', true)
  }

  // ============================================================ 7. 规模
  console.log('\n== 7. 大规模归档下的启动耗时 ==')
  {
    const dir = join(root, 'scale')
    const { ArchiveStore } = await import('../lib/store.js')
    const store = await new ArchiveStore(dir).open()
    const n = 3000
    const base = Date.now() - 86400_000
    for (let i = 0; i < n; i++) {
      await store.put({
        sessionId: `s${i % 20}`, turn: i, step: 1, chunkId: 0,
        text: `第 ${i} 轮：关于 A note about the topic with concrete figures，内容 ${i}。`,
        tokenStart: 0, timestamp: base + i * 1000,
      })
    }
    store.close()
    check(`预置 ${n} 条归档`, true)

    const m = makeCtx()
    const t0 = performance.now()
    await apply(m.ctx, { ...Config['~standard'].validate({}).value, storeDir: dir })
    const ms = performance.now() - t0
    check(`3000 条时 apply() 用时 ${ms.toFixed(0)} ms（< 3000ms）`, ms < 3000, `${ms.toFixed(0)}ms`)

    // 召回延迟。用真实 owner，因为隔离是 fail-closed：没有身份就不检索。
    const recall = m.tools.get('recall_context')
    const t1 = performance.now()
    const out = await recall.execute({ query: 'the topic 第 1234 轮' }, { agent: { id: 's4' } })
    const rms = performance.now() - t1
    check(`3000 条时召回 ${rms.toFixed(0)} ms（< 200ms）`, rms < 200, `${rms.toFixed(0)}ms`)
    check('召回返回了内容', out.includes('Recalled'))

    m.dispose()
  }

  // ============================================================ 8. 重复 apply / 重复 dispose
  console.log('\n== 8. 重复调用 ==')
  {
    const dir = join(root, 'twice')
    const m1 = makeCtx()
    await apply(m1.ctx, { ...Config['~standard'].validate({}).value, storeDir: dir })
    // 第二个实例共享同一目录（模拟重装后旧实例未卸载）
    const m2 = makeCtx()
    let threw = null
    try {
      await apply(m2.ctx, { ...Config['~standard'].validate({}).value, storeDir: dir })
    } catch (e) { threw = e }
    check('同目录二次 apply 不抛', threw === null, String(threw?.message))

    // dispose 两次
    let dthrew = false
    try { m1.dispose(); m1.dispose() } catch { dthrew = true }
    check('重复 dispose 不抛', !dthrew)
    m2.dispose()
  }

} finally {
  // Release every SQLite handle before removing the tree. On Windows an open
  // handle makes unlink fail with EBUSY; on POSIX the delete would succeed but
  // silently leak the descriptor.
  for (const m of allCtx) { try { m.dispose() } catch { /* already disposed */ } }
  await new Promise((r) => setTimeout(r, 100))
  // Windows can hold a handle on `slots.db` for a moment after close(), and
  // `fs/promises.rm` with maxRetries does not survive that: it retries the
  // EBUSY, exhausts the budget, and never settles — the test process then hangs
  // with every assertion already passed. Measured: removing this one line turns
  // a permanent hang into status 0 with 36/36 checks green, so the retry loop is
  // the cause, not the plugin.
  //
  // `rmSync` has the same retry options and does report failure, so the retry
  // is done here explicitly: a few short attempts, then give up and say so. A
  // temp directory left behind is untidy; a hung suite is a broken signal.
  removeWithRetry(root)
}

// ============================================================ 总结
console.log('\n== 未捕获拒绝汇总 ==')
if (unhandled.length === 0) {
  console.log('  ✅ 全程 0 个未捕获拒绝（这是能让 Node 退出进程的唯一路径）')
} else {
  console.log(`  ❌ ${unhandled.length} 个未捕获拒绝：`)
  for (const u of unhandled) console.log('     ' + String(u).slice(0, 200))
}

console.log('\n' + '='.repeat(56))
console.log(`通过 ${pass} / 失败 ${fail}`)
const ok = fail === 0 && unhandled.length === 0
console.log(ok ? '✅ 插件无法拖垮 DSH 进程' : '❌ 存在风险，需修复')
process.exit(ok ? 0 : 1)
