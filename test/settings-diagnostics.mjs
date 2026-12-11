/**
 * Diagnostics: the settings page must be able to say what is broken.
 *
 * ## The problem this solves
 *
 * This plugin fails silently on purpose. A dead embedding endpoint does not
 * throw — recall falls back to lexical search and still answers. That is the
 * right behaviour for a reply and the wrong behaviour for a user trying to work
 * out why recall feels weak.
 *
 * From the outside, these three states are indistinguishable:
 *
 *   1. the plugin never loaded;
 *   2. the plugin loaded but its endpoint is dead;
 *   3. the plugin is fine and the question was a bad match.
 *
 * A single green light hides which one you are in. So `GET /pseudo-context/config`
 * returns one check per subsystem, each with its own state and, when it fails,
 * what to do. These tests pin that structure down.
 *
 * ## What is asserted
 *
 * - every check has an `id`, a `state`, and a `detail`;
 * - a failing check carries a `hint`, because "it is broken" without "here is
 *   what to change" is the same dead end as silence;
 * - the states are distinct: `off` is not `fail`, and an unconfigured endpoint
 *   is not an error;
 * - probing is opt-in, so opening the page does not cost a network round trip.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Build a context, register the route, and return it. */
async function harness(options = {}) {
  const { apply } = await import('../index.js')
  const routes = new Map()
  const ctx = {
    logger: { warn() {}, info() {} },
    effect(fn) { return fn() },
    get(name) {
      if (name !== 'configEditor') return undefined
      if ('editor' in options) return options.editor
      return { async edit(_entry, produce) { return produce({}) } }
    },
    fiber: { entry: { id: 'dsh-pseudo-context', config: { ...(options.config ?? {}) } } },
    webServer: {
      register(route) { routes.set(route.path, route); return () => {} },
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
  await apply(ctx, { enabled: true, storeDir: options.storeDir, ...(options.config ?? {}) })
  const route = routes.get('/pseudo-context/config')
  assert.ok(route, 'route must be registered')
  return route
}

/** GET the route and return the parsed body. */
function get(route, query = '') {
  return new Promise((resolve, reject) => {
    const req = { method: 'GET', url: `/pseudo-context/config${query}`, headers: {}, on() { return req }, destroy() {} }
    const chunks = []
    const res = {
      headersSent: false,
      writeHead() { res.headersSent = true },
      end(text) { chunks.push(text ?? ''); resolve(JSON.parse(chunks.join(''))) },
    }
    req.on = (event, fn) => { if (event === 'end') fn(); return req }
    Promise.resolve(route.handler(req, res)).catch(reject)
  })
}

/** A fresh store directory. */
const tempStore = () => mkdtemp(join(tmpdir(), 'pc-diag-'))

test('every check has an id, a state and a detail', async () => {
  const route = await harness({ storeDir: await tempStore() })
  const body = await get(route)
  assert.ok(Array.isArray(body.diagnostics), 'diagnostics must be an array')
  assert.ok(body.diagnostics.length > 0, 'there must be at least one check')
  for (const check of body.diagnostics) {
    assert.equal(typeof check.id, 'string', `check ${JSON.stringify(check)} needs an id`)
    assert.ok(['ok', 'warn', 'fail', 'off'].includes(check.state), `unknown state ${check.state}`)
    assert.equal(typeof check.detail, 'string')
    assert.ok(check.detail.length > 0, `check ${check.id} needs a detail`)
  }
})

test('the four subsystems are always reported', async () => {
  const route = await harness({ storeDir: await tempStore() })
  const body = await get(route)
  const ids = body.diagnostics.map((c) => c.id)
  // Host, config, hook, archive, embedding: each can fail on its own, and a
  // missing entry is indistinguishable from a passing one to a reader.
  for (const id of ['host', 'config', 'hook', 'archive', 'embedding']) {
    assert.ok(ids.includes(id), `missing diagnostic "${id}" (got ${ids.join(', ')})`)
  }
})

test('every failing check carries a hint', async () => {
  const route = await harness({ storeDir: await tempStore(), editor: undefined })
  const body = await get(route)
  for (const check of body.diagnostics) {
    if (check.state === 'fail' || check.state === 'warn') {
      assert.equal(typeof check.hint, 'string', `check ${check.id} is ${check.state} without a hint`)
      assert.ok(check.hint.length > 0)
    }
  }
})

test('an unconfigured endpoint is "off", not "fail"', async () => {
  const route = await harness({ storeDir: await tempStore() })
  const body = await get(route)
  const embedding = body.diagnostics.find((c) => c.id === 'embedding')
  // "You have not configured this" is not an error. Reporting it as one would
  // train the user to ignore the panel.
  assert.equal(embedding.state, 'off')
  assert.match(embedding.detail, /no embedding endpoint/i)
  assert.match(embedding.hint, /lexical/i)
})

test('a missing config editor is a failure with a remedy', async () => {
  const route = await harness({ storeDir: await tempStore(), editor: undefined })
  const body = await get(route)
  const config = body.diagnostics.find((c) => c.id === 'config')
  assert.equal(config.state, 'fail')
  assert.match(config.hint, /cordis\.patch\.yml/)
})

test('the host check always passes when the route answers', async () => {
  const route = await harness({ storeDir: await tempStore() })
  const body = await get(route)
  const host = body.diagnostics.find((c) => c.id === 'host')
  // Reaching this route proves the Host half is loaded. If it were not, there
  // would be no response at all — which is why the page also has to handle a
  // failed fetch as "the plugin is not running".
  assert.equal(host.state, 'ok')
})

test('an empty archive warns rather than fails', async () => {
  const route = await harness({ storeDir: await tempStore() })
  const body = await get(route)
  const archive = body.diagnostics.find((c) => c.id === 'archive')
  assert.equal(archive.state, 'warn')
  assert.match(archive.detail, /empty/i)
})

test('probing is opt-in', async () => {
  const route = await harness({
    storeDir: await tempStore(),
    config: { embeddingBaseUrl: 'https://api.example.com/v1', embeddingApiKey: 'k', embeddingModel: 'm', embeddingDim: 8 },
  })

  const without = await get(route)
  const embeddingOff = without.diagnostics.find((c) => c.id === 'embedding')
  // Opening a settings page must not make a network call to a third party.
  assert.match(embeddingOff.detail, /not probed/i)

  // With ?probe=1 it does make the call — and fails fast against a host that
  // does not resolve. Either state is acceptable; what matters is that the
  // detail changed, proving the probe actually ran.
  const withProbe = await get(route, '?probe=1')
  const embeddingOn = withProbe.diagnostics.find((c) => c.id === 'embedding')
  assert.notEqual(embeddingOn.detail, embeddingOff.detail)
})

test('hijack disabled is a warning, not a failure', async () => {
  const route = await harness({
    storeDir: await tempStore(),
    config: { hijackCompaction: false },
  })
  const body = await get(route)
  const hook = body.diagnostics.find((c) => c.id === 'hook')
  assert.equal(hook.state, 'warn')
  assert.match(hook.hint, /hijackCompaction/)
})

test('states stay within the declared vocabulary', async () => {
  const route = await harness({ storeDir: await tempStore(), editor: undefined })
  const body = await get(route)
  const seen = new Set(body.diagnostics.map((c) => c.state))
  for (const state of seen) assert.ok(['ok', 'warn', 'fail', 'off'].includes(state))
  // The page maps each state to a colour; an unknown one would render blank.
  assert.ok(seen.size >= 2, 'the panel must distinguish at least two states')
})
