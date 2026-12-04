/**
 * OpenAI-compatible embedding client.
 *
 * The plugin stays dependency-free: this is `fetch`, nothing else. Any server
 * that speaks `POST /v1/embeddings` works — llama.cpp's `--embeddings` mode,
 * Ollama, LM Studio, vLLM, SiliconFlow, or OpenAI itself. Local deployment is
 * the expected case: start the server, paste the base URL, done.
 *
 * ## Why a probe
 *
 * "Configured" and "actually an embedding model" are different claims. A base
 * URL that answers `/v1/models` may be serving a chat model, and a chat model
 * will happily accept an embeddings request and return something unusable — or
 * fail per-request, which turns every recall into a timeout. So the client
 * probes once, at first use, and records the verdict. Anything that is not a
 * working embedding endpoint degrades to lexical search rather than failing.
 *
 * ## Why the fallback is silent
 *
 * Recall is a convenience. A broken embedder must not break the conversation,
 * and it must not spam the log on every turn. The first failure disables the
 * vector path for the process; `pseudo_context_status` reports why.
 *
 * @module dsh-pseudo-context/lib/embed
 */

/** How long a probe may take before the endpoint is treated as absent. */
const PROBE_TIMEOUT_MS = 5000

/** How long one embedding request may take. Recall is per-turn, not per-token. */
const EMBED_TIMEOUT_MS = 8000

/**
 * @typedef {object} EmbedConfig
 * @property {string} [baseUrl] - e.g. `http://127.0.0.1:8080/v1`
 * @property {string} [apiKey] - sent as `Authorization: Bearer …` when present
 * @property {string} [model] - model id; omitted lets the server choose
 * @property {number} [dim] - expected vector size; 0 or absent accepts any
 */

/**
 * Normalize a configured base URL into an embeddings endpoint.
 *
 * Accepts what people actually paste: `host:port`, `host:port/v1`,
 * `host:port/v1/embeddings`, or a full URL. Trailing slashes and a duplicated
 * `/v1` are both tolerated, because getting this wrong is a silent failure —
 * the request 404s and recall quietly falls back, which looks like the plugin
 * not working rather than a typo.
 *
 * @param {string} baseUrl
 * @returns {string | null} absolute URL, or null when unusable
 */
export function embeddingsUrl(baseUrl) {
  if (typeof baseUrl !== 'string' || baseUrl.trim().length === 0) return null
  let s = baseUrl.trim()
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`
  s = s.replace(/\/+$/, '')
  if (/\/embeddings$/i.test(s)) return s
  if (/\/v1$/i.test(s)) return `${s}/embeddings`
  return `${s}/v1/embeddings`
}

/** Reduce a URL to `host:port` for error messages; never log credentials. */
function endpointLabel(url) {
  try {
    const u = new URL(url)
    return u.host
  } catch {
    return 'invalid url'
  }
}

/**
 * POST one embeddings request.
 *
 * @param {string} url
 * @param {EmbedConfig} cfg
 * @param {string[]} input
 * @param {AbortSignal} [signal]
 * @returns {Promise<number[][]>} one vector per input, in order
 */
async function requestEmbeddings(url, cfg, input, signal) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), EMBED_TIMEOUT_MS)
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    const headers = { 'content-type': 'application/json' }
    if (typeof cfg.apiKey === 'string' && cfg.apiKey.length > 0) {
      headers.authorization = `Bearer ${cfg.apiKey}`
    }
    const body = { input }
    if (typeof cfg.model === 'string' && cfg.model.length > 0) body.model = cfg.model

    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      throw new Error(`HTTP ${res.status} from ${endpointLabel(url)}${detail ? `: ${detail.slice(0, 120)}` : ''}`)
    }
    const json = await res.json()
    const data = json?.data
    if (!Array.isArray(data) || data.length !== input.length) {
      throw new Error(`${endpointLabel(url)} returned ${Array.isArray(data) ? data.length : 'no'} vector(s) for ${input.length} input(s)`)
    }
    const out = []
    for (const item of data) {
      const vec = item?.embedding
      if (!Array.isArray(vec) || vec.length === 0) {
        throw new Error(`${endpointLabel(url)} returned a non-array embedding`)
      }
      for (const v of vec) {
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          throw new Error(`${endpointLabel(url)} returned a non-numeric embedding component`)
        }
      }
      out.push(vec)
    }
    return out
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * A lazily-probed embedding client.
 *
 * `embed()` never throws and never blocks the caller indefinitely: on any
 * failure it returns null, and the caller falls back to lexical search. The
 * probe runs once; after it fails the client stays disabled until restart,
 * because a dead endpoint is not worth re-probing on every turn.
 */
export class EmbeddingClient {
  /**
   * @param {EmbedConfig} config
   * @param {{warn?: (msg: string) => void}} [logger]
   */
  constructor(config, logger) {
    this.config = config ?? {}
    this.logger = logger
    /** @type {'unprobed' | 'ready' | 'disabled'} */
    this.state = 'unprobed'
    this.reason = null
    this.dim = null
    this.url = embeddingsUrl(this.config.baseUrl)
  }

  /** Whether a base URL was configured at all. */
  get configured() {
    return this.url !== null
  }

  /**
   * Label identifying this embedder's semantic space.
   *
   * Recorded alongside every vector so a read can tell which space a chunk
   * belongs to. Two servers can run the same model and share a space; two
   * different models cannot, even at identical width. The host:port and model
   * id together are a reasonable proxy for "same weights, same space" — not
   * proof, but enough to avoid silently mixing an archive across providers.
   */
  get sourceLabel() {
    if (this.url === null) return null
    const model = typeof this.config.model === 'string' && this.config.model.length > 0
      ? this.config.model
      : 'default'
    return `http:${endpointLabel(this.url)}/${model}`
  }

  /** Whether the vector path is usable right now. */
  get usable() {
    return this.state === 'ready'
  }

  /**
   * Probe the endpoint once and cache the verdict.
   *
   * The probe is a real embedding request, not a `/models` listing. A chat
   * model behind an OpenAI-compatible surface will list itself happily; only an
   * actual embed call proves the endpoint does what recall needs.
   *
   * @returns {Promise<boolean>}
   */
  async probe() {
    if (this.state !== 'unprobed') return this.state === 'ready'
    if (this.url === null) {
      this.state = 'disabled'
      this.reason = 'no embedding baseUrl configured'
      return false
    }

    try {
      const [vec] = await requestEmbeddings(this.url, this.config, ['probe'], undefined)
      if (!Array.isArray(vec) || vec.length === 0) {
        throw new Error('probe returned an empty vector')
      }
      // A configured dimension is a promise about the archive's existing
      // vectors. If the endpoint disagrees, mixing the two would silently
      // corrupt every similarity score, so refuse rather than mix.
      const expected = Number(this.config.dim)
      if (Number.isFinite(expected) && expected > 0 && vec.length !== expected) {
        throw new Error(`endpoint returns ${vec.length}-dim vectors but dim=${expected} is configured`)
      }
      this.dim = vec.length
      this.state = 'ready'
      this.reason = null
      return true
    } catch (e) {
      this.state = 'disabled'
      this.reason = e?.name === 'AbortError'
        ? `probe timed out after ${PROBE_TIMEOUT_MS}ms`
        : (e?.message ?? String(e))
      this.logger?.warn?.(`pseudo-context: embedding endpoint unusable (${this.reason}); recall falls back to lexical`)
      return false
    }
  }

  /**
   * Embed one query.
   *
   * @param {string} text
   * @param {AbortSignal} [signal]
   * @returns {Promise<Float32Array | null>} normalized vector, or null
   */
  async embed(text, signal) {
    if (typeof text !== 'string' || text.trim().length === 0) return null
    const ok = await this.probe()
    if (!ok) return null

    try {
      const [vec] = await requestEmbeddings(this.url, this.config, [text], signal)
      if (this.dim !== null && vec.length !== this.dim) {
        throw new Error(`dimension changed from ${this.dim} to ${vec.length}`)
      }
      return Float32Array.from(vec)
    } catch (e) {
      // A single failed query disables the path for the process. Recall is
      // per-turn; retrying a dead endpoint on every turn would add latency to
      // every reply for no benefit.
      this.state = 'disabled'
      this.reason = e?.name === 'AbortError' ? 'embedding request timed out' : (e?.message ?? String(e))
      this.logger?.warn?.(`pseudo-context: embedding request failed (${this.reason}); recall falls back to lexical`)
      return null
    }
  }

  /** Report for the status tool. Never includes the API key. */
  describe() {
    return {
      configured: this.configured,
      state: this.state,
      reason: this.reason,
      dim: this.dim,
      endpoint: this.url === null ? null : endpointLabel(this.url),
      model: this.config.model ?? null,
    }
  }
}
