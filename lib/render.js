/**
 * Recall rendering: full text, or prose with tool calls elided.
 *
 * ## Why this exists
 *
 * Measured on a real archive (448 rows, 644 KB):
 *
 *     prose             351,454 chars   54.6%
 *     tool-call lines   289,716 chars   45.0%
 *     tool-result lines       0 chars    0.0%
 *
 * Tool *results* are never archived — `collectTurn` only reads `user/message`
 * and `assistant/message` events, and tool output lives elsewhere. What fills
 * the archive is tool *arguments*: the JSON of every command that was run.
 *
 * That is the expensive and least useful half. A recalled command shows what was
 * attempted, not what was learned; re-reading a 900-character PowerShell
 * one-liner in a 2000-character chunk spends tokens on procedure. A default
 * `recall_context(k=3)` therefore returns roughly 1,875 tokens of which ~45% is
 * command text.
 *
 * ## The trade this makes
 *
 * Elision happens at *render* time, never at archive time. The archive keeps
 * every byte, so `detail: 'full'` can still return the original. That is the
 * whole reason this is a render concern: the project's promise is losslessness,
 * and truncating on write would break it.
 *
 * The elision is also *announced*. A silent omission would make recall look
 * complete when it is not, and the caller would have no way to know a command
 * existed — the failure mode this project keeps running into.
 *
 * @module dsh-pseudo-context/lib/render
 */

/** Matches a line produced by `blocksToText` for a tool call. */
const TOOL_LINE = /^\[tool [^\]]*\]/

/**
 * Split a chunk into prose and tool-call lines.
 *
 * @param {string} text
 * @returns {{prose: string[], tools: string[]}}
 */
export function partitionLines(text) {
  const prose = []
  const tools = []
  for (const line of String(text ?? '').split('\n')) {
    if (TOOL_LINE.test(line)) tools.push(line)
    else prose.push(line)
  }
  return { prose, tools }
}

/**
 * Render one chunk for a recall result.
 *
 * `detail: 'full'` returns the text untouched. `detail: 'prose'` drops tool-call
 * lines and appends a marker naming how much was withheld, so the caller knows
 * both that something is missing and how to get it.
 *
 * Collapsing the prose runs of blank lines matters: removing every tool line
 * from a chunk that was mostly commands leaves long vertical gaps that cost
 * tokens for nothing.
 *
 * @param {string} text
 * @param {'prose' | 'full'} detail
 * @returns {{ text: string, omittedChars: number, omittedCalls: number }}
 */
export function renderChunk(text, detail) {
  const full = String(text ?? '')
  if (detail === 'full') {
    return { text: full, omittedChars: 0, omittedCalls: 0 }
  }

  const { prose, tools } = partitionLines(full)
  if (tools.length === 0) {
    return { text: full, omittedChars: 0, omittedCalls: 0 }
  }

  const kept = prose.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  const omittedChars = tools.reduce((n, l) => n + l.length + 1, 0)
  const marker = `[+ ${tools.length} tool call(s), ${omittedChars.toLocaleString('en-US')} chars `
    + `omitted — pass detail:'full' to include them]`

  // A chunk that is nothing but tool calls would otherwise render as the marker
  // alone — strictly less informative than the original, and it hides *which*
  // tools ran. Measured on a real session: 2 of 75 chunks were in this state.
  // Naming the tools costs one short line and answers "what was happening here".
  if (!kept) {
    return {
      text: `${describeTools(tools)}\n\n${marker}`,
      omittedChars,
      omittedCalls: tools.length,
    }
  }

  return {
    text: `${kept}\n\n${marker}`,
    omittedChars,
    omittedCalls: tools.length,
  }
}

/**
 * One compact line naming the tools a chunk used, with counts.
 *
 * `[tool recall_context] {...}` and `[tool recall_context] {...}` collapse to
 * `recall_context x2`, so a chunk of six calls reads in one line.
 *
 * @param {string[]} toolLines
 * @returns {string}
 */
function describeTools(toolLines) {
  const counts = new Map()
  for (const line of toolLines) {
    const m = /^\[tool ([^\]]*)\]/.exec(line)
    const name = (m?.[1] ?? '?').trim() || '?'
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  const parts = [...counts].map(([n, c]) => (c === 1 ? n : `${n} ×${c}`))
  return `[tool calls only: ${parts.join(', ')}]`
}
