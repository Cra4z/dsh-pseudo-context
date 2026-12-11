/**
 * Lossless archive store.
 *
 * Two layers, mirroring the Python prototype:
 *   - `slots`  : SQLite index, one row per archived chunk (searchable, addressable)
 *   - `archive`: append-only JSONL, the verbatim bytes
 *
 * The point of the split is that the archive is the source of truth and the
 * slot table is a derived index. If the index is rebuilt or corrupted, the
 * original text is still on disk untouched. Every slot records its byte
 * offset and length into the archive so a read is an exact slice, never a
 * re-serialization.
 *
 * `node:sqlite` is built into Node 24, so this plugin needs no dependencies.
 *
 * @module dsh-pseudo-context/lib/store
 */

import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { mkdir, open, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS slots (
  key           TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL,
  turn          INTEGER NOT NULL,
  step          INTEGER NOT NULL,
  chunk_id      INTEGER NOT NULL,
  kind          TEXT NOT NULL,
  summary       TEXT NOT NULL,
  sha256        TEXT NOT NULL,
  byte_offset   INTEGER NOT NULL,
  byte_length   INTEGER NOT NULL,
  token_start   INTEGER NOT NULL,
  token_end     INTEGER NOT NULL,
  timestamp     INTEGER NOT NULL,
  embedding     BLOB,
  -- Which embedder produced the embedding blob. Two models can return vectors
  -- of the same width that live in different semantic spaces; mixing them in
  -- one cosine comparison produces scores that are numerically fine and
  -- completely meaningless. Recording the source lets a read filter to one
  -- space.
  embed_source  TEXT,
  chain_prev    TEXT,
  entities      TEXT
);
CREATE INDEX IF NOT EXISTS idx_slots_session ON slots(session_id, timestamp);
CREATE INDEX IF NOT EXISTS idx_slots_ts ON slots(timestamp);
CREATE INDEX IF NOT EXISTS idx_slots_turn ON slots(session_id, turn);
`

/**
 * Columns added after the first release.
 *
 * SQLite has no `ADD COLUMN IF NOT EXISTS`, so the migration checks
 * `PRAGMA table_info` first. An existing archive must keep working: a user who
 * upgrades should not have to delete their history to get a schema change.
 */
const MIGRATIONS = [
  { table: 'slots', column: 'embed_source', type: 'TEXT' },
]

/**
 * Stable identity for one chunk.
 *
 * Content-independent so re-archiving the same chunk is idempotent, but
 * `step` is part of the identity: one turn can hold several messages, and
 * without it two messages in the same turn both start at chunk 0 and the
 * second silently overwrites the first.
 */
export function makeKey(sessionId, turn, step, chunkId) {
  return createHash('sha256')
    .update(`${sessionId}\u0000${turn}\u0000${step}\u0000${chunkId}`)
    .digest('hex')
    .slice(0, 32)
}

export function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Rough token estimate: CJK counts double, matching the prototype's heuristic. */
export function approxTokens(text) {
  let n = 0
  for (const ch of text) {
    const c = ch.codePointAt(0)
    // CJK Unified, Hiragana, Katakana, Hangul
    if ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3040 && c <= 0x30ff) || (c >= 0xac00 && c <= 0xd7af)) {
      n += 1.6
    } else {
      n += 0.28
    }
  }
  return Math.max(1, Math.round(n))
}

export class ArchiveStore {
  /**
   * @param {string} dir - directory holding slots.db and archive/
   */
  constructor(dir) {
    this.dir = dir
    this.archiveDir = join(dir, 'archive')
    this.dbPath = join(dir, 'slots.db')
    this._db = null
    this._vecCache = null
    this._vecCacheSource = null
    this._slotCache = new Map()
    this._archiveFds = new Map()
    // Guards against a descriptor being registered by `_fd()` after `close()`
    // has already drained the map. See close().
    this._closed = false
  }

  async open() {
    // A store that was closed and reopened (a hot reload, or a second apply
    // over the same directory) must not stay stuck in the closed state.
    this._closed = false
    await mkdir(this.archiveDir, { recursive: true })
    this._db = new DatabaseSync(this.dbPath)
    this._db.exec(SCHEMA)
    this._migrate()
    return this
  }

  /**
   * Add columns introduced after an archive already exists.
   *
   * Runs on every open and is a no-op once applied. The alternative — telling
   * users to delete their archive after an upgrade — throws away exactly the
   * data the plugin exists to preserve.
   */
  _migrate() {
    for (const { table, column, type } of MIGRATIONS) {
      let cols
      try {
        cols = this._db.prepare(`PRAGMA table_info(${table})`).all()
      } catch {
        continue
      }
      if (cols.some(c => c.name === column)) continue
      try {
        this._db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
      } catch {
        // A concurrent opener won the race; the column exists either way.
      }
    }
  }

  close() {
    // Set the flag BEFORE draining: `_fd()` awaits `open()`, so a caller that is
    // already past the `await` would otherwise register its descriptor in
    // `_archiveFds` after this loop has run — leaving a handle nobody closes.
    // On Windows that is not a small leak: the archive file stays open, the
    // directory cannot be deleted, and `rm({ maxRetries })` retries until it
    // gives up. That is the hang this flag exists to prevent.
    this._closed = true
    for (const fd of this._archiveFds.values()) {
      try { fd.close() } catch { /* already closed */ }
    }
    this._archiveFds.clear()
    if (this._db) { this._db.close(); this._db = null }
  }

  _archivePath(day) {
    return join(this.archiveDir, `${day}.jsonl`)
  }

  async _fd(day) {
    if (this._closed) throw new Error('store is closed')
    let fd = this._archiveFds.get(day)
    if (fd) return fd
    fd = await open(this._archivePath(day), 'a+')
    // The store may have been closed while this open was in flight. Close the
    // descriptor instead of registering it, or it leaks past `close()`.
    if (this._closed) {
      try { await fd.close() } catch { /* nothing to save */ }
      throw new Error('store is closed')
    }
    this._archiveFds.set(day, fd)
    return fd
  }

  /**
   * Append one chunk verbatim and index it.
   *
   * The archive append and the slot insert are deliberately separate: the
   * archive write must succeed and its byte range be known before the slot
   * row points at it. A crash between them leaves an orphaned archive line
   * (harmless) rather than a slot pointing at nothing (corruption).
   *
   * @returns {object} the stored slot row
   */
  async put({ sessionId, turn, step, chunkId, kind = 'turn', text, vector = null, embedSource = null, tokenStart = 0, timestamp = Date.now(), entities = [] }) {
    const key = makeKey(sessionId, turn, step, chunkId)
    const existing = this.get(key)
    if (existing) return existing

    // Content-level dedupe, scoped to the session AND to earlier batches.
    //
    // Key-level dedupe alone is not enough for compaction. A compaction
    // re-archives a *span* of the conversation, and that span routinely
    // contains turns the live listener already archived. Those writes differ in
    // `step`/`chunkId` — the span is re-chunked as one sequence — so the key
    // differs and the same bytes land in the archive twice.
    //
    // Measured before this guard: 320 chunks across all compactions, 2
    // re-stored (0.6%). Small, but it grows with every compaction of an
    // overlapping span, and the cost is paid on disk and in the vector index.
    //
    // `timestamp` is the discriminator. Every chunk written by one archiver call
    // shares that call's stamp, so requiring a *different* stamp keeps a single
    // message's repeated fragments (two identical tool outputs, say) from
    // collapsing into one — which would make the archived span un-reassemblable.
    // Only a genuine re-archive, from a later call, is deduped.
    //
    // Scoped per session on purpose: two conversations may legitimately contain
    // identical text ("继续"), and those are different facts.
    const digest = sha256(text)
    const duplicate = this._db
      .prepare('SELECT * FROM slots WHERE session_id = ? AND sha256 = ? AND timestamp <> ? LIMIT 1')
      .get(sessionId, digest, timestamp)
    if (duplicate) {
      const slot = { ...duplicate, entities: duplicate.entities ? JSON.parse(duplicate.entities) : [] }
      this._slotCache.set(key, slot)
      return slot
    }

    const day = new Date(timestamp).toISOString().slice(0, 10)
    const fd = await this._fd(day)

    const record = JSON.stringify({
      key,
      sessionId,
      turn,
      step,
      chunkId,
      kind,
      text,
      timestamp,
    }) + '\n'

    const { size } = await fd.stat()
    await fd.appendFile(record, 'utf8')

    const tok = approxTokens(text)

    this._db.prepare(`
      INSERT OR REPLACE INTO slots
        (key, session_id, turn, step, chunk_id, kind, summary, sha256,
         byte_offset, byte_length, token_start, token_end, timestamp,
         embedding, embed_source, chain_prev, entities)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      key, sessionId, turn, step, chunkId, kind,
      text,                       // lossless: summary IS the original
      digest,
      size,                       // byte offset
      Buffer.byteLength(record, 'utf8'),
      tokenStart,
      tokenStart + tok,
      timestamp,
      vector ? Buffer.from(new Float32Array(vector).buffer) : null,
      // Only meaningful alongside a vector: a source label with no vector
      // would imply a comparison that never happens.
      vector ? embedSource : null,
      null,
      JSON.stringify(entities),
    )

    this._vecCache = null
    this._slotCache.clear()
    return this.get(key)
  }

  get(key) {
    const hit = this._slotCache.get(key)
    if (hit) return hit
    const row = this._db.prepare('SELECT * FROM slots WHERE key = ?').get(key)
    if (!row) return null
    const slot = { ...row, entities: row.entities ? JSON.parse(row.entities) : [] }
    this._slotCache.set(key, slot)
    return slot
  }

  /**
   * Read one archived chunk back verbatim.
   *
   * Reads the exact byte range the slot recorded, then verifies the SHA-256
   * against the stored digest. A mismatch means the archive was modified
   * out-of-band, which the caller must know about rather than silently
   * receiving different text than the index describes.
   *
   * @returns {{text: string, verified: boolean, missing?: boolean, slot: object}|null}
   */
  async read(key) {
    const slot = this.get(key)
    if (!slot) return null

    const day = new Date(slot.timestamp).toISOString().slice(0, 10)
    const path = this._archivePath(day)

    // `missing` is distinct from a checksum failure: it means the index outlived
    // its archive, so the row is an orphan and the text is unrecoverable. That
    // happens when the archive directory is deleted while the database is kept.
    if (!existsSync(path)) return { text: '', verified: false, missing: true, slot }

    const raw = await readFile(path)

    // A short file means the range this slot points at was truncated away.
    if (slot.byte_offset + slot.byte_length > raw.length) {
      return { text: '', verified: false, missing: true, slot }
    }

    const slice = raw.subarray(slot.byte_offset, slot.byte_offset + slot.byte_length)
    let parsed
    try {
      parsed = JSON.parse(slice.toString('utf8'))
    } catch {
      return { text: '', verified: false, missing: true, slot }
    }
    const text = parsed.text ?? ''
    return { text, verified: sha256(text) === slot.sha256, missing: false, slot }
  }

  /**
   * Delete slots whose archive record no longer exists.
   *
   * Called once at startup: an index that points at absent bytes makes every
   * recall miss with no explanation, which is worse than an empty index.
   *
   * @returns {Promise<number>} how many orphans were removed
   */
  async pruneOrphans() {
    const rows = this._db.prepare(
      'SELECT key, timestamp, byte_offset, byte_length FROM slots'
    ).all()

    // Group by archive day so each file is read at most once.
    const byDay = new Map()
    for (const row of rows) {
      const day = new Date(row.timestamp).toISOString().slice(0, 10)
      const list = byDay.get(day) ?? []
      list.push(row)
      byDay.set(day, list)
    }

    let removed = 0
    for (const [day, list] of byDay) {
      const path = this._archivePath(day)
      if (!existsSync(path)) {
        // Whole file gone: every slot for that day is an orphan.
        for (const row of list) {
          this._db.prepare('DELETE FROM slots WHERE key = ?').run(row.key)
          removed++
        }
        continue
      }
      const size = (await readFile(path)).length
      for (const row of list) {
        if (row.byte_offset + row.byte_length > size) {
          this._db.prepare('DELETE FROM slots WHERE key = ?').run(row.key)
          removed++
        }
      }
    }

    if (removed > 0) {
      this._vecCache = null
      this._slotCache.clear()
    }
    return removed
  }

  /**
   * Vectors as (keys, matrix) for brute-force cosine search, optionally
   * restricted to one embedder.
   *
   * ## Why the filter exists
   *
   * Two embedding models can return vectors of identical width that occupy
   * completely different semantic spaces. Cosine similarity between them is
   * well-defined arithmetic and total nonsense: the score is finite, sorts
   * plausibly, and means nothing. A width check cannot catch it.
   *
   * So a query is only ever compared against vectors from the same source that
   * produced the query. `source` is whatever string the caller recorded at write
   * time (`http:<host>/<model>`, `host`). Passing null returns everything,
   * which is only correct when the archive has a single source — callers that
   * do this should have checked.
   *
   * Rows whose byte length disagrees with the first row's dimension are skipped
   * rather than read: `new Float32Array(buffer, offset, dim)` on a short buffer
   * throws, and on a long one silently misaligns every subsequent row.
   *
   * @param {string | null} [source] - restrict to vectors from this embedder
   * @returns {{keys: string[], matrix: Float32Array, dim: number, sources: string[]}}
   */
  loadVectors(source = null) {
    const cacheKey = source ?? '\u0000all'
    if (this._vecCache && this._vecCacheSource === cacheKey) return this._vecCache

    const rows = source === null
      ? this._db.prepare(
        'SELECT key, embedding, embed_source FROM slots WHERE embedding IS NOT NULL ORDER BY timestamp, turn, chunk_id',
      ).all()
      : this._db.prepare(
        'SELECT key, embedding, embed_source FROM slots WHERE embedding IS NOT NULL AND embed_source IS ? ORDER BY timestamp, turn, chunk_id',
      ).all(source)

    if (rows.length === 0) {
      this._vecCache = { keys: [], matrix: new Float32Array(0), dim: 0, sources: [] }
      this._vecCacheSource = cacheKey
      return this._vecCache
    }

    const dim = rows[0].embedding.length / 4
    const usable = rows.filter(r => r.embedding.length / 4 === dim)
    const matrix = new Float32Array(usable.length * dim)
    const keys = []
    const sources = new Set()
    for (let i = 0; i < usable.length; i++) {
      keys.push(usable[i].key)
      if (usable[i].embed_source) sources.add(usable[i].embed_source)
      const src = new Float32Array(
        usable[i].embedding.buffer,
        usable[i].embedding.byteOffset,
        dim,
      )
      matrix.set(src, i * dim)
    }
    this._vecCache = { keys, matrix, dim, sources: [...sources] }
    this._vecCacheSource = cacheKey
    return this._vecCache
  }

  /** Distinct embedder labels present in the archive. */
  embedSources() {
    return this._db.prepare(
      'SELECT DISTINCT embed_source FROM slots WHERE embed_source IS NOT NULL',
    ).all().map(r => r.embed_source)
  }

  /**
   * Slots in chronological order, newest last.
   *
   * A falsy `sessionId` yields nothing rather than everything: an empty owner
   * means the caller failed to identify itself, and returning every session's
   * rows in that case would be a leak. Callers that genuinely want a global
   * listing must ask for it explicitly with `null`.
   */
  recent(limit = 20, sessionId = null) {
    if (sessionId !== null && (typeof sessionId !== 'string' || sessionId.length === 0)) return []
    const sql = sessionId === null
      ? 'SELECT key, session_id, turn, summary, timestamp FROM slots ORDER BY timestamp DESC, turn DESC LIMIT ?'
      : 'SELECT key, session_id, turn, summary, timestamp FROM slots WHERE session_id = ? ORDER BY timestamp DESC, turn DESC LIMIT ?'
    const args = sessionId === null ? [limit] : [sessionId, limit]
    return this._db.prepare(sql).all(...args).map(r => ({ ...r, summary: r.summary.slice(0, 200) }))
  }

  /**
   * Every chunk key belonging to one session.
   *
   * Returned as a Set so the recall path can test membership inside its
   * scoring loop — that is what keeps one conversation's chunks out of
   * another's ranking, rather than filtering a finished list.
   *
   * @param {string} sessionId
   * @returns {Set<string>}
   */
  keysForSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return new Set()
    const rows = this._db.prepare('SELECT key FROM slots WHERE session_id = ?').all(sessionId)
    return new Set(rows.map(r => r.key))
  }

  /** Walk the chain of chunks belonging to one turn, oldest first. */
  chainOfTurn(sessionId, turn) {
    return this._db.prepare(
      'SELECT key, chunk_id, token_start, token_end, summary FROM slots WHERE session_id = ? AND turn = ? ORDER BY chunk_id'
    ).all(sessionId, turn).map(r => ({ ...r, summary: r.summary.slice(0, 120) }))
  }

  count() {
    return this._db.prepare('SELECT COUNT(*) AS n FROM slots').get().n
  }

  stats() {
    const row = this._db.prepare(
      'SELECT COUNT(*) AS n, SUM(byte_length) AS bytes, COUNT(DISTINCT session_id) AS sessions FROM slots'
    ).get()
    return {
      slots: row.n ?? 0,
      bytes: row.bytes ?? 0,
      sessions: row.sessions ?? 0,
    }
  }
}
