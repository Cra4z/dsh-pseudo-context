/**
 * Resolve the real cordis runtime from the DSH `app.asar`.
 *
 * The plugin is dependency-free and must not import cordis, but tests need a
 * genuine `Context`/`Service` to exercise load ordering. cordis ships only
 * inside the Electron archive, so unpack the two packages it needs into a
 * temporary scope and import from there.
 *
 * Returns `null` when the archive is unavailable (non-DSH machines), letting
 * a test skip instead of fail.
 */

import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

const ASAR = join(
  process.env.LOCALAPPDATA ?? '',
  'Programs', 'DeepSeek Harness', 'resources', 'app.asar',
)

/**
 * Read files out of an asar archive.
 *
 * asar is a pickle: `[u32 4][u32 payloadSize][u32 jsonLen][u32 jsonLen2]`,
 * then the JSON directory, padded to 4 bytes, then the file data.
 */
function asarReader(archive) {
  const fd = openSync(archive, 'r')
  const head = Buffer.alloc(16)
  readSync(fd, head, 0, 16, 0)
  const payloadSize = head.readUInt32LE(4)
  const jsonLen = head.readUInt32LE(12)
  const jsonBuf = Buffer.alloc(jsonLen)
  readSync(fd, jsonBuf, 0, jsonLen, 16)
  const tree = JSON.parse(jsonBuf.toString('utf8'))
  const dataOffset = 8 + payloadSize

  function dirNode(rel) {
    let n = tree
    for (const p of rel.split('/').filter(Boolean)) {
      n = n.files?.[p]
      if (!n) throw new Error('asar miss: ' + rel)
    }
    return n
  }

  return {
    read(rel) {
      const n = dirNode(rel)
      const b = Buffer.alloc(Number(n.size))
      readSync(fd, b, 0, Number(n.size), dataOffset + Number(n.offset))
      return b
    },
    list(rel) {
      const out = []
      const walk = (node, prefix) => {
        for (const [k, v] of Object.entries(node.files ?? {})) {
          const p = prefix + '/' + k
          if (v.files) walk(v, p)
          else out.push(p)
        }
      }
      walk(dirNode(rel), rel)
      return out
    },
    close() { closeSync(fd) },
  }
}

/** Unpack a package's runtime JS into `<scope>/node_modules/<name>`. */
function unpack(scope, reader, name) {
  const rel = 'dsh/node_modules/' + name
  for (const file of reader.list(rel)) {
    if (!/(package\.json|\.(js|mjs|cjs))$/.test(file)) continue
    const dest = join(scope, 'node_modules', file.slice('dsh/node_modules/'.length))
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, reader.read(file))
  }
}

/** Best-effort temp cleanup; a lingering handle must not fail a test. */
function cleanupScope(scope) {
  if (!scope) return
  try { rmSync(scope, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {}
}

/**
 * Import cordis, unpacking it first if necessary.
 *
 * @returns {Promise<{cordis: object, cleanup: () => void} | null>}
 */
export async function loadCordis() {
  if (!existsSync(ASAR)) return null

  let reader = null
  let scope = null
  try {
    reader = asarReader(ASAR)
    scope = mkdtempSync(join(tmpdir(), 'pc-scope-'))
    unpack(scope, reader, '@deepseek-ai/cordis')
    unpack(scope, reader, '@deepseek-ai/cosmokit')
    const entry = join(scope, 'node_modules', '@deepseek-ai', 'cordis', 'lib', 'index.js')
    const cordis = await import('file:///' + entry.replace(/\\/g, '/'))
    const captured = scope
    return {
      cordis,
      cleanup() {
        try { reader.close() } catch {}
        cleanupScope(captured)
      },
    }
  } catch {
    try { reader?.close() } catch {}
    cleanupScope(scope)
    return null
  }
}
