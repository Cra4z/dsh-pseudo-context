# pseudo-context

> Lossless out-of-window memory for [DeepSeek Harness](https://github.com/deepseek-ai).
> Every turn archived verbatim. Nothing summarized away.

A DSH plugin that replaces lossy compaction with a searchable archive plus a
pointer manifest. When history overflows, instead of asking a model to summarize
and hoping it keeps what matters, the plugin writes a manifest — a small index of
what was archived, where, and how to get it back — and the original text stays
retrievable by tool call.

---

## The problem

A session's visible history is bounded by the context window. DSH's compaction
backend handles overflow by replacing a range of history with one **summary**.
That is lossy by design: the summarizer decides what matters, and whatever it
drops is gone.

In practice this means a version number, an exact error string, a file path, or a
decision the user made an hour ago can vanish — and the model then either guesses
or says it doesn't know.

## The approach

| | Compaction normally | With this plugin |
|---|---|---|
| History overflows | model writes a summary | plugin writes a manifest |
| Original text | discarded | archived verbatim on disk |
| Recovery | impossible | `recall_context` tool call |
| Cost per compaction | one LLM round trip | none |
| Information lost | whatever the summarizer omitted | nothing |

The summary still gets written if you want it (`modelFreeCompaction: false`), but
the original is always one tool call away.

## What it does

- **Archives** each turn (user message + assistant reply) to disk the moment the
  assistant message commits.
- **Hijacks compaction**: replaces the summary with a manifest listing the turn
  range, chunk count, topic index, and instructions for recall.
- **Recalls** on demand via two tools, scoped to the current conversation.
- **Runs model-free**: compaction stops costing a round trip.

## Install

Requires DSH and Node ≥ 22.5 (for `node:sqlite`). There are no dependencies to
install.

```bash
# from the directory containing the plugin
dsh plugin add ./dsh-pseudo-context
```

Or add it to a profile bundle by hand:

```json
{
  "dsh": {
    "profile": {
      "bundles": ["dsh-pseudo-context"]
    }
  }
}
```

Restart DSH after installing.

## Verify it is working

The failure mode is **silent**: no error, no log, no visible difference. A
compaction that looks fine may still be using the stock summarizer. So check:

```bash
node tools/check.mjs
```

It reports whether the plugin mounted, whether the compaction service was
reached, and whether compactions are actually being hijacked. The status tool
does the same from inside a conversation:

```
pseudo_context_status
```

A healthy install reports `provider=pseudo-context` and `llmStreamCall=false` on
each compaction.

## Configuration

Every option is optional. The defaults work.

| Option | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch |
| `storeDir` | `''` | Archive location. Empty = `$DSH_HOME/pseudo-context` |
| `autoArchive` | `true` | Archive turns as they complete |
| `hijackCompaction` | `true` | Replace the summary with a manifest |
| `modelFreeCompaction` | `true` | Skip the summarizer LLM call entirely |
| `recallK` | `8` | Chunks pulled from the index before narrowing |
| `finalK` | `3` | Chunks actually returned to the model |
| `maxChunkChars` | `2000` | Split chunks larger than this on paragraph boundaries |
| `maxInjectChars` | `4000` | Cap on characters injected by automatic recall |
| `recallLevel` | `'auto'` | How hard the model is pushed to consult the archive — see below |
| `compactionConfig` | `{}` | Passed straight to the compaction backend |

### Recall effort (`recallLevel`)

An archive nobody consults is not a memory. `recallLevel` decides how hard the
model is pushed to look things up, and it has two halves:

- a **ceiling** — the most lookups allowed in a window of turns;
- a **floor** — the fewest, which is *required* rather than suggested.

The ceiling is what you set. The floor comes from the conversation's **reasoning
effort**, so it rises on its own when the task is harder.

| Level | Ceiling | Floor (from reasoning effort) |
|---|---|---|
| `off` | none | none — the tools stay available, nothing is required |
| `low` | 1 per 10 turns | 0 |
| `medium` | 2 per 10 turns | 1 at `medium` reasoning |
| `high` | 3 per 10 turns | 1 at `high` reasoning |
| `max` | 1 per turn | 2 at `max` reasoning |

The default is `auto`: both halves follow the reasoning effort you already picked
in the model picker. **Raising the reasoning level therefore raises recall even
if you forget this setting** — and a hard task is exactly when a misremembered
detail does the most damage.

The floor exists because a ceiling alone is satisfied by never looking. A model
that never consults the archive never errors; it just drifts, plausibly and
wrongly, and the user has no way to notice.

**Why the levels are named after the reasoning ladder.** DSH already asks how
hard a turn should work. Inventing a second vocabulary for recall would make you
keep two scales consistent by hand, and the right answer is almost always "the
same as the effort I just picked".

**What the model is told.** A budget, not a behaviour. Earlier designs described
*when* to recall — "when you are unsure", "when the answer is not in context" —
which asks the model to inspect its own knowledge. A compacted model does not
feel a gap; it feels a question and produces an answer, and being wrong feels
exactly like being right. Any trigger keyed on that feeling fails precisely where
it is needed. A number it can count against does not.

The model sees its remaining allowance on every `recall_context` call, plus how
much of the floor it still owes. It is never asked to judge its own confidence.

### Settings page

Settings → **伪上下文归档 / Pseudo-context archive**. Edit the embedding endpoint
and the recall level, test the connection, and see diagnostics for each
subsystem. Saves go through the Host's `configEditor`, so there is one
persistence path — the profile's `cordis.patch.yml` — not two.

The API key never comes back over the wire: the page reports whether one is
stored, and saving with the field blank leaves it unchanged.

### Semantic recall (optional)

By default recall uses **lexical** (BM25) search, which needs no model and no
network. Point the plugin at an OpenAI-compatible embeddings endpoint to add
**semantic** search; the two are merged, so both work.

```yaml
- id: dsh-pseudo-context
  name: dsh-pseudo-context
  config:
    embeddingBaseUrl: http://127.0.0.1:8080
    embeddingModel: bge-m3
    embeddingApiKey: ''
    embeddingDim: 1024
```

Any server speaking `POST /v1/embeddings` works — llama.cpp's `--embeddings`
mode, Ollama, LM Studio, vLLM, SiliconFlow, or OpenAI itself.

`embeddingBaseUrl` accepts what you'd actually paste:

```
127.0.0.1:8080
http://127.0.0.1:8080/v1
http://127.0.0.1:8080/v1/embeddings
```

**How it decides the endpoint is usable.** On first use the plugin sends a real
embedding request — not a `/v1/models` listing, because a chat model will list
itself happily and then fail every embed. If the endpoint is unreachable,
returns malformed vectors, or disagrees with `embeddingDim`, the vector path is
disabled for the process and recall falls back to lexical. It never throws into
the conversation and never retries a dead endpoint on every turn.

**Vectors are computed when a turn is archived**, not when you search. Writes are
bounded by how fast the conversation happens; queries are not. Embedding the
archive at query time would make every recall cost grow with archive size.

The practical consequence: **configure the endpoint before the turns you want
searchable.** Chunks archived while no endpoint was set have no vector and are
found by lexical search only. There is no backfill — enabling the endpoint later
does not retroactively embed the archive, and the plugin will not spend an
unbounded amount of time doing so behind your back.

Set `embeddingDim` when the archive already holds vectors: mixing dimensions
would silently corrupt every similarity score, so a mismatch disables the path
instead.

**Vectors are tagged with the embedder that produced them.** Two models can
return vectors of the same width in completely different semantic spaces, and
cosine across them is arithmetic that means nothing — a dimension check cannot
detect it. So each vector records its source (`http:host:port/model`, or `host`
for a host-provided service), and a query is only compared against vectors from
the embedder that produced it. Changing `embeddingModel` or `embeddingBaseUrl`
therefore does not corrupt the archive: new chunks form a new space, and old
chunks stay searchable through the embedder they were written with, or through
lexical search.

One consequence worth knowing: if you switch endpoints, a chunk archived under
the old one will not be found by the new one's vector search. Its text is still
intact and lexical search still reaches it.

## Tools

### `recall_context`

Search the archive of earlier turns in **this** conversation and return the
original text.

```jsonc
{ "query": "the migration deadline we agreed on", "k": 3 }
```

Returns verbatim text with its turn number. Works with natural language or
keywords.

By default tool-call lines are omitted and replaced with a marker saying how much
was withheld:

```
--- turn 12 · score 0.847 ---
旧数据是 21:32–21:44 的残留。现在验证召回。
[+ 2 tool call(s), 3,140 chars omitted — pass detail:'full' to include them]
```

This matters because tool-call arguments are **42% of the archive** (measured:
270,727 of 643,727 chars) and almost never answer the question. A recalled
command records what was attempted, not what was learned. Omitting them takes a
typical `k=3` recall from ~1,350 to ~780 tokens.

Nothing is lost: the archive keeps every byte, and `detail: "full"` returns the
chunk untouched. The elision happens when rendering a result, never when writing
one.

```jsonc
{ "query": "the exact pwsh command that cleared the orphan slots", "detail": "full" }
```

### `recall_index`

List what is archived: chunk counts, turn ranges, and recent chunk previews. Use
it to see whether the archive covers the part of the conversation you're missing.

### `pseudo_context_status`

Report whether the archive is active and whether semantic recall is working.
Probes the embedding endpoint on demand, so it doubles as a config test.

## Storage

```
$DSH_HOME/pseudo-context/
  slots.db          SQLite index: one row per chunk, searchable
  archive/
    2026-01-15.jsonl   verbatim bytes, append-only
    2026-01-16.jsonl
```

Two layers on purpose. The JSONL archive is the source of truth; `slots.db` is a
derived index holding byte offsets. If the index is rebuilt or corrupted, the
original text is still on disk untouched, and every slot records its exact byte
offset so a read is a slice — never a re-serialization.

Archiving is **incremental**. A chunk is written once; re-compacting an
overlapping span does not duplicate it. Measured on a real session: 320 chunks,
0.6% overlap, and that overlap predates the dedupe guard.

## What is not archived

Harness machinery is dropped before it reaches the archive: the agent's own
instructions, injected `<system-reminder>` blocks, `Time sampled` stamps,
compaction checkpoints replayed as context, and spilled tool output such as a
`glob` that expands to 442 paths.

This is not an optimization. Measured on one real session, **56,972 of its 77,391
archived characters (73.6%)** were machinery — mostly the system prompt arriving
as four sibling blocks plus a 12,306-character directory listing. Recall would
have returned a slice of that instead of the decision the user asked about.

Two rules keep it from overreaching:

- **Instructions are dropped as a message, not block by block.** The prompt
  arrives as several blocks and only the first is distinctive, so filtering
  individually kept three of the four.
- **A question that shares a message with machinery survives.** If any text block
  is not machinery, the message is kept and only the machinery blocks go. A turn
  that opens with the system prompt and then asks something real keeps the
  question.

Source code is never mistaken for a path listing: a line counts as a path only if
it has no `{ } ( ) = ; < >` and ends in a file extension. An earlier version of
that rule dropped 17 chunks of real source, which is why the tests include JSON
fragments, PowerShell commands and JS braces.

## Conversation isolation

Recall is **fail-closed**. If the plugin cannot determine which conversation a
call belongs to, it returns an explanation instead of results — never the whole
archive. Ranking is filtered by owner *inside* the search, not afterwards, so
another session's chunks cannot occupy the result budget.

## Safety

The plugin is designed so that breaking it cannot break DSH:

- Every entry point is wrapped. A throwing plugin degrades to no-plugin.
- Archive failures fall back to the stock summarizer rather than failing
  compaction.
- A corrupted index is rebuilt from the JSONL archive.
- Malformed config is ignored in favor of defaults.
- An unreachable embedding endpoint falls back to lexical search.

`test/boot-safety.mjs` corrupts the plugin source on purpose and confirms DSH
still starts.

## Development

```bash
npm test              # 619 assertions across 25 files
node tools/check.mjs  # is it actually hijacking compaction?
```

**The test runner spawns a child process per test file.** Some sandboxes —
including restricted DSH profiles and locked-down CI — deny that, which makes
every test report an empty failure. If you see `cannot spawn a child process`
the environment is refusing, not the tests failing; run the files directly with
`node test/<name>.mjs` in an environment that permits spawning.

Diagnostic tools, for when something looks installed but isn't working:

| Tool | Answers |
|---|---|
| `tools/check.mjs` | Did it mount? Is compaction hijacked? |
| `tools/store.mjs` | How many compaction services exist? Which are active? |
| `tools/session-events.mjs` | What do the session events actually contain? |
| `tools/chunks.mjs` | Which turn did a chunk land in? |
| `tools/dedupe.mjs` | Is anything stored twice? |
| `tools/overlap.mjs` | How much do consecutive compactions overlap? |
| `tools/summaries.mjs` | Who produced each summary? Any LLM calls? |

`DEVLOG.md` records the bugs this project actually hit, including the wrong
hypotheses that led there. Read it before assuming a fix is in place.

## Known limitations

- **Vectors are not backfilled.** A chunk archived while no embedding endpoint
  was configured has no vector and stays lexical-only. Configure the endpoint
  first if you want semantic search over a conversation.
- **Recall is per-turn**, not per-token. A very long turn becomes a few large
  chunks; the query matches against chunk text, not a fine-grained index.
- **`turn 0` legacy chunks.** Compactions performed before the turn-attribution
  fix filed their chunks under turn 0. The text is intact and recallable; only
  the turn label is approximate. These are deliberately not migrated — the
  information needed to recover the real turn is gone, and new data dilutes
  them.
- **No cross-session recall.** By design, but it means "find that thing from my
  other conversation" does not work.
- **English and Chinese** are the tested tokenization paths.
- **Not a question-answering engine.** Recall is mechanical and deterministic:
  it returns text, not answers. Keeping a model out of the retrieval path is
  what lets recall work offline and for free — the semantic understanding is
  supposed to come from the model that is already reading the result.

## License

Apache 2.0. See [LICENSE](LICENSE).
