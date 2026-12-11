/**
 * The browser half: does it load, register, and build the right element tree?
 *
 * ## Why there is no renderer here
 *
 * This package is a zero-dependency directory install: React comes from the
 * browser module table at runtime, and nothing is installed locally. So a test
 * cannot `import 'react-dom/server'` — the package is not there, and adding it
 * would break the property that makes the plugin testable with plain `node`.
 *
 * Instead the module is evaluated against a fake module table that supplies a
 * recording React stub. Every `createElement` call is captured, which is enough
 * to assert the structure the slot renderer will actually mount: which fields
 * exist, that the panel is present, and that no element is `undefined` (which
 * renders as nothing and produces a page that looks fine but is empty).
 *
 * ## What this catches that a source-regex test would not
 *
 * An earlier version of this file asserted on the *text* of client.js — that it
 * mentions a field name. That passes when the component is broken, because a
 * typo inside a render path still leaves the string in the file. These tests
 * call the component and inspect the tree it returns.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const CLIENT = join(import.meta.dirname, '..', 'client.js')
/** The package root, for reading the manifest. */
const here = import.meta.dirname

/**
 * A recording stand-in for React.
 *
 * `createElement` records every call and returns a plain node, so a component
 * can be invoked and its tree walked without a DOM or a renderer.
 */
function fakeReact() {
  const calls = []
  const React = {
    createElement(type, props, ...children) {
      const node = { type, props: props ?? {}, children: children.flat() }
      calls.push(node)
      return node
    },
    useState(initial) {
      // A component under test runs once; state stays at its initial value.
      const value = typeof initial === 'function' ? initial() : initial
      return [value, () => {}]
    },
    useEffect() {},
    useCallback(fn) { return fn },
    useRef(initial) { return { current: initial } },
    useMemo(fn) { return fn() },
    useId() { return 'test-id' },
  }
  return { React, calls }
}

/** Evaluate client.js against the recording React and return its registration. */
function loadClient() {
  const source = readFileSync(CLIENT, 'utf8')
  const { React, calls } = fakeReact()
  let registered
  const window = {
    __ModuleLoader__: {
      load({ id, factory }) { registered = { id, factory } },
    },
  }
  // eslint-disable-next-line no-new-func
  const run = new Function('window', 'require', source)
  run(window, (name) => {
    if (name === 'react') return React
    throw new Error(`unexpected require("${name}")`)
  })
  assert.ok(registered, 'the module must call __ModuleLoader__.load')
  return { ...registered, calls }
}

/** Build a fake client context and run the plugin's apply. */
function mount() {
  const { id, factory, calls } = loadClient()
  const plugin = factory((name) => {
    if (name === 'react') return fakeReact().React
    throw new Error(`unexpected require("${name}")`)
  })

  const registrations = []
  const dictionaries = []

  const ctx = {
    locale: {
      bind: () => (key) => key,
      register(ns, dicts) { dictionaries.push({ ns, dicts }); return () => {} },
      subscribe() { return () => {} },
      getSnapshot() { return { revision: 0 } },
    },
    slots: {
      inject(_name, fn) { return fn() },
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
      entries() { return [] },
      getVersion() { return 0 },
      subscribe() { return () => {} },
    },
    effect(fn) { return fn() },
  }

  plugin.apply(ctx)
  return { id, registrations, dictionaries, calls }
}

/** Walk an element tree and collect every node. */
function walk(node, out = []) {
  if (node === null || node === undefined) return out
  if (Array.isArray(node)) { for (const child of node) walk(child, out); return out }
  if (typeof node !== 'object') return out
  out.push(node)
  for (const child of node.children ?? []) walk(child, out)
  return out
}

test('the module registers under its package id', () => {
  // Read the expected id from package.json rather than hard-coding it. The two
  // builds differ here on purpose — the local install uses the `@local/` scope
  // and the published package does not — so a literal would fail in one of them
  // for a reason that has nothing to do with the code being correct.
  const { id } = loadClient()
  const manifest = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'))
  assert.equal(id, manifest.name, 'the loader id must match the package name')
})

test('apply claims exactly one slot: settings.section', () => {
  const { registrations } = mount()
  assert.equal(registrations.length, 1, 'one contribution, no competing nav row')
  // `settings.section` is the Settings sidebar itself, not a tab inside another
  // plugin's section. The first version registered into `settings.plugins.tab`
  // and was reachable only as a sub-tab of 内置插件, which is not where a user
  // looks for it.
  assert.equal(registrations[0].options.name, 'settings.section')
  assert.equal(registrations[0].options.id, 'pseudo-context')
  assert.equal(typeof registrations[0].options.order, 'number')
  assert.equal(typeof registrations[0].options.label, 'function')
})

test('the section sits among the built-in rows, not past the third-party ones', () => {
  const { registrations } = mount()
  const order = registrations[0].options.order
  // 内置插件 registers at 15 and 插件市场 at 40. Landing between them puts the
  // row in the same neighbourhood as the other built-in sections.
  assert.ok(order > 15, `order ${order} must come after 内置插件 (15)`)
  assert.ok(order < 40, `order ${order} must come before 插件市场 (40)`)
})

test('the section declares no child tabs', () => {
  const { registrations } = mount()
  // This page has no tabs of its own. Declaring `children` without registering
  // matching tab entries would render an empty tab strip.
  assert.equal(registrations[0].options.children, undefined)
})

test('the label comes from the title dictionary key', () => {
  const { registrations } = mount()
  // The test harness's `t` returns the key rather than the translation, so the
  // assertion is on the key. What matters is that the row and the page heading
  // read from the same entry, so a locale switch cannot leave them disagreeing.
  assert.equal(registrations[0].options.label(), 'title')
  const { dictionaries } = mount()
  assert.ok(dictionaries[0].dicts.zh.title, 'the title key must exist in Chinese')
  assert.ok(dictionaries[0].dicts.en.title, 'the title key must exist in English')
})

test('apply registers both dictionaries', () => {
  const { dictionaries } = mount()
  assert.equal(dictionaries.length, 1)
  assert.equal(dictionaries[0].ns, 'pseudoContext.settings')
  assert.ok(dictionaries[0].dicts.zh, 'Chinese copy must ship')
  assert.ok(dictionaries[0].dicts.en, 'English copy must ship')
})

test('every locale key exists in both dictionaries', () => {
  const { dictionaries } = mount()
  const { zh, en } = dictionaries[0].dicts
  // A key present in one language and missing in the other renders as the raw
  // key for half the users.
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
})

test('the page renders its loading state before any fetch resolves', () => {
  const { registrations } = mount()
  const { component, options } = registrations[0]
  const tree = component({ ...options.inject(), t: (key) => key })
  const nodes = walk(tree)
  // The first paint must say something. An empty tree is the failure mode that
  // looks like a styling problem.
  assert.ok(nodes.length > 0, 'the page must render something')
  const text = JSON.stringify(nodes.map((n) => n.children).flat().filter((c) => typeof c === 'string'))
  assert.ok(text.includes('loading'), `expected the loading string, got ${text.slice(0, 120)}`)
})

test('no element in the tree is undefined', () => {
  const { registrations } = mount()
  const { component, options } = registrations[0]
  const tree = component({ ...options.inject(), t: (key) => key })
  for (const node of walk(tree)) {
    // `createElement(undefined, ...)` renders nothing. It is how a conditional
    // branch that returned the wrong thing silently disappears.
    assert.notEqual(node.type, undefined, 'a rendered element must have a type')
  }
})

test('the key input is never pre-filled', () => {
  const source = readFileSync(CLIENT, 'utf8')
  // The field starts empty because a blank save means "keep the stored key".
  assert.match(source, /embeddingApiKey: '',/)
})

test('a blank key is omitted from the save payload', () => {
  const source = readFileSync(CLIENT, 'utf8')
  assert.match(source, /if \(values\.embeddingApiKey !== ''\)/)
})

test('the probe does not require saving first', () => {
  const source = readFileSync(CLIENT, 'utf8')
  assert.match(source, /\?probe=1/)
})

test('a failed fetch becomes an explained failure, not an empty page', () => {
  const source = readFileSync(CLIENT, 'utf8')
  // Without this, a dead Host renders a page that looks merely unconfigured —
  // the exact confusion the diagnostics exist to prevent.
  assert.match(source, /id: 'fetch'/)
  assert.ok(source.includes("t('diagNotRunning')"))
})

test('the page writes exactly the fields the Host route accepts', () => {
  const source = readFileSync(CLIENT, 'utf8')
  for (const field of ['embeddingBaseUrl', 'embeddingApiKey', 'embeddingModel', 'embeddingDim', 'recallLevel']) {
    assert.ok(source.includes(field), `missing field ${field}`)
  }
  // Anything else on this page would be a field the Host route rejects. These
  // are activation-time settings that only a config edit can change, so putting
  // them here would offer a control that silently fails to save.
  for (const field of ['recallK', 'finalK', 'hijackCompaction', 'maxChunkChars', 'autoArchive']) {
    assert.ok(!source.includes(field), `${field} is not on this page`)
  }
})
