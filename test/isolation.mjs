/**
 * Cross-conversation isolation.
 *
 * The requirement is blunt: nobody who asks about their own context should get
 * a neighbour's context back. That makes every isolation bug a data leak, not
 * a quality regression, so these cases attack the boundary rather than the
 * happy path.
 *
 * The failure this suite exists to prevent is *fail-open* isolation. The first
 * implementation resolved the caller with `exec?.agent?.session?.id ?? null`
 * and then read `null` as "search every session". A caller whose identity was
 * missing — which the tool contract permits, since `agent` is optional — would
 * silently receive another conversation's text. Every path here must fail
 * closed instead: no identity, no answer.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ArchiveStore } from '../lib/store.js'
import { LexicalIndex } from '../lib/lexical.js'
import { cosineTopK } from '../lib/index.js'

let pass = 0, fail = 0
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ✅ ${name}`) }
  else { fail++; console.log(`  ❌ ${name}${detail ? '\n       ' + detail : ''}`) }
}

const root = await mkdtemp(join(tmpdir(), 'pctx-isolation-'))
const dir = join(root, 'store')
const store = await new ArchiveStore(dir).open()

// Two conversations with overlapping vocabulary — the hard case, because a
// naive lexical search would happily return the other one's chunks.
const ALPHA = 'session-alpha'
const BETA = 'session-beta'

const alphaTexts = [
  'Project Alpha：the topic方案，决定使用 quant-a 量化，budget 6GB。',
  'Project Alpha：上下文溢出存到 RAG，用 bge-m3 嵌入，1024 维。',
  'Project Alpha：延迟目标是 100 ms/token，召回必须小于 40 ms。',
]
const betaTexts = [
  'Project Beta：the topic方案完全不同，决定使用 quant-b 量化，budget 24GB。',
  'Project Beta：上下文溢出存到向量库，用别的嵌入模型，768 维。',
  'Project Beta：延迟目标是 50 ms/token，召回可以放宽到 80 ms。',
]

const alphaKeys = []
const betaKeys = []
for (let i = 0; i < alphaTexts.length; i++) {
  const s = await store.put({ sessionId: ALPHA, turn: i + 1, step: 1, chunkId: 0, text: alphaTexts[i], tokenStart: 0 })
  alphaKeys.push(s.key)
}
for (let i = 0; i < betaTexts.length; i++) {
  const s = await store.put({ sessionId: BETA, turn: i + 1, step: 1, chunkId: 0, text: betaTexts[i], tokenStart: 0 })
  betaKeys.push(s.key)
}

const lexical = new LexicalIndex()
for (const [k, t] of [...alphaKeys.map((k, i) => [k, alphaTexts[i]]), ...betaKeys.map((k, i) => [k, betaTexts[i]])]) {
  lexical.add(k, t)
}

try {
  console.log('== 1. keysForSession 边界 ==')
  {
    check('alpha 只含自己的 key', [...store.keysForSession(ALPHA)].every(k => alphaKeys.includes(k)))
    check('alpha 数量正确', store.keysForSession(ALPHA).size === 3)
    check('beta 数量正确', store.keysForSession(BETA).size === 3)
    check('两个集合不相交', [...store.keysForSession(ALPHA)].every(k => !store.keysForSession(BETA).has(k)))
    check('空字符串返回空集（不是全部）', store.keysForSession('').size === 0)
    check('null 返回空集（不是全部）', store.keysForSession(null).size === 0)
    check('undefined 返回空集（不是全部）', store.keysForSession(undefined).size === 0)
    check('不存在的会话返回空集', store.keysForSession('session-nope').size === 0)
  }

  console.log('\n== 2. 词法检索不跨会话（最危险的一条）==')
  {
    // 查询词在两个会话里都出现，只有过滤生效才不会串
    const q = 'the topic memory'
    const alphaOnly = lexical.search(q, 10, (k) => alphaKeys.includes(k))
    check('alpha 的查询只返回 alpha 的块', alphaOnly.length > 0 && alphaOnly.every(h => alphaKeys.includes(h.key)),
      JSON.stringify(alphaOnly.map(h => h.key.slice(0, 8))))

    const betaOnly = lexical.search(q, 10, (k) => betaKeys.includes(k))
    check('beta 的查询只返回 beta 的块', betaOnly.length > 0 && betaOnly.every(h => betaKeys.includes(h.key)))

    const overlap = alphaOnly.filter(a => betaOnly.some(b => b.key === a.key))
    check('两次结果零交集', overlap.length === 0, `交集 ${overlap.length}`)

    // 关键：过滤在评分内，而不是排序后。若先排序再过滤，
    // 邻居的高分块会挤掉自己的块，导致自己反而查不到。
    const empty = lexical.search(q, 10, () => false)
    check('filter 全拒绝时返回空（不是回退到全部）', empty.length === 0)
  }

  console.log('\n== 3. 过滤在评分内，不占用 top-k 预算 ==')
  {
    // 构造：beta 的块与查询高度匹配，alpha 的块匹配度低。
    // 若先取 top-k 再过滤，k 较小时 alpha 会被 beta 挤出，返回空。
    const q = '完全不同的 24GB 768 维 50 ms/token'
    const filtered = lexical.search(q, 2, (k) => alphaKeys.includes(k))
    check('k=2 且只有 alpha 可读时仍能返回 alpha 的块', filtered.length > 0,
      '说明过滤发生在评分阶段')
    check('返回的确实都是 alpha', filtered.every(h => alphaKeys.includes(h.key)))
  }

  console.log('\n== 4. 向量检索不跨会话 ==')
  {
    const dim = 8
    const keys = [...alphaKeys, ...betaKeys]
    const matrix = new Float32Array(keys.length * dim)
    // alpha 向量指向 (1,0,...)，beta 指向 (0,1,...)
    for (let i = 0; i < keys.length; i++) {
      matrix[i * dim + (i < alphaKeys.length ? 0 : 1)] = 1
    }
    const idx = { keys, matrix, dim }

    const query = new Float32Array(dim)
    query[0] = 1 // 与 alpha 同向
    query[1] = 1 // 也与 beta 同向，确保两者都高分

    const all = cosineTopK(idx, query, 10)
    check('不过滤时两者都在结果里', all.some(h => alphaKeys.includes(h.key)) && all.some(h => betaKeys.includes(h.key)))

    const alphaOnly = cosineTopK(idx, query, 3, (k) => alphaKeys.includes(k))
    check('过滤后只返回 alpha', alphaOnly.length === 3 && alphaOnly.every(h => alphaKeys.includes(h.key)))

    const none = cosineTopK(idx, query, 10, () => false)
    check('filter 全拒绝时返回空（不是回退到全部）', none.length === 0)
  }

  console.log('\n== 5. recent() 不跨会话 ==')
  {
    const rows = store.recent(50, ALPHA)
    check('recent 只返回 alpha', rows.length === 3 && rows.every(r => r.session_id === ALPHA))
    const none = store.recent(50, 'session-nope')
    check('未知会话返回空数组', none.length === 0)
    check('空字符串会话返回空数组', store.recent(50, '').length === 0)
  }

  console.log('\n== 6. 读取结果与索引声明一致 ==')
  {
    for (const key of alphaKeys) {
      const got = await store.read(key)
      check(`alpha 块 ${key.slice(0, 6)} 读回的 session_id 正确`, got.slot.session_id === ALPHA)
      check(`alpha 块 ${key.slice(0, 6)} 校验通过`, got.verified === true)
    }
  }

  console.log('\n== 7. 同名词不导致串话（文本级验证）==')
  {
    const q = 'the topic'
    const alphaHits = lexical.search(q, 5, (k) => alphaKeys.includes(k))
    for (const h of alphaHits) {
      const got = await store.read(h.key)
      check(`结果 ${h.key.slice(0, 6)} 正文属于 alpha`,
        got.text.includes('Alpha'), got.text.slice(0, 40))
    }
    const betaHits = lexical.search(q, 5, (k) => betaKeys.includes(k))
    for (const h of betaHits) {
      const got = await store.read(h.key)
      check(`结果 ${h.key.slice(0, 6)} 正文属于 beta`,
        got.text.includes('Beta'), got.text.slice(0, 40))
    }
  }

  console.log('\n== 8. 规模下仍隔离 ==')
  {
    // 500 条混合，每个会话 250 条，查询词两边都有
    const big = await new ArchiveStore(join(root, 'big')).open()
    const keysBySession = { A: [], B: [] }
    for (let i = 0; i < 500; i++) {
      const sid = i % 2 === 0 ? 'A' : 'B'
      const s = await big.put({
        sessionId: sid, turn: i, step: 1, chunkId: 0,
        text: `共享关键词 shared keyword 第 ${i} 条 ${sid} 会话`, tokenStart: 0,
      })
      keysBySession[sid].push(s.key)
    }
    const bigLex = new LexicalIndex()
    for (const s of ['A', 'B']) {
      for (const k of keysBySession[s]) {
        const got = await big.read(k)
        bigLex.add(k, got.text)
      }
    }
    const setA = big.keysForSession('A')
    const hitsA = bigLex.search('shared keyword', 20, (k) => setA.has(k))
    check('500 条中 A 只拿到自己的', hitsA.length === 20 && hitsA.every(h => setA.has(h.key)))
    const setB = big.keysForSession('B')
    const hitsB = bigLex.search('shared keyword', 20, (k) => setB.has(k))
    check('A 与 B 结果零交集', !hitsA.some(a => hitsB.some(b => b.key === a.key)))
    big.close()
  }

} finally {
  store.close()
  await new Promise(r => setTimeout(r, 100))
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
}

console.log('\n' + '='.repeat(52))
console.log(`通过 ${pass} / 失败 ${fail}`)
console.log(fail === 0
  ? '✅ 会话隔离是 fail-closed 的，不会查到邻居对话'
  : '❌ 存在跨会话泄露')
process.exit(fail === 0 ? 0 : 1)
