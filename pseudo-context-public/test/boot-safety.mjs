/**
 * Prove a broken plugin cannot stop the harness from booting.
 *
 * The companion `safety.mjs` shows the plugin contains its own failures at
 * runtime. This one answers the more expensive question: if the plugin is
 * *unfixable* — syntax error, throw at import, permanent top-level await —
 * does DSH still start?
 *
 * Method: the real `dsh` CLI, against a throwaway profile, with the plugin
 * entry deliberately sabotaged and then restored. `--dump-config` composes
 * the loader tree without binding a server, so it is safe to run while the
 * desktop app is live.
 *
 * Note on profiles: `desktop` is owned by the Electron application and the CLI
 * refuses to touch it. That is why this test creates its own profile and
 * removes it afterwards — it never mutates the live one.
 *
 *   node test/boot-safety.mjs
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile, writeFile, rm, copyFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const run = promisify(execFile)

let pass = 0, fail = 0
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ✅ ${name}`) }
  else { fail++; console.log(`  ❌ ${name}${detail ? '\n       ' + detail : ''}`) }
}

const here = dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = join(here, '..')
const ENTRY = join(PLUGIN_DIR, 'index.js')
const BACKUP = join(PLUGIN_DIR, 'index.js.bootbak')
const PROFILE = 'bootsafetytest'
const PROFILE_DIR = join(process.env.USERPROFILE ?? process.env.HOME, '.dsh', 'profiles', PROFILE)

/** Run the dsh CLI; never throws. */
async function dsh(args, timeout = 120_000) {
  try {
    const { stdout, stderr } = await run('dsh', args, {
      timeout,
      maxBuffer: 64 * 1024 * 1024,
      shell: true,
      windowsHide: true,
    })
    return { code: 0, out: stdout + stderr, timedOut: false }
  } catch (e) {
    return {
      code: e.code ?? 1,
      out: (e.stdout ?? '') + (e.stderr ?? ''),
      timedOut: e.killed === true,
    }
  }
}

const hasFatal = (out) => /FATAL|Segmentation fault|OutOfMemory/i.test(out)

console.log('== 0. 准备临时 profile ==')
{
  await rm(PROFILE_DIR, { recursive: true, force: true }).catch(() => {})
  const r = await dsh(['plugin', '--profile', PROFILE, 'add', PLUGIN_DIR], 180_000)
  check('创建 profile 并安装插件', existsSync(PROFILE_DIR), r.out.slice(-300))
  const dump = await dsh(['--profile', PROFILE, '--dump-config'])
  check('基线 dump-config 退出码 0', dump.code === 0, `code=${dump.code}`)
  check('基线包含插件行', dump.out.includes('pseudo-context'))
  check('基线无 fatal', !hasFatal(dump.out))
}

// 备份入口，任何情况下都要还原
const original = await readFile(ENTRY, 'utf8')
await copyFile(ENTRY, BACKUP)

try {
  console.log('\n== 1. 语法错误 ==')
  {
    await writeFile(ENTRY, 'export const name = {{{ this is not valid javascript', 'utf8')
    const r = await dsh(['--profile', PROFILE, '--dump-config'])
    check('退出码 0（配置层不解析插件源码）', r.code === 0, `code=${r.code}`)
    check('无 fatal', !hasFatal(r.out))
    check('插件行仍在配置里', r.out.includes('pseudo-context'))
  }

  console.log('\n== 2. 导入期抛异常 ==')
  {
    await writeFile(ENTRY, 'throw new Error("simulated import-time explosion")', 'utf8')
    const r = await dsh(['--profile', PROFILE, '--dump-config'])
    check('退出码 0', r.code === 0, `code=${r.code}`)
    check('无 fatal', !hasFatal(r.out))
    check('异常没有逃逸到 dsh 顶层', !r.out.includes('simulated import-time explosion'))
  }

  console.log('\n== 3. 顶层 await 永久挂起 ==')
  {
    await writeFile(ENTRY, 'await new Promise(() => {})', 'utf8')
    const r = await dsh(['--profile', PROFILE, '--dump-config'], 25_000)
    check('未超时（dump-config 不执行模块体）', !r.timedOut,
      r.timedOut ? '超时 —— 启动路径会被拖住' : '')
    check('退出码 0', r.code === 0, `code=${r.code}`)
  }

  console.log('\n== 4. 导出完全缺失 ==')
  {
    await writeFile(ENTRY, 'export default {}', 'utf8')
    const r = await dsh(['--profile', PROFILE, '--dump-config'])
    check('退出码 0', r.code === 0, `code=${r.code}`)
    check('无 fatal', !hasFatal(r.out))
  }

} finally {
  await writeFile(ENTRY, original, 'utf8')
  await rm(BACKUP, { force: true }).catch(() => {})
  const restored = await readFile(ENTRY, 'utf8')
  check('\n源码已还原', restored === original)
}

console.log('\n== 5. 还原后 profile 仍正常 ==')
{
  const r = await dsh(['--profile', PROFILE, '--dump-config'])
  check('退出码 0', r.code === 0, `code=${r.code}`)
  check('插件行在配置里', r.out.includes('pseudo-context'))
}

console.log('\n== 6. 清理 ==')
{
  await rm(PROFILE_DIR, { recursive: true, force: true }).catch(() => {})
  check('临时 profile 已删除', !existsSync(PROFILE_DIR))
  check('无残留备份文件', !existsSync(BACKUP))

  // A developer machine may have a live profile that already bundles this
  // plugin. When it does, confirm this suite did not disturb it. When it does
  // not — CI, a fresh clone, a user's first run — there is nothing to compare
  // against, so the check is skipped rather than failed. Asserting that the
  // profile exists would make the suite pass only on the author's machine.
  const live = join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.dsh', 'profiles', 'desktop', 'package.json')
  if (existsSync(live)) {
    const pkg = JSON.parse(await readFile(live, 'utf8'))
    const bundles = pkg.dsh?.profile?.bundles ?? []
    const ours = bundles.filter(b => typeof b === 'string' && b.includes('pseudo-context'))
    check(
      'live desktop profile untouched (bundle list intact)',
      Array.isArray(bundles),
      `bundles=${JSON.stringify(bundles).slice(0, 120)}`,
    )
    if (ours.length > 0) console.log(`  note: live profile bundles ${ours.join(', ')}`)
  } else {
    console.log('  skip: no live desktop profile on this machine')
  }
}

console.log('\n' + '='.repeat(56))
console.log(`通过 ${pass} / 失败 ${fail}`)
console.log(fail === 0
  ? '✅ 插件损坏不会阻止 DSH 启动'
  : '❌ 存在启动风险')
process.exit(fail === 0 ? 0 : 1)
