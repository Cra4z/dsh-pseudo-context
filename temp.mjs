/**
 * Temp-directory cleanup for tests.
 *
 * ## The problem this solves
 *
 * Several test files create a temp directory with `mkdtemp` and end with
 * `process.exit(fail === 0 ? 0 : 1)`. That call terminates the process
 * immediately: any `await rm(...)` scheduled after it never runs, and any
 * `await` still pending is abandoned. Measured before this fix: 201 leftover
 * directories, 4.9 MB, accumulated in about a day of development.
 *
 * ## Why not an `exit` handler
 *
 * The obvious fix — `process.on('exit', () => rmSync(...))` — does not work on
 * Windows when the test still holds a SQLite handle. `exit` listeners run before
 * the OS releases file handles, so `rmSync` fails with `EBUSY` and the directory
 * survives. Verified: with an open `slots.db`, the handler ran and the directory
 * was still there afterwards.
 *
 * ## What actually works
 *
 * Registering a closer and removing the directory while the process is still
 * alive and the handle is explicitly closed. That is what `cleanup()` is for,
 * and the correct pattern in a test is:
 *
 *     const dir = tempDir('pc-thing-')
 *     const store = await new ArchiveStore(dir).open()
 *     trackClose(dir, () => store.close())
 *     try {
 *       ... assertions ...
 *     } finally {
 *       cleanup()            // closes handles, then removes
 *     }
 *     process.exit(fail === 0 ? 0 : 1)
 *
 * `cleanup()` is also wired to `exit`/`SIGINT` as a fallback for the paths where
 * a closer is available (no open handle), so a crash still tidies up.
 *
 * @module test/temp
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** @type {Map<string, (() => void) | null>} */
const pending = new Map()

/**
 * Close handles, then remove every tracked directory.
 *
 * Safe to call more than once and from an exit handler: it is synchronous and
 * clears its own list.
 */
export function cleanup() {
  for (const [dir, close] of pending) {
    if (typeof close === 'function') {
      try {
        close()
      } catch {
        // A store that fails to close is not a reason to skip the removal
        // attempt: it may still succeed if the handle was already released.
      }
    }
    pending.delete(dir)
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      // Best effort. Throwing here would abort the remaining cleanups.
    }
  }
}

// Fallback only. It handles the common case (no open handle at exit) and the
// Ctrl-C case; the reliable path is an explicit `cleanup()` call.
process.on('exit', cleanup)
process.on('SIGINT', () => { cleanup(); process.exit(130) })
process.on('SIGTERM', () => { cleanup(); process.exit(143) })

/**
 * Create a temp directory that `cleanup()` will remove.
 *
 * @param {string} prefix
 * @returns {string} absolute path
 */
export function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  pending.set(dir, null)
  return dir
}

/**
 * Register a function that releases handles into a tracked directory.
 *
 * Must be called for any store opened inside the directory, or `cleanup()` will
 * fail to remove it on Windows.
 *
 * @param {string} dir
 * @param {() => void} close
 */
export function trackClose(dir, close) {
  if (pending.has(dir)) pending.set(dir, close)
}

/** Stop tracking a directory that was already removed. */
export function releaseTempDir(dir) {
  pending.delete(dir)
}
