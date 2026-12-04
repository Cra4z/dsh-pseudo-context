/**
 * Orphan detection.
 *
 * A real failure found in production use: the archive directory was deleted
 * while slots.db survived. Every recall then matched in the index, failed to
 * read bytes, and reported "nothing relevant was found" — which reads as
 * "this was never recorded" rather than "the storage is broken". Silent data
 * loss reported as an empty result is the worst possible outcome.
 *
 * These cases pin the fix: `read()` flags `missing`, `pruneOrphans()` clears
 * the index at startup, and the tool distinguishes the two outcomes.
 */

import { mkdtemp, rm, writeFile, readFile, unlink, truncate, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ArchiveStore } from '../lib/store.js'

let pass = 0, fail = 0
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ✅ ${name}`) }
  else { fail++; console.log(`  ❌ ${name}${detail ? '\n       ' + detail : ''}`) }
}

const root = await mkdtemp(join(tmpdir(), 'pctx-orphan-'))
const stores = []

async function fresh(name) {
  const s = await new ArchiveStore(join(root, name)).open()
  stores.push(s)
  return s
}

try {
  console.log('== 1. 正常读取 ==')
  {
    const s = await fresh('ok')
    const slot = await s.put({ sessionId: 'a', turn: 1, step: 1, chunkId: 0, text: '正常内容', tokenStart: 0 })
    const got = await s.read(slot.key)
    check('读到原文', got.text === '正常内容')
    check('verified=true', got.verified === true)
    check('missing=false', got.missing === false)
  }

  console.log('\n== 2. 归档文件被删除 ==')
  {
    const s = await fresh('deleted')
    const slot = await s.put({ sessionId: 'a', turn: 1, step: 1, chunkId: 0, text: '会丢失的内容', tokenStart: 0 })
    const day = new Date(slot.timestamp).toISOString().slice(0, 10)
    await unlink(join(root, 'deleted', 'archive', `${day}.jsonl`))

    const got = await s.read(slot.key)
    check('text 为空', got.text === '')
    check('verified=false', got.verified === false)
    check('missing=true（关键：区分于校验失败）', got.missing === true)

    const pruned = await s.pruneOrphans()
    check('pruneOrphans 清掉 1 条', pruned === 1, `实际 ${pruned}`)
    check('槽位表已空', s.count() === 0)
    check('清理后 read 返回 null', (await s.read(slot.key)) === null)
  }

  console.log('\n== 3. 归档文件被截断 ==')
  {
    const s = await fresh('truncated')
    const s1 = await s.put({ sessionId: 'b', turn: 1, step: 1, chunkId: 0, text: '第一条', tokenStart: 0 })
    const s2 = await s.put({ sessionId: 'b', turn: 2, step: 1, chunkId: 0, text: '第二条', tokenStart: 0 })
    const day = new Date(s1.timestamp).toISOString().slice(0, 10)
    const path = join(root, 'truncated', 'archive', `${day}.jsonl`)

    // 砍到只剩第一条
    await truncate(path, s1.byte_offset + s1.byte_length)

    const g1 = await s.read(s1.key)
    check('未受影响的那条仍可读', g1.text === '第一条' && g1.verified === true)

    const g2 = await s.read(s2.key)
    check('被截断的那条 missing=true', g2.missing === true, `got ${JSON.stringify(g2.text)}`)

    const pruned = await s.pruneOrphans()
    check('只清掉被截断的 1 条', pruned === 1, `实际 ${pruned}`)
    check('剩余 1 条', s.count() === 1)
    check('保留的是完好的那条', s.get(s1.key) !== null && s.get(s2.key) === null)
  }

  console.log('\n== 4. 归档内容被篡改（校验失败但文件在）==')
  {
    const s = await fresh('tampered')
    const slot = await s.put({ sessionId: 'c', turn: 1, step: 1, chunkId: 0, text: '原始文本', tokenStart: 0 })
    const day = new Date(slot.timestamp).toISOString().slice(0, 10)
    const path = join(root, 'tampered', 'archive', `${day}.jsonl`)

    // 保持字节长度不变，只改内容
    const raw = await readFile(path, 'utf8')
    const edited = raw.replace('原始文本', '篡改文本')
    await writeFile(path, edited, 'utf8')

    const got = await s.read(slot.key)
    check('能读出文本', got.text.length > 0)
    check('verified=false（校验发现篡改）', got.verified === false)
    check('missing=false（文件还在，不是孤儿）', got.missing === false)

    const pruned = await s.pruneOrphans()
    check('pruneOrphans 不动被篡改但存在的记录', pruned === 0)
  }

  console.log('\n== 5. 部分孤儿：只清坏的 ==')
  {
    const s = await fresh('partial')
    const good = []
    for (let i = 0; i < 5; i++) {
      good.push(await s.put({ sessionId: 'd', turn: i, step: 1, chunkId: 0, text: `内容 ${i}`, tokenStart: 0 }))
    }
    const day = new Date(good[0].timestamp).toISOString().slice(0, 10)
    const path = join(root, 'partial', 'archive', `${day}.jsonl`)
    // 截断到第 3 条之后
    await truncate(path, good[2].byte_offset + good[2].byte_length)

    const pruned = await s.pruneOrphans()
    check('清掉后 2 条', pruned === 2, `实际 ${pruned}`)
    check('保留前 3 条', s.count() === 3)
    for (let i = 0; i < 3; i++) {
      const got = await s.read(good[i].key)
      check(`第 ${i} 条仍完好`, got.text === `内容 ${i}` && got.verified === true)
    }
  }

  console.log('\n== 6. 空库与重复清理 ==')
  {
    const s = await fresh('empty')
    check('空库 pruneOrphans 返回 0', (await s.pruneOrphans()) === 0)
    const slot = await s.put({ sessionId: 'e', turn: 1, step: 1, chunkId: 0, text: 'x', tokenStart: 0 })
    check('第二次清理返回 0（幂等）', (await s.pruneOrphans()) === 0)
    check('数据未被误删', s.get(slot.key) !== null)
  }

  console.log('\n== 7. 跨天归档：只影响缺失的那天 ==')
  {
    const s = await fresh('multiday')
    const d1 = Date.parse('2026-12-01T10:00:00Z')
    const d2 = Date.parse('2026-12-02T10:00:00Z')
    const a = await s.put({ sessionId: 'f', turn: 1, step: 1, chunkId: 0, text: '第一天', tokenStart: 0, timestamp: d1 })
    const b = await s.put({ sessionId: 'f', turn: 2, step: 1, chunkId: 0, text: '第二天', tokenStart: 0, timestamp: d2 })

    // 只删第一天的文件
    await unlink(join(root, 'multiday', 'archive', '2026-12-01.jsonl'))

    check('第二天仍可读', (await s.read(b.key)).text === '第二天')
    check('第一天标记为 missing', (await s.read(a.key)).missing === true)

    const pruned = await s.pruneOrphans()
    check('只清掉第一天', pruned === 1, `实际 ${pruned}`)
    check('第二天保留', s.get(b.key) !== null)
  }

} finally {
  for (const s of stores) { try { s.close() } catch { /* closed */ } }
  await new Promise((r) => setTimeout(r, 100))
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
}

console.log('\n' + '='.repeat(52))
console.log(`通过 ${pass} / 失败 ${fail}`)
process.exit(fail === 0 ? 0 : 1)
