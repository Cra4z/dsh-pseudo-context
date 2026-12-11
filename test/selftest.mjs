/**
 * Offline self-test for the pseudo-context plugin.
 *
 * Exercises the parts that do not need DSH: the archive store, losslessness,
 * checksum verification, and both recall paths. Run with:
 *
 *   node dsh-plugin/pseudo-context/test/selftest.mjs
 */

import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ArchiveStore, makeKey, sha256, approxTokens } from '../lib/store.js'
import { collectTurn, splitChunks, blocksToText } from '../lib/chunker.js'
import { LexicalIndex, tokenize } from '../lib/lexical.js'
import { cosineTopK, normalize } from '../lib/index.js'

let pass = 0
let fail = 0

function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ✅ ${name}`) }
  else { fail++; console.log(`  ❌ ${name}${detail ? '  — ' + detail : ''}`) }
}

const CORPUS = [
  [1, '用户：跨层相关性到底是多少？', '助手：实测真实路由的跨层相关性只有 1.73%，低于随机基线 1.95%。'],
  [2, '用户：编译用的什么工具链？', '助手：CUDA 用 zig 的 clang 前端发 PTX，再用 ptxas 汇编。'],
  [3, '用户：运行时报什么错？', '助手：编译出 459 个目标文件，运行时报 illegal instruction。'],
  [4, '用户：内存和 CPU 是什么型号？', '助手：硬件是 i9-12900H，16GB 单通道 DDR5-4800。'],
  [5, '用户：固态硬盘读速多少？', '助手：SSD 是 WD SN810，PCIe 4.0x4，顺序读 7.4 GB/s。'],
  [6, '用户：embedding 用哪个模型？', '助手：embedding 用 bge-m3，1024 维，免费。'],
  [7, '用户：预取为什么是核心？', '助手：预取是核心明珠，寻址只是下游。'],
  [8, '用户：上下文怎么做到无损？', '助手：原文一个字节都不丢，逐条 SHA-256 校验。'],
]

const QUERIES = [
  ['跨层相关性是多少', 1, '1.73'],
  ['编译工具链', 2, 'zig'],
  ['运行报什么错', 3, 'illegal'],
  ['CPU 型号', 4, '12900H'],
  ['硬盘读速', 5, 'SN810'],
  ['embedding 模型', 6, 'bge-m3'],
  ['预取为什么重要', 7, '核心明珠'],
  ['怎么做到无损', 8, 'SHA-256'],
]

async function main() {
  const dir = await mkdtemp(join(tmpdir(), 'pctx-selftest-'))
  const store = await new ArchiveStore(dir).open()
  const lexical = new LexicalIndex()

  try {
    console.log('== 归档 ==')
    let ts = Date.now() - 3600_000
    for (const [turn, u, a] of CORPUS) {
      const text = `${u}\n${a}`
      const slot = await store.put({
        sessionId: 'selftest', turn, step: 1, chunkId: 0,
        kind: 'turn', text, tokenStart: 0, timestamp: ts,
      })
      lexical.add(slot.key, text)
      ts += 60_000
    }
    check(`归档 ${CORPUS.length} 条`, store.count() === CORPUS.length, `实际 ${store.count()}`)

    console.log('\n== 无损性 ==')
    let exact = 0
    for (const [turn, u, a] of CORPUS) {
      const key = makeKey('selftest', turn, 1, 0)
      const got = await store.read(key)
      const want = `${u}\n${a}`
      if (got && got.text === want && got.verified) exact++
    }
    check(`逐字节一致 ${exact}/${CORPUS.length}`, exact === CORPUS.length)
    check('全部通过 SHA-256 校验', exact === CORPUS.length)

    console.log('\n== 归档文件是纯文本 ==')
    const day = new Date(Date.now() - 3600_000).toISOString().slice(0, 10)
    const raw = await readFile(join(dir, 'archive', `${day}.jsonl`), 'utf8')
    const lines = raw.trim().split('\n')
    check(`JSONL 行数 = ${CORPUS.length}`, lines.length === CORPUS.length, `实际 ${lines.length}`)
    check('每行可独立解析', lines.every(l => { try { JSON.parse(l); return true } catch { return false } }))
    const firstParsed = JSON.parse(lines[0])
    check('原文完整存在于归档', firstParsed.text === `${CORPUS[0][1]}\n${CORPUS[0][2]}`)

    console.log('\n== 幂等 ==')
    const again = await store.put({
      sessionId: 'selftest', turn: 1, step: 1, chunkId: 0,
      kind: 'turn', text: '不同的内容', tokenStart: 0, timestamp: Date.now(),
    })
    check('重复 key 不覆盖', store.count() === CORPUS.length)
    check('返回原记录', again.summary.startsWith('用户：跨层相关性'))

    console.log('\n== 词法召回 ==')
    let hit = 0
    for (const [q, wantTurn, kw] of QUERIES) {
      const hits = lexical.search(q, 3)
      let best = null
      for (const h of hits) {
        const got = await store.read(h.key)
        if (got && got.slot.turn === wantTurn) { best = got; break }
      }
      const ok = best !== null && best.text.includes(kw)
      if (ok) hit++
      console.log(`  ${ok ? '✅' : '❌'} 「${q}」 -> turn ${best ? best.slot.turn : '无'}`)
    }
    check(`词法 top-3 命中 ${hit}/${QUERIES.length}`, hit >= QUERIES.length - 1, `${hit}/${QUERIES.length}`)

    console.log('\n== 向量召回 ==')
    // 用确定性伪向量验证检索机制本身（不验证语义质量）
    const dim = 32
    const fake = (s) => {
      const v = new Float32Array(dim)
      let x = 0
      for (const ch of s) x = (x * 31 + ch.codePointAt(0)) >>> 0
      for (let i = 0; i < dim; i++) { x = (x * 1103515245 + 12345) >>> 0; v[i] = (x % 2000) / 1000 - 1 }
      return normalize(v)
    }
    const store2 = await new ArchiveStore(join(dir, 'vec')).open()
    try {
      let t2 = Date.now() - 600_000
      for (const [turn, u, a] of CORPUS) {
        await store2.put({
          sessionId: 'vec', turn, step: 1, chunkId: 0, kind: 'turn',
          text: `${u}\n${a}`, vector: Array.from(fake(`${u}\n${a}`)),
          tokenStart: 0, timestamp: t2,
        })
        t2 += 60_000
      }
      const idx = store2.loadVectors()
      check(`向量索引 ${idx.keys.length} 条 × ${idx.dim} 维`, idx.keys.length === CORPUS.length && idx.dim === dim)

      const target = CORPUS[3]
      const qv = fake(`${target[1]}\n${target[2]}`)
      const top = cosineTopK(idx, qv, 3)
      check('自身向量排第一', top[0]?.key === makeKey('vec', target[0], 1, 0), `得到 ${top[0]?.key}`)
      check('自相似度 ≈ 1.0', Math.abs(top[0].score - 1.0) < 1e-4, `${top[0]?.score}`)

      // 缓存必须返回同一引用，否则每次检索都要反序列化
      check('向量缓存命中', store2.loadVectors() === idx)
    } finally {
      store2.close()
    }

    console.log('\n== 分块 ==')
    const long = Array.from({ length: 30 }, (_, i) => `段落 ${i}：` + 'x'.repeat(150)).join('\n\n')
    const pieces = splitChunks(long, 800)
    check(`长文本切成 ${pieces.length} 块`, pieces.length > 1)
    // join('') — see blocks.mjs: the splitter slices, never consumes separators.
    check('切分不丢内容', pieces.join('') === long)
    check('短文本不切', splitChunks('短', 800).length === 1)

    console.log('\n== 内容块展平 ==')
    check('text 块', blocksToText([{ type: 'text', text: 'hello' }]) === 'hello')
    check('thinking 被排除', blocksToText([{ type: 'text', text: 'a' }, { type: 'thinking', text: 'b' }]) === 'a')
    check('tool_use 保留', blocksToText([{ type: 'tool_use', name: 'bash', input: { cmd: 'ls' } }]).includes('bash'))
    check('嵌套 tool_result', blocksToText([{ type: 'tool_result', content: [{ type: 'text', text: 'out' }] }]).includes('out'))

    console.log('\n== 分词 ==')
    check('英文取词', tokenize('the ptxas assembler').includes('ptxas'))
    check('停用词被过滤', !tokenize('the assembler').includes('the'))
    check('中文二元组', tokenize('跨层相关性').includes('跨层'))
    check('单字中文保留', tokenize('层').includes('层'))

    console.log('\n== 统计 ==')
    const st = store.stats()
    check(`stats 报告 ${st.slots} 槽`, st.slots === CORPUS.length)
    check('字节数 > 0', st.bytes > 0)

    console.log('\n== 校验和能发现篡改 ==')
    const key1 = makeKey('selftest', 1, 1, 0)
    const slot1 = store.get(key1)
    // 模拟外部进程改库：清掉进程内缓存，否则读到的是缓存的旧行
    store._db.prepare('UPDATE slots SET sha256 = ? WHERE key = ?').run('0'.repeat(64), key1)
    store._slotCache.clear()
    const tampered = await store.read(key1)
    check('篡改后 verified=false', tampered.verified === false)
    store._db.prepare('UPDATE slots SET sha256 = ? WHERE key = ?').run(slot1.sha256, key1)
    store._slotCache.clear()
    const restored = await store.read(key1)
    check('恢复后 verified=true', restored.verified === true)

  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }

  console.log('\n' + '='.repeat(50))
  console.log(`通过 ${pass} / 失败 ${fail}`)
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
