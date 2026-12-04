/**
 * Only one registration can exist — so why does the diagnostics list four?
 *
 * Production state after the 19:20:01 restart:
 *   compaction-hook.json => { via: "sync", installed: true }   (19:20:04)
 *   compaction at 19:20:47 => provider=provider-a, llmStreamCall=true
 *   compaction-hook.jsonl => never created, so our `summarize` never ran
 *
 * The hook installed, the backend compacted, and our wrapper was never called.
 * The earlier guess was "we hooked a stale generation". cordis rules that out:
 * a second `provide('compaction')` throws
 *
 *   service "compaction" has been registered at <root>
 *
 * so the store cannot hold four live generations. What it CAN hold is one
 * implementation filed under a key that no name resolves to — and a diagnostic
 * that counts it more than once while walking contexts.
 *
 * What this probe establishes:
 *   1. duplicate registration is impossible (so "stale generation" is wrong);
 *   2. a detached isolate table files the impl under a key that `get` cannot
 *      reach, which is the shape the production diagnostics showed;
 *   3. the surviving question is whether the object we hook is the object the
 *      caller uses, which only the running host can answer.
 */

import { loadCordis } from './cordis-loader.mjs'

const loaded = await loadCordis()
if (!loaded) { console.log('SKIP'); process.exit(0) }
const { cordis, cleanup } = loaded
const { Context, Service } = cordis

const ISO = Symbol.for('cordis.isolate')

class Engine extends Service {
  constructor(c, tag) { super(c, 'compaction'); this.tag = tag; this.calls = 0 }
  async summarize() { this.calls++; return { tag: this.tag } }
}

// 1. Duplicate registration is rejected outright.
{
  const root = new Context()
  new Engine(root, 'first')
  let threw = null
  try { new Engine(root, 'second') } catch (e) { threw = e.message }
  console.log('1. duplicate provide:')
  console.log(`   threw: ${threw ?? 'no'}`)
  console.log(`   => store can hold at most one live compaction impl: ${threw !== null}`)
}

// 2. A detached table files it somewhere no name reaches.
{
  const root = new Context()
  const entry = root.extend({ name: 'entry' })
  entry[ISO] = Object.create(null) // detached, as the loader can produce
  const engine = new Engine(entry, 'detached')

  const keys = Reflect.ownKeys(entry.reflect.store)
  console.log('\n2. detached isolate table:')
  console.log(`   store keys: ${keys.map(String).join(', ')}`)
  console.log(`   typeof key: ${typeof keys[0]}`)
  console.log(`   get by name: ${entry.get('compaction', false) === undefined ? 'undefined' : 'FOUND'}`)
  console.log(`   impl.name: ${entry.reflect.store[keys[0]]?.name}`)
  console.log(`   impl.value === engine: ${entry.reflect.store[keys[0]]?.value === engine}`)
}

// 3. Hooking the impl found in the store DOES affect the instance the store
//    holds — the open question is only whether callers resolve that instance.
{
  const root = new Context()
  const entry = root.extend({ name: 'entry' })
  entry[ISO] = Object.create(null)
  const engine = new Engine(entry, 'detached')

  const key = Reflect.ownKeys(entry.reflect.store)[0]
  const impl = entry.reflect.store[key]
  const target = impl.value

  const original = target.summarize
  target.summarize = async function patched(...a) { target.__intercepted = true; return original.apply(target, a) }

  await target.summarize()
  console.log('\n3. patching the store instance:')
  console.log(`   same object as constructed engine: ${target === engine}`)
  console.log(`   intercepted when called directly:  ${target.__intercepted === true}`)
  console.log('   => the patch lands; what is unproven is whether the CALLER')
  console.log('      resolves this same instance. Only the live host can say.')
}

cleanup()


cleanup()
