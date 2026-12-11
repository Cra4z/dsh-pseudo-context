/**
 * Recall levels: a ceiling from the user, a floor from the reasoning effort.
 *
 * ## The two halves of the policy
 *
 * A ceiling alone is not a policy — "you may spend up to three" is satisfied by
 * spending none, and a model that never looks drifts silently. So the policy has
 * two halves that come from different places:
 *
 *   - the **ceiling** is what the user set in the settings page;
 *   - the **floor** is what their reasoning effort implies.
 *
 * The floor is what this file is mostly about. It is the part that cannot be
 * derived from the model's own judgement, because the whole premise is that the
 * model's judgement about whether it needs to look is unreliable.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  RECALL_LEVELS,
  RECALL_LEVEL_ORDER,
  RECALL_TOOL_LEAD,
  EFFORT_FLOOR,
  AUTO_LEAD,
  AUTO_PROMPT,
  budgetBounds,
  budgetLines,
  floorForEffort,
  levelForEffort,
} from '../lib/levels.js'

test('the ladder has five rungs, cheapest first', () => {
  assert.deepEqual(RECALL_LEVEL_ORDER, ['off', 'low', 'medium', 'high', 'max'])
  for (const name of RECALL_LEVEL_ORDER) {
    assert.ok(RECALL_LEVELS[name] !== undefined, `${name} must exist`)
  }
})

test('ceilings rise with the rung, ignoring the null at off', () => {
  // `off` carries null rather than 0: null is "no ceiling", 0 would be "you may
  // not look". Collapsing the two would turn the no-policy rung back into a
  // prohibition.
  assert.equal(RECALL_LEVELS.off.budget, null, 'off must have no ceiling, not a zero one')
  const rungs = RECALL_LEVEL_ORDER.filter((n) => RECALL_LEVELS[n].budget !== null)
  const perTurn = rungs.map((n) => RECALL_LEVELS[n].budget / RECALL_LEVELS[n].window)
  for (let i = 1; i < perTurn.length; i++) {
    assert.ok(
      perTurn[i] > perTurn[i - 1],
      `${rungs[i]} (${perTurn[i]}) must exceed ${rungs[i - 1]} (${perTurn[i - 1]})`,
    )
  }
})

test('every rung offers its tools, including off', () => {
  // An earlier version withdrew the tools at `off`. That made `off` the only
  // rung that reduced what the model could do, when every other rung only shapes
  // how hard it is pushed — and a model that cannot look will reconstruct.
  for (const name of RECALL_LEVEL_ORDER) {
    const level = RECALL_LEVELS[name]
    assert.equal(typeof level.tools, 'boolean', `${name}.tools must be declared`)
    assert.equal(level.tools, true, `${name} must keep its tools; off removes policy, not capability`)
  }
})

test('the floor rises with the reasoning effort', () => {
  // The user's rule: a harder-thinking conversation is one where accuracy is
  // the point, so it must not be allowed to run a whole window unchecked.
  assert.ok(EFFORT_FLOOR.low <= EFFORT_FLOOR.medium)
  assert.ok(EFFORT_FLOOR.medium <= EFFORT_FLOOR.high)
  assert.ok(EFFORT_FLOOR.high <= EFFORT_FLOOR.max)
  assert.equal(EFFORT_FLOOR.max, Math.max(...Object.values(EFFORT_FLOOR)))
})

test('off reasoning does not force any recall', () => {
  // `off` is a choice about deliberation, and it still gets the safety net of
  // being able to look — but nothing is mandatory.
  assert.equal(floorForEffort('off'), 0)
  assert.equal(floorForEffort(undefined), 0)
  assert.equal(floorForEffort(null), 0)
})

test('an unknown effort imposes no floor', () => {
  // A provider this plugin has never seen must not invent an obligation.
  assert.equal(floorForEffort('turbo'), 0)
})

test('the floor never exceeds the ceiling', () => {
  // The user's ceiling is an instruction; the floor is a default that yields to
  // it. A user who pins a one-recall ceiling while running `max` reasoning must
  // get one, not the two the floor would otherwise demand.
  const low = budgetBounds(RECALL_LEVELS.low, 'max')
  assert.equal(low.floor, 1, 'a one-recall ceiling clamps a two-recall floor to one')
  assert.equal(low.ceiling, 1)
})

test('off has neither ceiling nor floor', () => {
  // The whole point of the rung: no arithmetic at all. A floor here would be
  // exactly the imposition `off` exists to remove, and a ceiling would make it
  // a prohibition rather than an absence of policy.
  const bounds = budgetBounds(RECALL_LEVELS.off, 'max')
  assert.equal(bounds.ceiling, null)
  assert.equal(bounds.floor, 0)
})

test('off says nothing about allowance', () => {
  // No countdown, no debt. Reporting "0 of null left" would be worse than
  // silence, and reporting a floor would contradict the rung.
  const bounds = budgetBounds(RECALL_LEVELS.off, 'max')
  const text = budgetLines(RECALL_LEVELS.off, undefined, bounds).join(' ')
  assert.match(text, /no budget/i)
  assert.doesNotMatch(text, /\d+ of \d+/, 'off must not print a countdown')
  assert.doesNotMatch(text, /owe/i, 'off must not print a debt')
})

test('budgetBounds reports both halves for a normal case', () => {
  const bounds = budgetBounds(RECALL_LEVELS.high, 'max')
  assert.equal(bounds.ceiling, 3)
  assert.equal(bounds.floor, EFFORT_FLOOR.max)
  assert.equal(bounds.window, RECALL_LEVELS.high.window)
})

test('auto maps each effort onto the same-named rung, except low and off', () => {
  assert.equal(levelForEffort('max'), 'max')
  assert.equal(levelForEffort('high'), 'high')
  // `low` reasoning lands mid-ladder rather than at the frugal end: thinking
  // briefly is not a licence to fabricate a path.
  assert.equal(levelForEffort('low'), 'medium')
  // `off` reasoning still keeps the safety net.
  assert.equal(levelForEffort('off'), 'low')
  assert.equal(levelForEffort(undefined), 'low')
})

test('an unknown effort degrades to high, not to no policy', () => {
  assert.equal(levelForEffort('turbo'), 'high')
})

test('the prompt states the floor as an obligation', () => {
  const lines = budgetLines(RECALL_LEVELS.high, undefined, { ceiling: 3, floor: 1, window: 10 })
  const text = lines.join(' ')
  assert.match(text, /at least 1/)
  assert.match(text, /even if nothing seems to need checking/i)
})

test('no floor means no obligation language', () => {
  const lines = budgetLines(RECALL_LEVELS.low, undefined, { ceiling: 1, floor: 0, window: 10 })
  assert.doesNotMatch(lines.join(' '), /at least/i)
})

test('the running count reports what is still owed', () => {
  // 1 spent of a floor of 1 owes nothing, even though the ceiling has room.
  const met = budgetLines(RECALL_LEVELS.high, { used: 1, remaining: 2, windowTurns: 4 }, {
    ceiling: 3, floor: 1, window: 10,
  })
  assert.doesNotMatch(met.join(' '), /owe/i)

  // Nothing spent of a floor of 2 owes two.
  const owed = budgetLines(RECALL_LEVELS.high, { used: 0, remaining: 3, windowTurns: 2 }, {
    ceiling: 3, floor: 2, window: 10,
  })
  assert.match(owed.join(' '), /still owe 2/)
})

test('exhausting the ceiling implies the floor was met', () => {
  // This is an invariant, not a message: `budgetBounds` clamps floor <= ceiling,
  // so `used >= ceiling` implies `used >= floor`. An earlier version printed a
  // "floor was not met" note in this branch, which was unreachable — it read as
  // a live guarantee while being dead code. The invariant is what to assert.
  for (const level of Object.values(RECALL_LEVELS)) {
    for (const effort of ['off', 'low', 'medium', 'high', 'max', undefined]) {
      const { ceiling, floor } = budgetBounds(level, effort)
      assert.ok(floor <= ceiling, `floor ${floor} must not exceed ceiling ${ceiling}`)
    }
  }
  // And the branch that reports exhaustion says nothing about a missed floor,
  // because that state cannot occur.
  const lines = budgetLines(RECALL_LEVELS.high, { used: 3, remaining: 0, windowTurns: 7 }, {
    ceiling: 3, floor: 2, window: 10,
  })
  const text = lines.join(' ')
  assert.match(text, /0 of 3/)
  assert.doesNotMatch(text, /floor/i, 'an exhausted ceiling cannot also be a missed floor')
})

test('no rung asks the model to judge its own confidence', () => {
  // The failure mode the level design exists to avoid: "when unsure" and "when
  // the answer is not in context" both require introspection the model cannot
  // perform. A level states effort, ceiling and floor instead.
  for (const name of RECALL_LEVEL_ORDER) {
    const text = RECALL_LEVELS[name].prompt.join(' ')
    assert.doesNotMatch(text, /when you (are )?(unsure|uncertain)/i,
      `${name} must not trigger on self-assessed uncertainty`)
    assert.doesNotMatch(text, /if you (do not|don't) know/i,
      `${name} must not trigger on self-assessed ignorance`)
  }
})

test('every rung has a tool lead, including off', () => {
  for (const name of RECALL_LEVEL_ORDER) {
    assert.equal(typeof RECALL_TOOL_LEAD[name], 'string', `${name} needs a tool lead`)
  }
  // `off` keeps its tools, so its lead must say "no budget" rather than nothing
  // at all — silence would let the generic description read as a nudge.
  assert.match(RECALL_TOOL_LEAD.off, /no recall budget/i)
  assert.ok(RECALL_TOOL_LEAD.max.length > RECALL_TOOL_LEAD.low.length,
    'max must push harder than low')
})

test('unresolved auto states the rule, never a rung', () => {
  // The bug this guards: the prompt section has no session, so it cannot read
  // the reasoning effort. An earlier version fell back to a rung and stated its
  // budget, while the tool resolved `auto` differently and enforced another —
  // two policies in one turn.
  assert.match(AUTO_LEAD, /reasoning effort/i)
  assert.match(AUTO_LEAD, /reports the remaining allowance/i)
  const prompt = AUTO_PROMPT.join(' ')
  assert.match(prompt, /AUTO archive effort/i)
  assert.match(prompt, /authoritative/i, 'the prompt must name the tool as the source of truth')
})

test('the auto block states no specific budget', () => {
  // A number here would be the same bug in a different costume: the prompt
  // cannot know which rung `auto` resolves to, so it must not print a count.
  const prompt = AUTO_PROMPT.join(' ')
  assert.doesNotMatch(prompt, /\b\d+\s*(of|\/)\s*\d+\b/, 'auto must not print a countdown')
  assert.doesNotMatch(prompt, /per \d+ turns/i, 'auto must not print a rate')
})

test('every rung has prompt text and a lead; auto is handled separately', () => {
  for (const name of RECALL_LEVEL_ORDER) {
    assert.ok(Array.isArray(RECALL_LEVELS[name].prompt))
    assert.equal(typeof RECALL_TOOL_LEAD[name], 'string')
  }
  // `auto` is not a rung, so it must not appear in either table.
  assert.equal(RECALL_LEVELS.auto, undefined)
  assert.equal(RECALL_TOOL_LEAD.auto, undefined)
})
