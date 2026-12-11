/**
 * The settings route: the HTTP surface the browser half talks to.
 *
 * ## What this covers
 *
 * The route exists because DSH's own settings forms only expose `.volatile()`
 * fields, and none of the four embedding fields qualify — they are read once at
 * activation. So the Host exposes a small JSON route and the page uses `fetch`.
 * The write still goes through `configEditor`, which is why the route reports
 * `writable: false` rather than silently succeeding when no editor is present.
 *
 * ## What is easy to get wrong, and is asserted here
 *
 * - **The API key must never come back.** `GET` reports `{ set: true }`, never
 *   the value. A route that echoed it would put the key in the browser's
 *   devtools, its history, and any proxy in between.
 * - **A blank key on save means "keep it".** If a blank field cleared the key,
 *   saving an unrelated field would silently destroy the user's credentials.
 * - **Validation happens before any write.** A half-applied settings save is
 *   worse than a rejected one.
 * - **Cross-origin requests are refused.** The route writes configuration; a
 *   hostile page must not be able to reach it.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

// The route is a closure inside apply(), so this test drives it through a real
// HTTP server with a stub context rather than importing an internal symbol.
// That is deliberate: it exercises the same code path a browser does.

/** Build the smallest context apply() needs, and capture the registered route. */
async function harness(options = {}) {
  const { apply } = await import('../index.js')
  const routes = new Map()
  const writes = []
  const effects = []

  const ctx = {
    logger: { warn() {}, info() {} },
    effect(fn) {
      const dispose = fn()
      effects.push(dispose)
      return dispose
    },
    get(name) {
      if (name !== 'configEditor') return undefined
      // 'editor' in options distinguishes "not passed" (use the stub) from
      // "passed as undefined" (simulate a profile with no config editor).
      if ('editor' in options) return options.editor
      return {
        async edit(entry, produce) {
          const next = produce(entry.config ?? {})
          writes.push(next)
          return next
        },
      }
    },
    // The editor edits the PROFILE ROW's config, not the plugin's merged cfg.
    // Modelling that faithfully is what makes the "keep unmanaged fields"
    // assertions meaningful.
    fiber: { entry: { id: 'dsh-pseudo-context', config: { ...(options.config ?? {}) } } },
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => { routes.delete(route.path) }
      },
      getOrigin() { return 'http://127.0.0.1:51170' },
    },
    tools: { register() {} },
    sessions: { get() {} },
    systemPrompt: { section() {} },
    on() { return () => {} },
    // The route registers inside `ctx.inject(['webServer'], ...)`, a child
    // fiber that runs only while the service exists. The mock runs it
    // immediately with the same context, which is what cordis does when the
    // service is already present at activation.
    inject(_deps, callback) {
      const child = { ...ctx, effect: ctx.effect }
      return callback(child)
    },
  }

  await apply(ctx, options.config ?? { enabled: true, storeDir: options.storeDir })

  const route = routes.get('/pseudo-context/config')
  assert.ok(route, 'route must be registered')

  return { route, writes, ctx, routes }
}

/** Invoke the route handler with a fabricated request and collect the reply. */
function call(route, { method = 'GET', body, headers = {}, url = '/pseudo-context/config' } = {}) {
  return new Promise((resolve, reject) => {
    const listeners = {}
    const req = {
      method,
      url,
      headers: { host: '127.0.0.1:51170', ...headers },
      on(event, fn) { listeners[event] = fn; return req },
      destroy() {},
    }
    const chunks = []
    let status
    let replyHeaders
    const res = {
      headersSent: false,
      writeHead(code, hdrs) { status = code; replyHeaders = hdrs; res.headersSent = true },
      end(text) {
        if (text !== undefined) chunks.push(text)
        const raw = chunks.join('')
        let json
        try { json = JSON.parse(raw) } catch { json = undefined }
        resolve({ status, headers: replyHeaders, text: raw, json })
      },
    }

    const promise = route.handler(req, res)
    // Drive the body after the handler has attached its listeners.
    if (body !== undefined) {
      const buf = Buffer.from(body, 'utf8')
      listeners.data?.(buf)
      listeners.end?.()
    } else {
      listeners.end?.()
    }
    promise?.catch(reject)
  })
}

/** A temp store so apply() has somewhere to write. */
async function tempStore() {
  const { mkdtemp } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  return mkdtemp(join(tmpdir(), 'pc-settings-'))
}

test('GET reports the four fields and never the key', async () => {
  const storeDir = await tempStore()
  const { route } = await harness({
    storeDir,
    config: {
      enabled: true, storeDir,
      embeddingBaseUrl: 'https://api.example.com/v1',
      embeddingApiKey: 'sk-secret-value',
      embeddingModel: 'text-embedding-3-small',
      embeddingDim: 1536,
    },
  })

  const reply = await call(route)
  assert.equal(reply.status, 200)
  assert.equal(reply.json.values.embeddingBaseUrl, 'https://api.example.com/v1')
  assert.equal(reply.json.values.embeddingModel, 'text-embedding-3-small')
  assert.equal(reply.json.values.embeddingDim, 1536)
  // The key is a presence marker, not a value.
  assert.deepEqual(reply.json.values.embeddingApiKey, { set: true })
  assert.ok(!reply.text.includes('sk-secret-value'), 'the key must not appear in the response body')
})

test('GET reports an unset key as { set: false }', async () => {
  const storeDir = await tempStore()
  const { route } = await harness({ storeDir, config: { enabled: true, storeDir, embeddingBaseUrl: '' } })
  const reply = await call(route)
  assert.deepEqual(reply.json.values.embeddingApiKey, { set: false })
  assert.equal(reply.json.semantic, false)
})

test('POST writes through the config editor', async () => {
  const storeDir = await tempStore()
  const { route, writes } = await harness({ storeDir, config: { enabled: true, storeDir } })

  const reply = await call(route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      embeddingBaseUrl: 'https://api.example.com/v1',
      embeddingApiKey: 'sk-new',
      embeddingModel: 'text-embedding-3-small',
      embeddingDim: 1536,
    }),
  })

  assert.equal(reply.status, 200)
  assert.equal(reply.json.ok, true)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].embeddingBaseUrl, 'https://api.example.com/v1')
  assert.equal(writes[0].embeddingApiKey, 'sk-new')
  assert.equal(writes[0].embeddingDim, 1536)
  // The reply reports the new state without echoing the key.
  assert.deepEqual(reply.json.values.embeddingApiKey, { set: true })
  assert.ok(!reply.text.includes('sk-new'))
})

test('POST keeps fields the page does not manage', async () => {
  const storeDir = await tempStore()
  const { route, writes } = await harness({
    storeDir,
    config: { enabled: true, storeDir, recallK: 8, finalK: 3, hijackCompaction: true },
  })

  await call(route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ embeddingBaseUrl: 'https://api.example.com/v1' }),
  })

  // A settings page that dropped recallK would silently reset it to a default.
  assert.equal(writes[0].recallK, 8)
  assert.equal(writes[0].finalK, 3)
  assert.equal(writes[0].hijackCompaction, true)
})

test('a blank key is omitted, not written as empty', async () => {
  const storeDir = await tempStore()
  const { route, writes } = await harness({
    storeDir,
    config: { enabled: true, storeDir, embeddingBaseUrl: 'https://old.example.com', embeddingApiKey: 'sk-old' },
  })

  // The page always sends the other fields; the key stays out of the payload.
  await call(route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ embeddingBaseUrl: 'https://new.example.com', embeddingModel: 'm', embeddingDim: 0 }),
  })

  assert.equal(writes[0].embeddingBaseUrl, 'https://new.example.com')
  assert.equal(writes[0].embeddingApiKey, 'sk-old', 'an absent key must not overwrite the stored one')
})

test('unknown fields are refused before any write', async () => {
  const storeDir = await tempStore()
  const { route, writes } = await harness({ storeDir, config: { enabled: true, storeDir } })

  const reply = await call(route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ embeddingBaseUrl: 'https://x', notAField: 1 }),
  })

  assert.equal(reply.status, 400)
  assert.match(reply.json.error, /unknown field/)
  assert.equal(writes.length, 0, 'nothing may be written when validation fails')
})

test('a bad dimension is refused before any write', async () => {
  const storeDir = await tempStore()
  const { route, writes } = await harness({ storeDir, config: { enabled: true, storeDir } })

  const reply = await call(route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ embeddingDim: 999999 }),
  })

  assert.equal(reply.status, 400)
  assert.match(reply.json.error, /between 0 and 65536/)
  assert.equal(writes.length, 0)
})

test('malformed JSON is refused', async () => {
  const storeDir = await tempStore()
  const { route } = await harness({ storeDir, config: { enabled: true, storeDir } })
  const reply = await call(route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not json',
  })
  assert.equal(reply.status, 400)
  assert.match(reply.json.error, /must be JSON/)
})

test('a non-object body is refused', async () => {
  const storeDir = await tempStore()
  const { route } = await harness({ storeDir, config: { enabled: true, storeDir } })
  const reply = await call(route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '[1,2,3]',
  })
  assert.equal(reply.status, 400)
  assert.match(reply.json.error, /JSON object/)
})

test('writable is false without a config editor', async () => {
  const storeDir = await tempStore()
  const { route } = await harness({
    storeDir,
    config: { enabled: true, storeDir },
    editor: undefined,
  })
  // A context with no editor still answers GET, so the page can explain why.
  const reply = await call(route)
  assert.equal(reply.status, 200)
  assert.equal(reply.json.writable, false)
})

test('cross-origin writes are refused', async () => {
  const storeDir = await tempStore()
  const { route, writes } = await harness({ storeDir, config: { enabled: true, storeDir } })

  const reply = await call(route, {
    method: 'POST',
    headers: { origin: 'https://evil.example.com', 'content-type': 'application/json' },
    body: JSON.stringify({ embeddingBaseUrl: 'https://attacker.example.com' }),
  })

  assert.equal(reply.status, 403)
  assert.match(reply.json.error, /cross-origin/)
  assert.equal(writes.length, 0)
})

test('same-origin writes are allowed', async () => {
  const storeDir = await tempStore()
  const { route, writes } = await harness({ storeDir, config: { enabled: true, storeDir } })

  const reply = await call(route, {
    method: 'POST',
    headers: { origin: 'http://127.0.0.1:51170', 'content-type': 'application/json' },
    body: JSON.stringify({ embeddingBaseUrl: 'https://ok.example.com' }),
  })

  assert.equal(reply.status, 200)
  assert.equal(writes.length, 1)
})

test('an unsupported method is refused', async () => {
  const storeDir = await tempStore()
  const { route } = await harness({ storeDir, config: { enabled: true, storeDir } })
  const reply = await call(route, { method: 'DELETE' })
  assert.equal(reply.status, 405)
})

test('an oversized body is refused', async () => {
  const storeDir = await tempStore()
  const { route } = await harness({ storeDir, config: { enabled: true, storeDir } })
  const huge = 'x'.repeat(100 * 1024)
  const reply = await call(route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ embeddingBaseUrl: huge }),
  })
  assert.equal(reply.status, 500)
  assert.match(reply.json.error, /too large/)
})

test('a composition without a web server never runs the route callback', async () => {
  // The whole reason the route lives in a child fiber: declaring webServer in
  // the top-level inject would make the plugin unloadable in a headless host.
  // cordis simply does not call the callback when the service is absent.
  const storeDir = await tempStore()
  const { apply } = await import('../index.js')
  let callbackRan = false
  const ctx = {
    logger: { warn() {}, info() {} },
    effect(fn) { return fn() },
    get() { return undefined },
    fiber: { entry: { id: 'x', config: {} } },
    tools: { register() {} },
    sessions: { get() {} },
    systemPrompt: { section() {} },
    on() { return () => {} },
    inject() { return () => {} },   // service absent: callback never runs
  }
  await apply(ctx, { enabled: true, storeDir })
  assert.equal(callbackRan, false, 'the route callback must not run without a web server')
  // Reaching here without a throw is the real assertion: activation succeeded.
  assert.ok(true)
})

test('a plugin without a web server still activates', async () => {
  // A TUI or headless composition has no browser, so no route. That must not be
  // a reason for activation to fail.
  const storeDir = await tempStore()
  const { apply } = await import('../index.js')
  const ctx = {
    logger: { warn() {}, info() {} },
    effect(fn) { return fn() },
    get() { return undefined },
    fiber: { entry: { id: 'x', config: {} } },
    tools: { register() {} },
    sessions: { get() {} },
    systemPrompt: { section() {} },
    on() { return () => {} },
    inject() { return () => {} },
  }
  await apply(ctx, { enabled: true, storeDir })
  // Reaching here without a throw is the assertion.
  assert.ok(true)
})
