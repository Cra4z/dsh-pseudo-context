/**
 * Embedding client: URL normalization, probe, failure fallback.
 *
 * The rule this suite protects: a broken or absent embedder must degrade to
 * lexical search, never break recall and never throw into the conversation.
 *
 * Run: node test/embed.mjs
 */
import { createServer } from 'node:http'
import { EmbeddingClient, embeddingsUrl } from '../lib/embed.js'

let pass = 0
let fail = 0
function check(label, ok, detail) {
  if (ok) {
    pass++
    console.log(`  ok   ${label}`)
  } else {
    fail++
    console.log(`  FAIL ${label}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

console.log('== 1. URL normalization ==')
{
  const cases = [
    ['http://127.0.0.1:8080', 'http://127.0.0.1:8080/v1/embeddings'],
    ['http://127.0.0.1:8080/', 'http://127.0.0.1:8080/v1/embeddings'],
    ['http://127.0.0.1:8080/v1', 'http://127.0.0.1:8080/v1/embeddings'],
    ['http://127.0.0.1:8080/v1/', 'http://127.0.0.1:8080/v1/embeddings'],
    ['http://127.0.0.1:8080/v1/embeddings', 'http://127.0.0.1:8080/v1/embeddings'],
    ['127.0.0.1:8080', 'http://127.0.0.1:8080/v1/embeddings'],
    ['localhost:11434', 'http://localhost:11434/v1/embeddings'],
    ['https://api.example.com/v1', 'https://api.example.com/v1/embeddings'],
    ['', null],
    ['   ', null],
    [undefined, null],
    [null, null],
  ]
  for (const [input, expected] of cases) {
    const got = embeddingsUrl(input)
    check(`${JSON.stringify(input)} → ${expected}`, got === expected, `got ${got}`)
  }
}

console.log('\n== 2. unconfigured client is inert, not broken ==')
{
  const client = new EmbeddingClient({}, {})
  check('configured is false', client.configured === false)
  check('usable is false', client.usable === false)
  const probed = await client.probe()
  check('probe returns false', probed === false)
  check('reason names the cause', client.reason === 'no embedding baseUrl configured', client.reason)
  const vec = await client.embed('anything')
  check('embed returns null', vec === null)
  const d = client.describe()
  check('describe has no endpoint', d.endpoint === null, JSON.stringify(d))
}

console.log('\n== 3. live server: happy path ==')
let server
let port
let requestCount = 0
let lastAuth = null

function startServer(handler) {
  return new Promise((resolve) => {
    server = createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port
      resolve()
    })
  })
}

function stopServer() {
  return new Promise((resolve) => server.close(resolve))
}

await startServer((req, res) => {
  requestCount++
  lastAuth = req.headers.authorization ?? null
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    let parsed = {}
    try { parsed = JSON.parse(body) } catch { /* keep empty */ }
    const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input]
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({
      data: inputs.map((_, i) => ({ embedding: [0.1 * (i + 1), 0.2, 0.3, 0.4], index: i })),
      model: 'fake-embed',
    }))
  })
})

{
  const client = new EmbeddingClient({
    baseUrl: `127.0.0.1:${port}`,
    apiKey: 'test-key',
    model: 'fake-embed',
  }, {})
  check('configured is true', client.configured === true)
  check('usable before probe is false', client.usable === false)
  const probed = await client.probe()
  check('probe succeeds', probed === true, client.reason)
  check('usable after probe', client.usable === true)
  check('dim recorded', client.dim === 4, String(client.dim))
  check('API key was sent', lastAuth === 'Bearer test-key', String(lastAuth))

  const vec = await client.embed('hello world')
  check('embed returns a vector', vec instanceof Float32Array)
  check('vector length matches dim', vec.length === 4, String(vec.length))
  check('describe reports endpoint', client.describe().endpoint === `127.0.0.1:${port}`)

  // Probing twice must not re-hit the network.
  const before = requestCount
  await client.probe()
  await client.probe()
  check('probe is cached', requestCount === before, `${requestCount} vs ${before}`)
}

console.log('\n== 4. dimension mismatch disables rather than corrupts ==')
{
  const client = new EmbeddingClient({ baseUrl: `127.0.0.1:${port}`, dim: 8 }, {})
  const probed = await client.probe()
  check('probe fails on dim mismatch', probed === false)
  check('reason names both sizes', /4-dim/.test(client.reason) && /dim=8/.test(client.reason), client.reason)
  const vec = await client.embed('x')
  check('embed returns null', vec === null)
}

await stopServer()

console.log('\n== 5. unreachable endpoint degrades, never throws ==')
{
  const warnings = []
  // Port 1 is reserved and never listening.
  const client = new EmbeddingClient({ baseUrl: '127.0.0.1:1' }, { warn: (m) => warnings.push(m) })
  let threw = null
  let probed
  try {
    probed = await client.probe()
  } catch (e) {
    threw = e
  }
  check('probe does not throw', threw === null, threw?.message)
  check('probe returns false', probed === false)
  check('state is disabled', client.state === 'disabled', client.state)
  check('a warning was logged', warnings.length === 1, String(warnings.length))
  check('warning mentions fallback', /falls back to lexical/.test(warnings[0] ?? ''), warnings[0])
}

console.log('\n== 6. server returning garbage degrades ==')
await startServer((req, res) => {
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify({ data: [{ embedding: 'not-an-array' }] }))
})
{
  const client = new EmbeddingClient({ baseUrl: `127.0.0.1:${port}` }, {})
  const probed = await client.probe()
  check('probe rejects non-array embedding', probed === false, client.reason)
  check('reason mentions non-array', /non-array/.test(client.reason), client.reason)
}
await stopServer()

console.log('\n== 7. server returning non-numeric components degrades ==')
await startServer((req, res) => {
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify({ data: [{ embedding: [0.1, 'x', 0.3] }] }))
})
{
  const client = new EmbeddingClient({ baseUrl: `127.0.0.1:${port}` }, {})
  const probed = await client.probe()
  check('probe rejects non-numeric', probed === false, client.reason)
  check('reason mentions non-numeric', /non-numeric/.test(client.reason), client.reason)
}
await stopServer()

console.log('\n== 8. HTTP error degrades with the status in the reason ==')
await startServer((req, res) => {
  res.statusCode = 400
  res.end('model is not an embedding model')
})
{
  const client = new EmbeddingClient({ baseUrl: `127.0.0.1:${port}` }, {})
  const probed = await client.probe()
  check('probe rejects HTTP 400', probed === false, client.reason)
  check('reason carries the status', /HTTP 400/.test(client.reason), client.reason)
  check('reason carries the server text', /not an embedding model/.test(client.reason), client.reason)
}
await stopServer()

console.log('\n== 9. wrong input count degrades ==')
await startServer((req, res) => {
  res.setHeader('content-type', 'application/json')
  // Returns two vectors for one input.
  res.end(JSON.stringify({ data: [{ embedding: [1, 2] }, { embedding: [3, 4] }] }))
})
{
  const client = new EmbeddingClient({ baseUrl: `127.0.0.1:${port}` }, {})
  const probed = await client.probe()
  check('probe rejects a count mismatch', probed === false, client.reason)
}
await stopServer()

console.log('\n== 10. one failed query disables the path for the process ==')
await startServer((req, res) => {
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify({ data: [{ embedding: [0.5, 0.5] }] }))
})
{
  const client = new EmbeddingClient({ baseUrl: `127.0.0.1:${port}` }, {})
  check('probe ok', (await client.probe()) === true)
  check('embed ok', (await client.embed('first')) !== null)

  // Now make the server fail.
  await stopServer()
  await startServer((req, res) => {
    res.statusCode = 500
    res.end('boom')
  })
  // Point the client at the new port by rebuilding its URL.
  client.url = embeddingsUrl(`127.0.0.1:${port}`)

  const second = await client.embed('second')
  check('failed embed returns null', second === null)
  check('state becomes disabled', client.state === 'disabled', client.state)

  const third = await client.embed('third')
  check('subsequent embed stays null', third === null)
  check('no further requests attempted', client.state === 'disabled')
}
await stopServer()

console.log(`\n${'='.repeat(52)}`)
console.log(`通过 ${pass} / 失败 ${fail}`)
process.exit(fail === 0 ? 0 : 1)
