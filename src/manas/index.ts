// manas (the seventh consciousness, phase 2b slice S1; spec/README.md section
// 11.6): recall's manas and audited modes reorder the activated main results
// by agreement with the v1 self beliefs of the projection. The agreement
// function is manas@1 from src/rules-v1.ts (the reference implementation the
// vectors in spec/vectors/v1.json check): deterministic keyword overlap of the
// belief's two labels with the result's content, no model call, so a replay of
// the same log and request reorders the same way. See ./README.md.
import type { Alaya, SelfBelief } from "../alaya/index.js";
import { MANAS_FN, manasOrder, MAX_MANAS_BELIEFS, MAX_MANAS_REFS } from "../rules-v1.js";
import type { ManasBelief, ManasRanked, ManasRef } from "../rules-v1.js";

export { MANAS_FN, MAX_MANAS_BELIEFS, MAX_MANAS_REFS };
export type { ManasBelief, ManasRanked, ManasRef };

/** The manas belief set input: every v1 self belief of the projection (manasOrder sorts and keeps the first 64). */
export function manasBeliefs(beliefs: readonly SelfBelief[]): ManasBelief[] {
  return beliefs.map((b) => ({ seed_id: b.seed_id, version: b.version, aspect: b.aspect, value: b.value, evidence: [...b.evidence] }));
}

/**
 * The activated results reordered by manas@1 against the projection's v1 self beliefs. `results` are in the
 * retrieval ranking, before truncation to the limit. A result is adjusted exactly when it scored, and then
 * cites every belief that scored (at most 8, in belief order), each with its source citations.
 */
export function manasRank(alaya: Alaya, results: readonly { seed_id: string; content: string }[]): ManasRanked[] {
  return manasOrder(results, manasBeliefs(alaya.selfBeliefs()));
}

/** The seed id of a manas ref `<seed_id>@<version>`. */
export function refSeedId(ref: string): string {
  return ref.slice(0, ref.lastIndexOf("@"));
}
