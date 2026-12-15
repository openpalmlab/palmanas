// Habit distillation on the dream side (spec/README.md sections 10 and 11.8):
// a habit/0 proposal built from situations that recur and have recorded
// outcomes. Each episode is one occurrence: the observation of the situation
// (listed in `sources`, by its citation) and, optionally, the observation that
// recorded what came of it. Outcomes are counted from the episodes, so the
// outcome total is the number of sources (habit.count holds by construction).
// This only builds a proposal: the runner and the projection judge it like any
// other (route A / B promotion, the template checks, habit.repeat), and a
// backend that writes its own habit content is judged the same way. A model
// gives the same parts as `habit` fields of its output (proposal.ts), which the
// host assembles with habitParts.
import type { ConditionJson } from "../conditions/index.js";
import type { Json } from "../jcs.js";
import { canonicalize } from "../jcs.js";
import { HABIT_TEMPLATE, parseHabit } from "../habit/index.js";
import type { HabitAction, HabitOutcomes } from "../habit/index.js";
import type { Proposal } from "./proposal.js";

export interface HabitEpisode {
  /** The observation of the situation, by seq and citation (`DreamInputRecord.ref`). */
  source: { seq: number; ref: string };
  /** What came of it, as the consequence record states. */
  outcome: keyof HabitOutcomes;
  /** The observation that recorded the outcome; it goes into `evidence` too. */
  consequence?: number;
}

/**
 * The content, conditions and evidence of a habit proposal, before any template check: content is the JCS text of
 * a habit/0 value whose `sources` list every episode's source citation once, in episode order, with the outcomes
 * counted from the episodes; `conditions` is `[trigger]`; `evidence` holds every source and consequence (distinct,
 * in order). The action is taken as given (spec section 11.15): the vocabulary, its parameters and the bounds are
 * the template's to judge. Throws RangeError for repeated sources, and CanonicalizationError for a value JCS cannot
 * represent (a lone surrogate).
 */
export function habitParts(p: { trigger: ConditionJson; action: HabitAction | Json; episodes: readonly HabitEpisode[] }): { content: string; conditions: Json[]; evidence: number[] } {
  const refs = p.episodes.map((e) => e.source.ref);
  if (new Set(refs).size !== refs.length || new Set(p.episodes.map((e) => e.source.seq)).size !== refs.length) {
    throw new RangeError("each episode needs its own source observation");
  }
  const outcomes: HabitOutcomes = { success: 0, failure: 0, unknown: 0 };
  for (const e of p.episodes) outcomes[e.outcome] += 1;
  const value = { template: HABIT_TEMPLATE, trigger: p.trigger, action: p.action, outcomes, sources: refs } as unknown as Json;
  const evidence = [...new Set(p.episodes.flatMap((e) => (e.consequence === undefined ? [e.source.seq] : [e.source.seq, e.consequence])))];
  return { content: canonicalize(value), conditions: [p.trigger as unknown as Json], evidence };
}

/**
 * A `create` proposal of kind habit, built by habitParts. Throws HabitError when the value would not pass the
 * template (bounds, vocabulary, outcome counts) and RangeError for repeated sources.
 */
export function habitProposal(p: { trigger: ConditionJson; action: HabitAction; episodes: readonly HabitEpisode[]; quotes?: readonly number[] }): Proposal {
  const parts = habitParts(p);
  parseHabit(parts.content);
  return {
    op: "create",
    kind: "habit",
    ...parts,
    ...(p.quotes === undefined ? {} : { quotes: [...p.quotes] }),
  };
}
