/**
 * Recall levels: what each one tells the model, and what it may spend.
 *
 * ## Why levels instead of described triggers
 *
 * Two earlier designs described *when* to recall — "when unsure", "when the
 * answer is not in context". Both asked the model to inspect its own knowledge,
 * which is the one thing it demonstrably cannot do. A compacted model does not
 * feel a gap; it feels a question and produces an answer, and being wrong feels
 * exactly like being right. Any trigger keyed on that feeling therefore fails
 * precisely where it is needed.
 *
 * A level asks nothing of the model's self-knowledge. The user picks how much
 * effort this conversation is worth, the model is told a rate and a remaining
 * allowance, and it spends against that. The user also does not have to read
 * paragraphs to predict what will happen — the name says it.
 *
 * ## Why the levels mirror the reasoning-effort ladder
 *
 * DSH already has a vocabulary for "how hard should this turn work":
 * `off` / `low` / `high` / `max`, chosen per conversation and visible in the
 * model picker. Inventing a second, differently-shaped scale for recall would
 * force the user to learn two vocabularies and keep them consistent by hand.
 *
 * So the ladder is the same one with one extra rung. `auto` is the default and
 * follows whatever the conversation's reasoning effort currently is; the
 * explicit settings exist for the cases where the two genuinely should differ
 * (a `max`-effort conversation that is still only chatting, or a `low`-effort
 * one doing a long migration). A user who never opens this page gets a policy
 * that tracks the effort they already chose.
 *
 * ## Why the level carries a budget
 *
 * "Recall whenever it helps" with no ceiling is not a policy, it is an
 * invitation to recall every turn. Each level therefore names a window of turns
 * and how many recalls fit in it. The model is shown the rate and, from the
 * tool itself, its remaining allowance, so eagerness has a visible price and
 * frugality a visible benefit. A budget the model can count against is a policy;
 * a rule it cannot count against is only a preference.
 *
 * The windows are deliberately coarse. Turns are what the user perceives, and a
 * per-turn rate is something a person can sanity-check against their own
 * experience ("three lookups in ten turns"). Steps would be more precise and
 * completely opaque.
 */

/**
 * The ladder, cheapest first. Index order is meaningful: the settings page
 * renders in this order and `auto` resolution walks it.
 */
export const RECALL_LEVEL_ORDER = ['off', 'low', 'medium', 'high', 'max']

export const RECALL_LEVELS = {
  /**
   * No policy at all: no ceiling, no floor, tools available.
   *
   * ## Why this is not "recall disabled"
   *
   * An earlier version withdrew the tools here, on the theory that a user
   * picking `off` wanted no recall. That was wrong twice over. It made `off` the
   * only rung that *reduced* what the model could do, when every other rung only
   * shapes how hard it is pushed — and it silently contradicted the archive's
   * whole premise, that the text is there and reachable. A model that cannot
   * look is a model that will reconstruct, which is the failure this plugin
   * exists to prevent.
   *
   * `off` therefore means "no budget arithmetic": nothing caps the model, and
   * nothing obliges it. It decides for itself, as it would with no plugin at
   * all. That is the right meaning for a rung named `off` — it turns off the
   * *policy*, not the *capability*.
   */
  off: {
    /** No ceiling. `null` is distinct from 0: 0 would forbid recall. */
    budget: null,
    window: 10,
    rate: 'no budget — use the archive as you see fit',
    tools: true,
    prompt: [
      '### Budget: off',
      '',
      'This conversation imposes no recall budget: no ceiling on how often you look, and no floor',
      'requiring you to. Use the archive when it helps and skip it when it does not — the same',
      'judgement you would apply without any policy.',
      '',
      'The archive is still recording and still reachable. It is not a fallback of last resort here;',
      'it is an ordinary tool.',
    ],
  },

  /** Frugal. One lookup per ten turns. */
  low: {
    budget: 1,
    window: 10,
    rate: '1 recall per 10 turns',
    tools: true,
    prompt: [
      '### Budget: low',
      '',
      'This conversation is set to LOW archive effort: 1 recall per 10 turns. Treat the archive as a',
      'safety net, not a working tool.',
      '',
      'Spend the recall on the question where being wrong would cost the most — a specific value the',
      'user will act on, or something they clearly expect you to have kept. Answer everything else',
      'from what you can see. When the allowance is gone, say what you are unsure about rather than',
      'guessing at it.',
    ],
  },

  /**
   * The middle of the ladder. Two lookups per ten turns.
   *
   * Sits between `low` and `high` so that following the reasoning ladder has no
   * gap: a conversation at `low` effort should not jump straight to `high`
   * recall spend.
   */
  medium: {
    budget: 2,
    window: 10,
    rate: '2 recalls per 10 turns',
    tools: true,
    prompt: [
      '### Budget: medium',
      '',
      'This conversation is set to MEDIUM archive effort: 2 recalls per 10 turns. Enough to check the',
      'occasional specific, not enough to re-read the history.',
      '',
      'Reach for the archive when an answer turns on something you cannot see: a value, a decision, a',
      'path, an error you are about to quote. If you are already reading the relevant text in the',
      'current context, use it directly — that is what the budget protects.',
    ],
  },

  /** The default when following a `high` reasoning effort. Three per ten turns. */
  high: {
    budget: 3,
    window: 10,
    rate: '3 recalls per 10 turns',
    tools: true,
    prompt: [
      '### Budget: high',
      '',
      'This conversation is set to HIGH archive effort: 3 recalls per 10 turns. That is enough to',
      'check anything that matters, so spend it rather than hoarding it.',
      '',
      'Reach for the archive whenever an answer depends on this conversation rather than on general',
      'knowledge — decisions already made, values already given, files already touched, errors',
      'already hit. Specifics are the most expensive thing to get wrong, so check them first.',
      '',
      'Do not spend a recall on something you are reading in the current context; that is what the',
      'budget is there to protect.',
    ],
  },

  /** Effort is not the constraint. One per turn. */
  max: {
    budget: 10,
    window: 10,
    rate: '1 recall per turn (10 per 10 turns)',
    tools: true,
    prompt: [
      '### Budget: max',
      '',
      'This conversation is set to MAX archive effort: 1 recall per turn. Accuracy matters more here',
      'than the cost of looking, so look.',
      '',
      'Consult the archive for anything that came from earlier in this conversation, including',
      'material you believe you remember — you cannot tell a real memory from a reconstruction by how',
      'it feels, and at this level there is no reason to try. Before stating a specific value (a',
      'number, path, version, error string, name), read it rather than recall it.',
    ],
  },
}

/**
 * Map a reasoning-effort id to the recall level it implies.
 *
 * ## Why this mapping is not one-to-one
 *
 * Reasoning effort and recall need are correlated but not identical. A model
 * thinking hard still needs to know what was said; a model thinking briefly
 * still must not invent a path. The mapping therefore never reaches recall-`off`
 * from any reasoning mode — `off` reasoning is a choice about deliberation, not
 * a licence to fabricate specifics.
 *
 * `off` reasoning maps to `low` rather than to recall-`off` for exactly that
 * reason: the two `off`s mean different things. One turns off deliberation; the
 * other would turn off the ability to check a fact, which is a much larger risk
 * than the user asked for.
 *
 * @param {string | undefined} effort - a `ReasoningEffortId`, or undefined when
 *   the conversation has not recorded one.
 * @returns {string} a key of {@link RECALL_LEVELS}.
 */
export function levelForEffort(effort) {
  switch (effort) {
    case 'max':
      return 'max'
    case 'high':
      return 'high'
    case 'low':
      // `low` reasoning still deserves a working check, so it lands mid-ladder
      // rather than at the frugal end.
      return 'medium'
    case 'off':
    case undefined:
    case null:
      // No deliberation, or no recorded effort yet. Keep the safety net but do
      // not encourage lookups the user did not ask for.
      return 'low'
    default:
      // An effort id from a provider this plugin has never seen. `high` is the
      // default the settings page also uses, so an unknown provider degrades to
      // the same place rather than to no policy at all.
      return 'high'
  }
}

/**
 * The floor a reasoning effort imposes, independent of the user's ceiling.
 *
 * ## Why a floor exists at all
 *
 * A ceiling alone is not a policy: "you may spend up to three" is satisfied by
 * spending none. A model that never looks satisfies every upper bound and still
 * drifts, and drift is invisible precisely because nothing errors — the answer
 * is plausible and wrong. So each reasoning effort imposes a minimum: this many
 * recalls must happen per window whether or not the model feels the need.
 *
 * ## Why the floor rises with the effort
 *
 * The floor tracks the same ladder as the ceiling, and it rises with it for two
 * reasons that reinforce each other.
 *
 * The first is what the effort *means*. Nobody reaches for `max` reasoning to
 * ask what time it is; the picker is raised when the task is hard, which is
 * exactly when a misremembered detail does real damage and when the user is
 * least likely to catch one. So the floor is a bet on task difficulty, read off
 * a dial the user already turned — and it holds even if they forget to touch
 * this page, which is the point. Raising reasoning is a promise that the work
 * matters; the floor keeps that promise from depending on a second setting.
 *
 * The second is arithmetic. A turn at `max` effort is longer: more deliberation,
 * more tool calls, more tokens between the start of the window and its end. The
 * archive drifts further behind in a single turn, so the same window covers
 * proportionally more drift. Raising the floor with the effort keeps the check
 * rate roughly constant per unit of conversation, rather than per turn.
 *
 * A floor is therefore not a second opinion about when to recall. It is a
 * guarantee about how rarely the model may *not* recall, which is a different
 * claim and one that does not depend on the model knowing anything about itself.
 *
 * ## Why 'off' has no floor
 *
 * `off` means no policy, so it contributes nothing from either side. A floor
 * there would be exactly the imposition the rung exists to remove.
 */
export const EFFORT_FLOOR = {
  off: 0,
  low: 0,
  medium: 1,
  high: 1,
  max: 2,
}

/**
 * The floor for a reasoning effort, per window.
 *
 * @param {string | undefined} effort
 * @returns {number} recalls that must happen in a window, or 0 for none.
 */
export function floorForEffort(effort) {
  if (effort === undefined || effort === null) return 0
  return EFFORT_FLOOR[effort] ?? 0
}

/**
 * Combine the user's ceiling with the effort's floor.
 *
 * ## Why the floor can never exceed the ceiling
 *
 * The two come from different places and can disagree: a user may pin a low
 * ceiling while the conversation runs at `max` reasoning. Honouring the floor
 * there would look up things the user capped, so the ceiling wins and the floor
 * is clamped to it. The user's ceiling is an instruction; the floor is a default
 * that yields to it.
 *
 * ## Why a null ceiling means no bounds at all
 *
 * `off` carries `budget: null` rather than `0`. The distinction is load-bearing:
 * `0` means "you may not look", which is a ceiling of zero, while `null` means
 * "there is no ceiling", which is the absence of a policy. Collapsing them would
 * turn `off` back into a prohibition and silently re-add the floor clamp that
 * `off` exists to remove.
 *
 * @param {{budget: number | null, window: number}} level - the resolved ceiling.
 * @param {string | undefined} effort - the conversation's reasoning effort.
 * @returns {{ceiling: number | null, floor: number, window: number}}
 */
export function budgetBounds(level, effort) {
  if (level.budget === null) return { ceiling: null, floor: 0, window: level.window }
  const floor = Math.min(floorForEffort(effort), level.budget)
  return { ceiling: level.budget, floor, window: level.window }
}

/**
 * The lead used when `auto` cannot be resolved because no session is in scope.
 *
 * ## Why this exists
 *
 * The tool description and the prompt section are assembled without a session
 * id, so `auto` — the default — has no reasoning effort to read. Naming a rung
 * there would state a budget the tool may not enforce; saying nothing would let
 * the generic description read as a nudge. So the unresolved case gets its own
 * sentence: it describes the *rule* and leaves the numbers to the tool, which
 * does know its session.
 */
export const AUTO_LEAD =
  'How hard you should lean on this depends on the conversation\'s reasoning effort, which this '
  + 'description cannot see; the tool itself reports the remaining allowance on every call, so '
  + 'trust that number over any figure you recall. '

/**
 * The prompt block used when `auto` is unresolved.
 *
 * Same reasoning as {@link AUTO_LEAD}: state the rule, not a number. The model is
 * told that a budget exists and is counted, and that the tool is the authority
 * on it — which is true regardless of which rung `auto` eventually resolves to.
 */
export const AUTO_PROMPT = [
  '### Budget: follows your reasoning effort',
  '',
  'This conversation is set to AUTO archive effort: the ceiling and the floor both track the',
  'reasoning level chosen for this conversation, so a harder task gets a larger allowance without',
  'you having to set one.',
  '',
  'The exact numbers are reported by `recall_context` on every call — "N of M left", plus any',
  'floor still owed this window. Treat that report as authoritative: it is computed from the real',
  'conversation, while this paragraph cannot see which conversation it is describing.',
]

/**
 * The opening of `recall_context`'s description, per level.
 *
 * ## Why the tool description moves with the level
 *
 * A tool's description is read at the moment the model decides whether to call
 * it — closer to the decision than the system prompt is. If the prompt says
 * "spend carefully" and the description says "always call this", the description
 * wins, because it sits next to the call. Leaving it fixed would quietly
 * override the user's setting.
 *
 * Only the leading instruction varies. The rest — specifics are dangerous, weak
 * scores mean bad wording, it is cheap, `detail:"full"` — is true at every level
 * and stays shared.
 */
export const RECALL_TOOL_LEAD = {
  // `off` keeps the tools, so it needs a lead that says so: no budget, no
  // encouragement, no discouragement. An empty string here would leave the
  // description opening with the generic text, which reads as a nudge.
  off:
    'This conversation sets no recall budget, so there is no allowance to watch and nothing you are '
    + 'required to check. Use it when it helps. ',
  low:
    'Call this sparingly — this conversation is set to a low archive budget, so each call should be '
    + 'one you would defend. Use it for the specific value or decision you cannot afford to get '
    + 'wrong, not for general background. ',
  medium:
    'Call this when an answer turns on something you cannot see — a value, a decision, a path, an '
    + 'error you are about to quote. The conversation carries a modest budget, so prefer text that '
    + 'is already in context when it is there. ',
  high:
    'Call this when an answer depends on this conversation rather than on general knowledge — '
    + 'decisions already made, values already given, files already touched, errors already hit. '
    + 'The conversation carries a budget, so skip it when you are already reading the relevant '
    + 'text in context. ',
  max:
    'Default to calling this for anything that came from earlier in this conversation, including '
    + 'material you believe you remember: compaction corrupts memory in a way you cannot feel, so a '
    + 'remembered detail and a reconstructed one are indistinguishable from the inside. '
    + 'This conversation is set to maximum archive effort, so a wasted lookup is cheaper than a '
    + 'wrong answer. ',
}

/**
 * Render the budget line the model sees each assembly.
 *
 * The allowance is stated as remaining/total rather than as a bare rate so the
 * model can plan: "2 of 3 left in this window" tells it whether the next lookup
 * is the last one. A rate alone would require it to remember how many it has
 * already spent, which is exactly the kind of bookkeeping it does badly.
 *
 * A floor, when there is one, is stated as an obligation rather than as a
 * suggestion — "at least 1 before this window ends" — because a floor phrased
 * softly is just another preference, and the whole point of a floor is that it
 * survives the model's own judgement about whether it needs it.
 *
 * @param {{budget: number | null, window: number, rate: string}} level
 * @param {{used: number, remaining: number, windowTurns: number}} usage
 * @param {{ceiling: number | null, floor: number, window: number}} [bounds]
 * @returns {string[]}
 */
export function budgetLines(level, usage, bounds) {
  // A null ceiling means no policy, so there is nothing to count down and
  // nothing to owe. Saying "no budget" is the whole message; inventing a
  // reminder here would recreate the policy `off` exists to remove.
  if (bounds !== undefined && bounds.ceiling === null) {
    return [`Allowance: ${level.rate}.`]
  }
  if (usage === undefined) {
    const base = [`Allowance: ${level.rate}.`]
    if (bounds !== undefined && bounds.floor > 0) {
      base.push(
        `You must spend at least ${bounds.floor} of them in every ${bounds.window}-turn window,`,
        'even if nothing seems to need checking. The floor exists so that a quiet window cannot',
        'become a drift you did not notice.',
      )
    }
    return base
  }
  const left = Math.max(0, usage.remaining)
  const floor = bounds?.floor ?? 0
  // How many of the floor's recalls are still owed this window. A floor of 1
  // with 1 already spent owes nothing; the model is told what it still owes,
  // never what it has "passed", because the latter invites banking credit.
  const owed = Math.max(0, floor - usage.used)
  if (left === 0) {
    // The number is stated even though it is zero. "Used up" alone reads as a
    // suggestion; "0 of 3 left" is a fact the model can plan against, and this
    // is the one moment it most needs to know the next lookup has no budget.
    //
    // No "floor was missed" note is possible here. Reaching this branch means
    // `used >= ceiling`, and `budgetBounds` clamps `floor <= ceiling`, so the
    // floor is necessarily met whenever the ceiling is exhausted. Writing that
    // note anyway would be dead code that reads as a live guarantee.
    return [
      `Allowance: 0 of ${level.budget} recall(s) left in this ${level.window}-turn window`,
      `(${usage.windowTurns} turn(s) in) — ${level.rate} is spent for now.`,
      'Answer from what you can see, and say what you are unsure of rather than guessing.',
      'The allowance refreshes as the window advances.',
    ]
  }
  const lines = [
    `Allowance: ${left} of ${level.budget} recall(s) left in this ${level.window}-turn window`
    + ` (${usage.windowTurns} turn(s) in).`,
  ]
  if (owed > 0) {
    lines.push(
      `Floor: you still owe ${owed} recall(s) this window. Spend them even if nothing seems to`,
      'need checking — the floor is what stops a quiet window from becoming a silent drift.',
    )
  }
  return lines
}
