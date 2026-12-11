# Pseudo-context

Lossless out-of-window memory for DeepSeek Harness.

## What problem it solves

A session's visible history is bounded by the model's context window. DSH's
compaction backend handles overflow by replacing a range of history with one
**summary**. That is lossy by design: the summarizer decides what matters, and
whatever it drops is gone. A version number, an exact error string, a decision
the user made an hour ago — all of it can vanish.

This plugin archives every turn **verbatim** as it commits, and makes it
searchable. The summary still gets written, but the original is one tool call
away.

## What it does

- **Archives** each turn (user message + assistant reply) to disk the moment
  the assistant message commits.
- **Indexes** it two ways: BM25 over the text (free, no model call) and,
  when an embedding provider is present, vector similarity.
- **Recalls** on demand through two tools.
- **Verifies** every read against a SHA-256 recorded at write time, so silent
  corruption is reported instead of served.

Nothing is ever discarded. `summary` in the index is the original text, never
a condensed form.

## Tools

### `recall_context`

Search the archive and return the original text of matching turns.

```text
recall_context(query="what port did we settle on for the proxy", k=3)
```

Use it when the user refers to something no longer visible — a decision, a
figure, a path, an error. It returns verbatim text.

### `recall_index`

List the inventory: how many chunks, which turns, what the recent ones are
about. Call it first when you are unsure whether the archive covers the gap.

```text
recall_index(limit=20)
```

Both tools accept `all_sessions: true` to search beyond the current session.

## Configuration

Set these in the plugin's row in `cordis.patch.yml`:

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Turn the plugin off without uninstalling |
| `storeDir` | `~/.dsh/pseudo-context` | Where `slots.db` and `archive/` live |
| `recallK` | `8` | Candidates pulled from the index before narrowing |
| `finalK` | `3` | Chunks actually returned |
| `maxInjectChars` | `4000` | Cap for automatic injection |
| `autoArchive` | `true` | Archive turns as they complete |
| `maxChunkChars` | `2000` | Split larger turns on paragraph boundaries |
| `recallLevel` | `'auto'` | How hard the model is pushed to consult the archive |

### Recall effort

`recallLevel` has two halves. A **ceiling** is the most lookups allowed in a
window of turns; a **floor** is the fewest, and the floor is required rather
than suggested.

The ceiling is what you set. The floor is derived from the conversation's
reasoning effort, so it rises when the task gets harder — and it does so without
you touching this setting.

| Level | Ceiling | Floor at that reasoning effort |
|---|---|---|
| `off` | none | none |
| `low` | 1 per 10 turns | 0 |
| `medium` | 2 per 10 turns | 1 |
| `high` | 3 per 10 turns | 1 |
| `max` | 1 per turn | 2 |

`auto` (the default) follows the reasoning effort for both halves.

The floor is not a second opinion about when to look. It is a guarantee about how
rarely the model may *not* look, which is a different claim and one that does not
depend on the model knowing anything about itself. A ceiling alone is satisfied
by never consulting the archive, and a model that never consults it never errors
— it just drifts, plausibly and wrongly.

`off` is not "recall disabled": it removes the policy, not the capability. The
tools stay registered and the model decides for itself, which is what a rung
named `off` should mean.

### Settings page

Settings → 伪上下文归档. The page writes through the Host's `configEditor` to the
profile's `cordis.patch.yml`, so there is one persistence path. It also reports
per-subsystem diagnostics and can probe the embedding endpoint on demand.

The API key is never returned: the page reports whether one is stored, and a
blank field on save means "leave it unchanged".

## Storage layout

```text
~/.dsh/pseudo-context/
├── slots.db          SQLite index: one row per chunk, with byte range + SHA-256
└── archive/
    └── 2026-12-03.jsonl    append-only, the verbatim text
```

The split matters: the JSONL archive is the source of truth, and `slots.db` is
a derived index. Delete the database and the archive is still intact. Every
slot records the exact byte offset and length of its record, so a read is a
slice of the file — never a re-serialization that could differ.

## Design decisions

**Why per-turn, not per-token.** Recall happens once per turn, not once per
generated token, so its cost amortizes across the whole reply. A few tens of
milliseconds is invisible against generation time.

**Why exact search, not HNSW.** At a few thousand vectors an exact scan is
sub-millisecond and loses no recall. An approximate index only earns its
complexity past roughly 10^5 vectors.

**Why two recall paths.** The lexical path needs no model and always works.
Most recalls name something concrete, which BM25 handles well. The semantic
path handles paraphrase, but needs an embedding provider — so it is optional
rather than required.

**Why SHA-256 per chunk.** Losslessness is a claim, and a claim that is not
checked is a guess. A checksum turns "should be the same" into "verified to be
the same", and a mismatch surfaces as `[CHECKSUM MISMATCH]` in the tool output
instead of quietly serving different text.

## Limitations

- The archive grows without bound. There is no retention policy yet; prune
  `archive/` and `slots.db` together if disk matters.
- Semantic recall needs an embedding provider on `ctx.embedding`. Without one
  the plugin is lexical-only, which still works but matches wording rather
  than meaning.
- Archiving triggers on `assistant/message`. A turn the assistant never
  answered (cancelled, errored) is not archived until it completes.
- Recall returns text into the conversation; it does not rewrite the compacted
  history. The summary remains what the model sees by default.
