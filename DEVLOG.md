# Development log

Newest first. Each entry is a real failure: symptom, evidence, root cause, fix,
and **what the initial diagnosis got wrong**.

That last column exists because diagnosis was the hard part of this project, not
design. The same class of failure recurred, and each time the first hypothesis
was disproved by data. Keeping the wrong reasoning on paper is the only way the
next person avoids repeating it.

---

## 2026-12-05 — 74% of an archive was the system prompt

### Symptom

A user compacted a session eight times and asked whether the result was healthy.
The archive verified perfectly — 75/75 checksums, turns 0–17 with no gaps, every
chunk readable — and was still mostly garbage.

### Evidence

```
session-eafb3619…   77,391 chars total
  turn 0            56,972 chars   73.6%
  turns 1–17        20,419 chars   26.4%
```

Turn 0 held 50 chunks: the system prompt, injected `<system-reminder>` blocks,
`Time sampled` stamps, a replayed compaction checkpoint, and 12,306 characters of
a `glob` result listing 442 paths. Recall would surface a slice of a directory
tree where the user had asked about a decision.

The existing filter was supposed to handle this. It caught 5 of 59 — and 0 of
565 in later turns, where it worked perfectly. The difference was not the turn
number: `splitChunks` had already cut the machinery into 2,000-character pieces,
so only the first piece still began with `<system-reminder>`.

### Root cause

Three layers, each invisible from the layer above:

1. **Filtering happened per message, not per block.** A user turn carrying a
   `<system-reminder>` block plus a real question was judged by the joined
   string's prefix.

2. **The system prompt is not one block.** It arrived as four siblings —
   "You are an AI agent…", "Track every background job id…", "Start independent
   delegations…", "The runtime context names…". Only the first matches a prefix
   rule, so per-block filtering kept three of four.

3. **A spilled listing has no distinguishing prefix.** Continuation chunks begin
   mid-path, e.g. `vise_re\ilspy\ProDataGrid…`, so no prefix rule can catch them.

### Fix

`isMachinery()` in `lib/chunker.js`, applied per block in `blocksToText`:

- anchored prefixes for the known kinds;
- `isInstructionMessage` — if the opening block is the agent's instructions *and
  no later text block is real*, drop the message whole;
- `looksLikeListing` — drop text where ≥80% of lines are bare paths.

### What the initial diagnosis got wrong

Three attempts, two of which deleted real data:

| # | Fix attempted | Result |
|---|---|---|
| 1 | Add prefixes for the four prompt paragraphs | Missed the mid-path listing chunks |
| 2 | Drop the message when its first block is the prompt | **Deleted a real question** that followed the prompt |
| 3 | `looksLikeListing` matching any `a\b` pair | **Dropped 17 chunks of source code** |

Attempt 3 is the one worth recording. Source code is full of backslashes —
escapes, JSON strings, regexes — so `"/)) {\n if (cur && cur.length…"` looked like
a path. The rule now requires no `{ } ( ) = ; < >` on the line and a file
extension at the end, and the tests include a JSON fragment, a PowerShell command
and a JS brace block specifically to keep it honest.

Attempt 2 failed the opposite way: a turn can open with the system prompt and
*then* ask a real question. The rule now requires that **nothing else** in the
message is real text.

Both were caught by tests written from the real archive, not by review.

### Verification

```
20 files, 532 pass, 0 fail

whole archive : 927,878 -> 880,812 chars  (-5.1%, 26 chunks dropped)
target session:  77,398 ->  36,521 chars  (-52.8%, 22 chunks dropped)

chunks dropped that begin with 用户： or 助手：   0
```

That last number is the one that matters. A filter that removes 52.8% of a
session is only safe if it removes nothing that was said.

---

## 2026-12-05 — Recall was spending 42% of its tokens on commands

### Symptom

User report: recall returns mostly tool output, so it is expensive and burns
tokens. The natural reading was "tool results dominate the archive."

### Evidence

Measured the archive directly (448 rows, 643,727 chars):

```
prose             351,454 chars   54.6%
tool-call lines   289,716 chars   45.0%
tool-result lines       0 chars    0.0%
```

The first assumption was wrong twice over:

- **Tool results are not in the archive at all.** `collectTurn` reads only
  `user/message` and `assistant/message` events; tool output is recorded
  elsewhere, so `blocksToText`'s `tool_result` branch has never run in
  production. 0 of 611 chunks contain `[result]`.
- **What is there is tool *arguments*** — the JSON of every command, complete
  with escaped quotes and newlines.

The worst real case: one chunk of 18,998 chars (~5,937 tokens) where 14 tool
calls accounted for 18,762 chars and the actual content was 316 chars of
conclusions. A recall of that chunk spent 98% of its budget on commands.

### Root cause

Nothing was broken. Archiving tool arguments is correct — the archive promises
losslessness, and the arguments are part of what happened. The defect was
**rendering the whole chunk into the tool result**, with no way to ask for less.

A recalled command shows what was *attempted*, not what was *learned*. Re-reading
a 900-character PowerShell one-liner does not answer "what did we decide" or
"what was the error".

### Fix

`lib/render.js` splits a chunk into prose and tool lines at **render** time.
`recall_context` gained `detail`:

- `prose` (default) — drops tool-call lines, appends `[+ N tool call(s), M chars
  omitted — pass detail:'full' to include them]`, plus a summary line after all
  results.
- `full` — the chunk byte-for-byte.

Measured on the real archive: **42.1% reduction** (643,727 → 373,000 chars),
~567 tokens saved per `k=3` recall.

### Why elision is at render time, not write time

Truncating on write would have been simpler and would have broken the one thing
this project promises. The archive keeps every byte; only the view is narrowed.
That is also why `detail: 'full'` can be offered at all.

### The failure mode guarded against

Silent omission. A chunk that comes back looking complete but is missing its
commands is worse than an expensive one, because the caller cannot know to ask
for more. Every elision is counted and announced, and there is a test for the
pathological case where a chunk is *only* tool calls — that must return the
marker, never an empty string.

### Verification

```
19 files, 490 pass, 0 fail
reduction on real archive: 42.1%
worst-case chunk: 18,998 -> 316 chars
```

---

## 2026-12-04 — Every test run leaked a temp directory

### Symptom

Found by accident while cleaning up something else: `%TEMP%` held **201
directories named `pc-*`, 4.9 MB**, accumulated over about a day of development.
Nothing reported it. The tests passed.

### Evidence

```
pc-e2e-*       51   from compaction-live.mjs
pc-order-*     61   from compaction-order.mjs
pc-noinject-* 105   from compaction-order.mjs
pc-vec-*        9   from vector-write.mjs
pc-src*        12   from embed-source.mjs
pc-scope-*      3   from cordis-loader.mjs
```

Each contained one `slots.db`. Measuring before/after a single test file
identified which file leaked how many per run.

### Root cause

Three distinct bugs, in order of how much they mattered:

1. **`process.exit()` abandons pending async work.** Tests that ended with
   `await rm(dir); process.exit(...)` looked correct and were not: the `await`
   is scheduled, then `exit` kills the process before it runs.

2. **The obvious fix does not work on Windows.** Moving the removal into
   `process.on('exit', () => rmSync(...))` still failed, because `exit`
   listeners run *before* the OS releases file handles. With `slots.db` open,
   `rmSync` threw `EBUSY`; the handler swallowed it and the directory survived.
   Verified directly: the handler ran, `existsSync(dir)` was still `true`.

3. **`apply()` creates a store the test cannot reach.** `compaction-live` and
   `compaction-order` build a `Context`, call `apply()`, and never dispose it.
   The plugin registers `ctx.effect(() => () => store.close())`, but a test that
   calls `process.exit()` never triggers that effect, so the handle stayed open.

### Fix

`test/temp.mjs` provides `tempDir()`, `trackClose()`, and an explicit
`cleanup()` that closes handles **then** removes. Tests call `cleanup()` while
the process is still alive — the only moment Windows permits the unlink.

`index.js` now attaches the store to the context:

```js
ctx.pseudoContextStore = store
```

so a test (or a diagnostic tool) can close it. That is also what makes
`tools/*.mjs` able to inspect a live store rather than guessing at paths.

A `process.on('exit')` sweep remains as a fallback for the no-open-handle case
and for Ctrl-C, but it is no longer the mechanism relied on.

### What the initial diagnosis got wrong

Four attempts, each disproved by measurement:

| # | Fix attempted | Why it failed |
|---|---|---|
| 1 | Add `await rm()` before `process.exit()` | `exit` abandons it |
| 2 | Move removal into an `exit` handler | Runs before handles are released |
| 3 | Install the handler at module load instead of lazily | Ordering was never the problem |
| 4 | Add a closer and retry in the exit handler | Still inside `exit`, still too early |

The measurement that actually located the cause was printing
`existsSync(dir)` from inside the exit handler. It answered "is the sweep
running" and "did it succeed" separately, which no amount of reading the code
had done.

**A cleanup that cannot be observed is not known to work.** Every one of these
four attempts looked correct in review and none of them cleaned anything.

### Verification

```
19 files, 464 pass, 0 fail
leftover after full suite: 0
```

Before the fix, one suite run left 3 directories. Over this session, 201.

---

## 2026-12-04 — Two embedders, one vector matrix

### Symptom

None yet. Caught in review before release, which is the only reason it is a
near-miss rather than a data-quality bug.

`recallSemantic` preferred a host-provided `embedding` service and fell back to
the configured HTTP endpoint. The archive, meanwhile, was written by whichever
embedder was configured at the time. If both existed, the query vector and the
document vectors could come from different models.

### Evidence

The two paths were independent:

```js
// write: always the HTTP client
vector = await embedder.embed(pieces[i])

// read: host first, HTTP only if the host is absent
const hostEmbed = ctx.get?.('embedding') ?? null
if (hostEmbed) qv = normalize(Float32Array.from(await hostEmbed.embed(query)))
```

The only guard was `if (qv.length !== vecs.dim) return []`. That catches a width
mismatch and nothing else.

### Root cause

Cosine similarity is defined for any two vectors of equal length. It does not
know that `bge-m3` and `all-MiniLM` place unrelated words in unrelated places.
Two 1024-dim vectors from different models produce a finite score that sorts
plausibly and means nothing.

`test/embed-source.mjs` demonstrates the failure concretely: with two sources
mixed, a foreign chunk that happens to point in the same direction as the query
scores **1.0** and is returned as a perfect hit. Filtering by source leaves only
the real one.

This is worse than a dimension mismatch, because a dimension mismatch returns
nothing and looks like a miss, while a semantic mismatch returns confident
garbage.

### Fix

Record the source with the vector, and only compare within one source.

- `slots.embed_source` holds `http:<host:port>/<model>` or `host`.
- `loadVectors(source)` filters to one space and caches per source.
- `recallSemantic` decides the source first, then loads only that space.

`loadVectors` also now drops rows whose width disagrees with the batch. The old
code computed `dim` from the first row and then constructed
`new Float32Array(buffer, offset, dim)` for every row — which throws on a short
buffer and silently misaligns every later row on a long one.

The schema change is a migration, not a reset: `PRAGMA table_info` guards the
`ALTER TABLE`, so an existing archive keeps working.

### What the initial diagnosis got wrong

Not applicable — this was caught by a reviewer reading the two paths side by
side, not by a failing test. The lesson is the one worth keeping:

**Two code paths that produce comparable values must agree on how those values
are produced, and the type system will not tell you when they don't.**

Both paths were individually correct and individually tested. `embed.mjs` proved
the client works; `vector-write.mjs` proved vectors round-trip. Nothing asserted
that the thing writing and the thing reading were the same model.

### Verification

```
== 4. a coincidental direction match would be a false positive ==
  ok   mixed: two chunks look like perfect hits
  ok   filtered: only the real one
```

27 assertions in `test/embed-source.mjs`.

---

## 2026-12-04 — The test runner counted four files as zero

### Symptom

`npm test` reported `370 pass` while four files in the run printed their own
summary of `14 passed, 0 failed`. The totals did not add up, and nobody noticed
because the number was plausible.

### Evidence

Two summary formats had accumulated:

```
通过 20 / 失败 0        ← original tests
14 passed, 0 failed     ← tests written later
```

The runner parsed only the first. Files using the second were recorded as
`0 pass, ok` — they ran, their assertions passed, and their count vanished.

A second, larger version of the same bug: the file filter used
`!/probe\.mjs$/`, and in a shell round-trip the `$` was consumed, so the regex
became `probe\.mjs` and the anchor was lost. The runner was executing 23 files
instead of 17, including five diagnostics that print no summary and exit 0 —
invisible because `0 pass, ok` looks like a passing file.

### Root cause

A test runner that reports a wrong number in the reassuring direction is worse
than one that fails. `370 pass` invites no scrutiny; `370 pass` when four files
were silently dropped invites a false sense of coverage.

### Fix

- Parse both summary formats.
- Filter diagnostics by an explicit predicate (`isTest`) rather than a regex
  built in a shell.
- Treat `exit != 0` **without** a summary line as `CRASHED`, reported separately
  from an assertion failure — a file that never ran is not a file that passed.
- Detect `spawnSync().error` and report the environment refusal once, exiting
  with a distinct code, instead of emitting 23 identical empty failures.

### What the initial diagnosis got wrong

I trusted the number. The README had said `400 assertions` for two turns after
the real count was 370, and 370 itself was wrong. Each time I updated it by
re-running the runner rather than by counting what the runner was skipping.

**A test count is a claim about coverage. Verify it the way you would verify any
other claim.**

### Verification

```
18 files, 464 pass, 0 fail
all green
```

---

## 2026-12-04 — Semantic recall was dead: nothing ever wrote a vector

### Symptom

None. That is the problem.

`recallSemantic` was implemented, the embedding client was implemented and
tested, the status tool reported the endpoint as `working`, and the README
described semantic recall as a supported feature. No test failed. No warning was
logged. Recall simply used lexical search and looked like it worked, because
lexical search does work.

Found by asking one question of the code rather than the docs: *who passes
`vector` to `store.put`?*

### Evidence

```
$ grep -rn "store.put(" index.js lib/
index.js:413:  const slot = await store.put({

$ grep -n "vector" lib/store.js
134: async put({ ..., vector = null, ... })
203:   vector ? Buffer.from(new Float32Array(vector).buffer) : null,
313: loadVectors() {
```

`put` accepted a vector. `loadVectors` read the column. **Nothing in between ever
supplied one.** Every row in the `embedding` column was NULL.

The consequence chains silently:

1. `archiveTurn` calls `store.put` without a vector.
2. The `embedding` column is NULL for every chunk.
3. `loadVectors()` returns `{ keys: [], matrix: ..., dim: 0 }`.
4. `recallSemantic` hits `if (vecs.keys.length === 0) return []`.
5. The caller merges `[]` with lexical results and reports success.

Every step looks correct in isolation. The feature was never on.

### Root cause

The write path and the read path were built in separate passes and never joined.
`store.put` was given a `vector` parameter because the schema had a column for
it — the parameter documented an intention, not a call site. Nothing enforced
that the intention was honoured, and no test covered the join because each half
tested clean on its own.

### Fix

Embed at write time, in `archiveTurn`:

```js
let vector = null
if (embedder !== null) {
  try { vector = await embedder.embed(pieces[i]) } catch { vector = null }
}
const slot = await store.put({ ..., vector })
```

Two properties matter more than the call itself:

- **Embedding happens on write, never on query.** Writes are bounded by how fast
  a human produces turns; queries are bounded by how often the model reaches for
  memory. Embedding the archive at query time would make recall cost grow with
  archive size.
- **A null vector is not a failure.** `embedder.embed` returns null on any error
  and never throws, so an unreachable endpoint degrades a chunk to lexical-only
  instead of failing the archive. `test/vector-write.mjs` asserts this.

### What the initial diagnosis got wrong

Nothing — this one was found by inspection, not by a failed hypothesis. Recorded
because the *reason* it survived so long is instructive: a feature whose absence
is indistinguishable from its presence will not be caught by testing the parts.
`embed.mjs` proved the client worked. `store.js` proved vectors round-trip. The
gap was between them, and only an end-to-end question found it.

**A parameter with no caller is a claim, not a capability.**

### Verification

```
== 3. the endpoint is actually called ==
  ok   embed returned a vector
  ok   embedding non-null after write
  ok   request was actually sent
  ok   vector table contains the new chunk
```

24 assertions in `test/vector-write.mjs`, including that dedupe does not
overwrite the original vector and that mixed-dimension rows cannot enter the
matrix.

---

## 2026-12-04 — Compacted chunks lost their turn number

### Symptom

The manifest read `Turns 0–0 were condensed`. Compaction *was* being hijacked
(`provider=pseudo-context`, no LLM call), but the range was always zero.

A user pointed this out twice, and the second time corrected my misattribution:

> but no, in session-<id redacted> I had it fully recover
> every time

> but I see it says Turns 1–7 were condensed?

### Evidence

In `slots.db`, every chunk written by compaction had `turn=0`, while chunks from
the live listener had correct turns (1, 2, 3):

```
2026-12-04T12:26:59  0  turn=0  turn  len=1082
2026-12-04T12:26:59  0  turn=0  turn  len=16
2026-12-04T12:08:58  0  turn=4  turn  len=38     ← live listener, correct
```

The session event log showed the model replying in full every turn:

```
12:33:05  assistant/message  turn=1  msgKeys=role,content,source,id
12:33:47  assistant/message  turn=2  msgKeys=role,content,source,id
```

The decisive detail: **`turn` is on the event, not on the message.**

### Root cause

`deriveEventMessage` in the session package:

```js
function deriveEventMessage(event, projectedMessages) {
  switch (event.type) {
    case "user/message": return event.data;              // drops turn
    case "assistant/message":
      return event.data.message;                          // also drops turn
```

And compaction's input is built from exactly that:

```js
const regionMessages = shadowedSeqs.map((seq) => session.deriveEventMessage(session.eventAt(seq)))
```

So `input.messages` can never carry a turn number, no matter how many turns the
conversation had. Reading turn off the messages was a dead end by construction.

### Fix

Read the turn range from the session event log instead. `sessionTurnRange` lives
in `lib/chunker.js` and is shared by all three call sites (subclass engine,
in-place hook, archiver), so they cannot drift:

```js
export function sessionTurnRange(session) {
  const last = session.seq
  for (let seq = last; seq >= Math.max(0, last - 400); seq--) {
    const turn = session.eventAt(seq)?.data?.turn
    // collect min/max, bounded scan
  }
}
```

Archiving takes **one snapshot, grouped by turn** rather than calling
`collectTurn` per turn — the latter re-reads `session.snapshotEvents()` each time,
so a 7-turn span would copy the whole event log seven times.

### What the initial diagnosis got wrong

Three wrong turns, in order:

1. **Assumed `archiveTurn` hardcoded 0** — changed it to read `message.turn`. No
   effect, because messages have no turn.
2. **Assumed the user acted too fast and the model hadn't replied** — the user
   denied it, and the event log confirmed four complete turns. The user was right.
3. **Treated the manifest and the chunk archive as one bug** — they were two.
   The manifest range was already fixed (`Turns 1–7` correct); the chunks were
   still turn 0. The report conflated them and the user caught it.

Lesson: **printing the event log beats hunting for a field on the message
object.** That tool existed the whole time.

### Verification

```
13:05:57  turn=8  turn  len=721    ← new code, real turn
overlap:  0.0%
```

---

## 2026-12-04 — Compaction hijack never took effect

### Symptom

Fourteen consecutive compactions, all `provider=<stock>`, and
`compaction-hook.jsonl` was never created. Meanwhile the status file claimed
health:

```json
{ "mounted": true, "via": "backend", "fallbackInstalled": false }
```

### Evidence

A service-table dump settled it:

```json
{
  "impls": [
    { "constructorName": "BasicCompactionEngine", "isPseudoContext": false, "fiberState": 2 },
    { "constructorName": "BasicCompactionEngine", "isPseudoContext": false, "fiberState": 2 },
    { "constructorName": "BasicCompactionEngine", "isPseudoContext": false, "fiberState": 2 },
    { "constructorName": "BasicCompactionEngine", "isPseudoContext": false, "fiberState": 2 }
  ]
}
```

**Four compaction registrations, all stock, all active. No instance of mine in
the table at all.**

### Root cause

The preset config isolates the service per preset:

```yaml
- id: compaction
  name: cordis:group
  group: true
  isolate:
    compaction: true        # one realm per preset
  config:
    - id: compaction-basic
      name: '@deepseek-ai/dsh-compaction-basic'
```

And the loader's isolate handling:

```js
if (label === true) realm = entry.realm ??= new LocalRealm(entry)
```

`true` creates a **LocalRealm** — a fresh Symbol per entry. Four presets means
four independent `compaction` service slots, all described as
`compaction#compaction` but under different Symbols.

The plugin registered at the profile root. Subclass registration landed in the
root realm, which **no preset resolves from**. So `ctx.get('compaction')`
returned my own instance (`resolved: "self"`), while compaction actually ran on
somebody else's.

### Fix

Walk the service table and patch **every** engine:

```js
for (const key of Reflect.ownKeys(store)) {
  const impl = store[key]
  if (impl?.name === 'compaction') addEngine(impl.value)
}
```

The event listener re-attaches on every pass too — a new preset can appear after
the plugin activates, and only patching covers an isolated realm.

### What the initial diagnosis got wrong

Six wrong turns:

| # | Hypothesis | Why it was wrong |
|---|---|---|
| 1 | Load order | Added an event fallback; still failed |
| 2 | `ctx.get` strict gating | Real, but not sufficient |
| 3 | `ctx.isolate()` boundary | Disproved: DSH never calls `ctx.isolate()` |
| 4 | Isolate table detached, key became `"undefined"` | Reproducible in a probe, but `provide` throws on duplicate names — four entries can't be four live generations |
| 5 | Bare-name resolution failing; switched to `ctx.loader.import` | Fixed resolution, hijack still dead |
| 6 | Missing `inject` dependency | Added it; `deps` all `object`, still dead |

The turning point was **printing the service table** instead of reasoning about
resolution paths. The first six questions were all "what does my scope resolve
to", and the answer was always "my instance" — because that was true. Nobody
asked "how many are in the table".

A user put it plainly:

> you have the source code, why is this so hard? you already have the global. if
> it were a black box I would never say this, but you have the source

Correct. With the source in hand there was no excuse for guessing.

### Verification

```
{"decision":"patched-all","engines":6,"patched":5}
{"decision":"hijacked","chunks":9,"chars":11631,"provider":"pseudo-context"}
```

---

## 2026-12-04 — Duplicate archive writes on repeated compaction

### Symptom

A fair question from a user:

> if we compact repeatedly within one conversation, is the later storage full or
> incremental? because repeated full storage would be extremely inefficient

### Evidence

320 chunks, 2 duplicates, 0.6% overhead. Low — but **by luck, not by design**:
the compacted span was mostly messages the live listener hadn't archived yet.

### Root cause

`store.put` deduped only by key:

```js
const key = makeKey(sessionId, turn, step, chunkId)
if (this.get(key)) return existing
```

Compaction re-chunks a span, so `step`/`chunkId` differ from the live listener's.
Different key, same bytes, written twice.

### Fix

Content-level dedupe, **restricted to across batches**:

```sql
SELECT * FROM slots WHERE session_id = ? AND sha256 = ? AND timestamp <> ? LIMIT 1
```

`timestamp` is the discriminator: every chunk from one archiver call shares that
call's stamp, so requiring a *different* stamp keeps a single message's repeated
fragments from collapsing.

The first version omitted that condition and `compaction-e2e` failed immediately:

```
❌ reassembled text matches the original
   original 10004 chars, reassembled 6004
```

Two identical fragments inside one message (two identical tool outputs) were
merged, and the span could no longer be reassembled.

**Dedupe must not break losslessness.** That is the hard constraint, and the test
guards it.

### Verification

```
13:05:57  chunks=1  re-stored=0  new=1
overlap:  0.0%
```

---

## Appendix: diagnostic tools

What actually helped, versus what the log claimed:

| Tool | Question it answers |
|---|---|
| `tools/store.mjs` | How many `compaction` services exist? Which are active? |
| `tools/session-events.mjs` | What is on the events? What fields do messages carry? |
| `tools/chunks.mjs` | Which turn did a given chunk land in? |
| `tools/dedupe.mjs` | Is any content stored twice? |
| `tools/overlap.mjs` | How much do consecutive compactions overlap? |
| `tools/summaries.mjs` | Who produced each summary? Any LLM calls? |
| `compaction-hook.jsonl` | The raw record of every hook decision |

The status file answers "what did I think happened". These answer "what actually
happened". When they disagree, believe the second one.
---

## 2026-12-07 — Recall levels: the prompt and the tool told different stories

### Symptom

Under the default `auto` level, the system prompt stated one budget and the tool
enforced another. The prompt said "1 recall per 10 turns"; the footer of a
`recall_context` result said "1 of 2 left". Both numbers were produced by the
same setting in the same turn.

### Root cause

`auto` resolves the level from the conversation's reasoning effort, and the two
callers read that effort through different seams:

- **Prompt assembly** carries no session identity. `AssembleContext` exposes only
  an opaque `scope` key, so `effortOf()` had no session to read.
- **`recall_context`** runs with `exec.agent`, whose `id` is the `SessionId`, so
  it could.

The prompt side handled the missing session by falling back:

```js
const effort = sessionId === undefined ? undefined : effortOf(sessionId)
return levelForEffort(effort)   // undefined -> 'low' -> budget 1/10
```

The tool side resolved the real effort (`low`), which `levelForEffort` maps to
`medium` (`2/10`) — deliberately, so that low reasoning still gets a working
check. Two different rungs, one turn, and the model had no way to tell which was
real.

### Fix

Return `null` instead of a fallback rung, and let the prompt state the *rule*
while the tool reports the *numbers*:

```js
if (cfg.recallLevel !== 'auto') return cfg.recallLevel
if (sessionId === undefined) return null   // genuinely unknowable here
```

`AUTO_PROMPT` then says the budget follows the reasoning effort and names
`recall_context` as authoritative, because that call is computed from the real
conversation. The two can no longer disagree, because the prompt stops claiming
a number at all.

### What the first fix got wrong

The first attempt was to make the prompt side guess *better* — pick `high`
instead of `low`, on the theory that it was "close enough". That is the same bug
with a smaller gap: any fixed rung in the prompt can contradict the tool. The
right move was to stop asserting a number, not to assert a more accurate one.

### Verification

`test/recall-levels.mjs` asserts that the auto block prints no countdown and no
rate, and that it names the tool as authoritative. A regression here would show
up as a number appearing in the prompt block.

---

## 2026-12-07 — The settings route could not save its own default

### Symptom

`POST /pseudo-context/config {"recallLevel":"auto"}` returned
`400 unknown value`. The other five levels saved fine.

### Root cause

The enum was built from the rung table:

```js
values: Object.keys(RECALL_LEVELS)   // off, low, medium, high, max
```

`auto` is not a rung — it names a resolution rule — so it was absent. The
default was therefore the one value the settings page could not restore.

### Fix

```js
values: ['auto', ...Object.keys(RECALL_LEVELS)]
```

### Note on a false alarm

A report claimed the settings page never persisted anything, based on finding no
`recallLevel` in any `.dsh` yml and the plugin's `activation.json` showing all
defaults. That conclusion was wrong, and the mistake is worth recording.

The route writes through `configEditor.edit(entry)`, which persists to the
**profile's** `cordis.patch.yml`
(`~/.dsh/profiles/<name>/cordis.patch.yml`) — not to the plugin package's own
`cordis.patch.yml`, which is an install-time default template that is never
rewritten. The search had covered `.dsh` but the file had genuinely not been
written yet, because nothing had been saved at that point.

Verified by posting a value and watching the profile file change at the expected
line, then restoring it.

---

## 2026-12-07 — The test runner under-counted by 61 assertions

### Symptom

`npm test` reported `25 files, 558 pass, 0 fail`, but four files showed
`0 pass` despite exiting 0.

### Root cause

The runner parsed two summary formats and missed a third:

- Chinese: `通过 12 / 失败 0`
- English: `12 passed, 0 failed`
- `node --test`: `ℹ pass 21` / `ℹ fail 0`

Every test written against `node:test` emits the third one, so
`recall-levels`, `settings-client`, `settings-diagnostics` and
`settings-route` were counted as zero.

### Fix

Match the `pass N` / `fail N` labels directly, requiring the line to end after
the number so a per-test line containing the word cannot match.

### Why this mattered

A counter that under-reports is worse than no counter: it looks like coverage
while hiding it. The comment already in the file warned about exactly this
failure mode in the other direction — the fix had simply missed one format.

Corrected total: **619 assertions across 25 files**.
