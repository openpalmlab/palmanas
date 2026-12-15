// Shapes of the seed store (spec/seed.schema.json) and of the records the
// projection replays. The schema is the authority for the exported seed; the
// replay record is the minimum the projection needs from one log line.
import type { Json } from "../jcs.js";
import type { Trust } from "../rules.js";

/** `other` (spec v1 section 11.4): a profile of a host-registered subject, shown only in recall's others column. */
export type SeedKind = "naming" | "self" | "habit" | "other";

export interface Edge {
  type: "cause";
  /** Citation of one log line (spec section 2). */
  ref: string;
}

/** One seed as exported (spec/seed.schema.json). Every field is derived by replay. */
export interface Seed {
  id: string;
  kind: SeedKind;
  origin: "acquired";
  content: string;
  conditions: Json[];
  nature: { valence: "neutral"; trust: Trust; status: "fact" | "hypothesis" };
  realm: "observed" | "imagined" | "interpreted";
  edges: Edge[];
  version: number;
  /** Reinforcements beyond the 512 listed in edges; absent when zero. */
  reinforced?: number;
  state: "active" | "invalidated";
  /** `ts` of the record that produced the current version. */
  ingested_at: string;
}

/**
 * One log line as replay sees it. A tombstone has `tombstone: true` and an
 * empty payload. `ref` is the citation of the line, used for seed edges.
 */
export interface ReplayRecord {
  seq: number;
  type: string;
  ts: string;
  tombstone: boolean;
  payload: { [k: string]: Json };
  salt?: string;
  ref: string;
}

/**
 * Something replay met and skipped because the log asked for an effect the
 * rules do not allow (a switch applying a change that is not applicable, a
 * rollback of a seed changed since, a retract with a bad target, ...). Not part
 * of the export; for diagnostics and tests.
 */
export interface Anomaly {
  seq: number;
  rule: string;
  detail: string;
  /**
   * For a switch or rollback entry the rules do not let take effect: "bad" when
   * no purge can explain it (the host listed it wrongly), "after_purge" when a
   * purge in the log so far may have changed what the host saw. Absent when the
   * entry is reported elsewhere (a verdict the stored one disagrees with) or the
   * anomaly is not about a switch.
   */
  switch?: "bad" | "after_purge";
}

/** A logged trust ceiling above what the resolvable inputs allow (spec section 2, ceiling_too_high). */
export interface CeilingExcess {
  seq: number;
  logged: Trust;
  bound: Trust;
}
