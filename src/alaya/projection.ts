// The seed store (ālaya, P1b): a deterministic projection of the log
// (spec/README.md sections 4-7). Replay reads records in seq order and applies
// the reference rules of src/rules.ts; it never reads the wall clock, draws
// randomness or calls a model. Only verifier and detector labels, logged trust
// ceilings, `computed` results and `config` records are taken from the log;
// every other derived value (trust, realm, status, verdicts, the effect of a
// switch) is recomputed. Anything the log asks for that the rules do not
// allow is skipped (fail closed) and noted as an anomaly.
//
// v0 keeps the projection in memory only. Spec section 2 compares replays by
// the hash of the canonical export, not by any cache file, and a full replay
// is cheap at phase-1 sizes, so no SQLite cache is kept (no new dependency).
import type { Json } from "../jcs.js";
import { canonicalize, sha256Hex } from "../jcs.js";
import { evaluateConditions, isPreparedContext, parseConditions, prepareContext } from "../conditions/index.js";
import type { Condition, Meter, PreparedContext, RecallContext } from "../conditions/index.js";
import { checkHabitSeed, parseHabit } from "../habit/index.js";
import { checkBeliefSeed, checkOtherLineage, parseSubjects } from "../belief/index.js";
import type { Belief } from "../belief/index.js";
import type { BeliefCategory, Subject } from "../belief/index.js";
import { auditedContradicting, changeNature, effectiveRuleset, habitRepeats, habitStanding, v1SelfBeliefs } from "../rules-v1.js";
import type { AuditObs } from "../rules-v1.js";
import {
  checkBatchIds,
  checkConfirmation,
  checkRetractTarget,
  derivePerfume,
  dreamCeiling,
  effectiveConfig,
  effectiveTrust,
  evaluateChange,
  minTrust,
  perfumeCeiling,
  perfumeTakesEffect,
  purgeCascade,
  purgePreview,
  PURGEABLE,
  reinforces,
} from "../rules.js";
import type {
  Activity,
  Batch,
  Change,
  ChangeResult,
  CheckRecord,
  Config,
  ConfigRecord,
  LogEntry as RuleEntry,
  Nature,
  Observation,
  ObsSet,
  PromotionContext,
  RangeRecord,
  SeedState,
  Trust,
} from "../rules.js";
import { eventTime, occurredAtOk } from "../log/event-time.js";
import type { Anomaly, CeilingExcess, Edge, ReplayRecord, Seed, SeedKind } from "./types.js";

type Obj = { [k: string]: Json };

const TRUSTS = new Set<string>(["user", "tool", "file", "web", "model"]);
/** The log holds something replay must not interpret (fail closed). */
export class ProjectionError extends Error {
  constructor(
    readonly seq: number,
    message: string,
  ) {
    super(`seq ${seq}: ${message}`);
    this.name = "ProjectionError";
  }
}

/**
 * What `onListenerError` receives when an `onStale` listener throws. It names only the kind of failure
 * (`errorType`: a built-in error name, else "object", or the typeof of a primitive; "unknown" if unreadable); it carries neither the listener's message
 * nor the thrown value, which may quote what the purge removed.
 */
export class StaleListenerError extends Error {
  constructor(readonly errorType: string) {
    super("a stale listener threw");
    this.name = "StaleListenerError";
  }
}

const BUILTIN_ERROR_NAMES: ReadonlySet<string> = new Set(["Error", "EvalError", "RangeError", "ReferenceError", "SyntaxError", "TypeError", "URIError", "AggregateError"]);

/**
 * The only text `StaleListenerError.errorType` can carry: a built-in error name, a typeof of a primitive or
 * function, "object" for any other object (a host-named class included), or "unknown" when the type cannot be read.
 */
function listenerErrorType(thrown: unknown): string {
  try {
    if (typeof thrown !== "object" || thrown === null) return typeof thrown;
    const name = (Object.getPrototypeOf(thrown) as { constructor?: { name?: unknown } } | null)?.constructor?.name;
    return typeof name === "string" && BUILTIN_ERROR_NAMES.has(name) ? name : "object";
  } catch {
    return "unknown";
  }
}

/** spec section 4: `edges` keeps at most this many entries; later reinforcements only count. */
export const MAX_EDGES = 512;

const obj = (v: Json | undefined): Obj => (v !== null && typeof v === "object" && !Array.isArray(v) ? v : {});
const objs = (v: Json | undefined): Obj[] => (Array.isArray(v) ? v.filter((x): x is Obj => x !== null && typeof x === "object" && !Array.isArray(x)) : []);
const nums = (v: Json | undefined): number[] => (Array.isArray(v) ? v.filter((x): x is number => typeof x === "number") : []);
const strs = (v: Json | undefined): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const num = (v: Json | undefined): number => (typeof v === "number" ? v : -1);
/** A trust value from the log; anything else counts as model (fail closed). */
const trustOf = (v: Json | undefined): Trust => (typeof v === "string" && TRUSTS.has(v) ? (v as Trust) : "model");

/** A dream change in the shape the reference rules take; absent fields stay absent (they are part of the bound proposal). */
function toChange(c: Obj): Change {
  const out: { [k: string]: Json } = {
    change_id: String(c.change_id),
    op: String(c.op),
    seed_id: String(c.seed_id),
    base_version: typeof c.base_version === "number" ? c.base_version : null,
    evidence: nums(c.evidence),
  };
  for (const k of ["target_content", "kind", "content", "conditions", "quotes", "relevance", "contradicts", "contradiction"] as const) {
    const v = c[k];
    if (v !== undefined) out[k] = v;
  }
  return out as unknown as Change;
}

/** The batch of a dream record at seq, as the reference rules take it. */
function batchOf(p: Obj, seq: number): Batch {
  return { batch_id: String(p.batch_id), model: String(p.model), ceiling: trustOf(p.ceiling), seq };
}

interface SeedRec {
  id: string;
  kind: SeedKind;
  content: string;
  conditions: Json[];
  parsed: readonly Condition[];
  nature: Nature;
  edges: Edge[];
  reinforced: number;
  version: number;
  active: boolean;
  ingested_at: string;
  /** Source observations of the current version. */
  sources: number[];
  /**
   * The record that last set `conditions`: the perfume that created the seed, or the switch or rollback that
   * last applied a change to it (seq, and the position within it: the change's place in the dream's `changes`,
   * or the seed's place in the rollback's `applied`, from 1; 0 for a perfume). A reinforcement or an invalidate
   * leaves it as it is.
   */
  cond: ConditionOrder;
  /**
   * Effective ruleset (spec section 11.1) of the dream record whose change made the current body take effect;
   * 0 for a perfume. A rollback restores it with the body it restores. Only self seeds with ruleset >= 1 are
   * v1 self beliefs (section 11.3).
   */
  ruleset: number;
  /**
   * spec v1 (section 11.8): set only for a habit whose current version a dream record under ruleset >= 1 made
   * effective. Such a habit is recomputed from its remaining sources after a retraction instead of the v0 rule.
   */
  habit?: HabitBasis;
  /**
   * Validity segments (spec section 12.2, `validity@1`), oldest first: a read view derived by replay, never logged
   * and never exported. Only the last may be open (no `to`); an open segment belongs to the current version.
   */
  segments: SegmentRec[];
  /** Segments an invalidate with out-of-order evidence erased (spec section 12.3), oldest first. */
  erased: ErasedRec[];
  /**
   * A rollback of the switch that created this seed withdrew it (spec section 12.2 item 5). A rollback of that
   * rollback restores the earlier body, and with it `false`.
   */
  rolledOut: boolean;
}

/**
 * One validity segment (spec section 12.2): the seed held version `version` for `from <= t < to` (no `to`: still
 * open). `from_ref` / `to_ref` are the seqs of the observations whose event time set each end. A closed segment
 * keeps the content of its version (`view`), which recall `as_of` returns; an open one is the seed's current body.
 */
export interface SegmentRec {
  version: number;
  from: string;
  from_ref: number;
  to?: string;
  to_ref?: number;
  order_conflict?: true;
  view?: { seed: Seed; cond: ConditionOrder };
}

/** A segment an invalidate erased because its boundary lies before the segment's start (spec section 12.3). */
export interface ErasedRec {
  version: number;
  from: string;
  from_ref: number;
  /** The observation whose event time set the boundary. */
  by_ref: number;
}

/** One validity segment as `Alaya.timeline` gives it (spec section 12.2); refs are observation seqs. */
export interface Segment {
  version: number;
  from: string;
  from_ref: number;
  to?: string;
  to_ref?: number;
  /** `occurred` when every observation that set an end carried a valid occurred_at, else `ingested`. */
  basis: "occurred" | "ingested";
  order_conflict?: true;
}

/** A seed's validity (spec sections 12.2, 12.3): the host's timeline view. */
export interface Timeline {
  /** Withdrawn by the current retract judgment, or by a rollback of its create: `as_of` returns it at no instant. */
  withdrawn: boolean;
  segments: Segment[];
  erased: ErasedRec[];
}

/** What recall `as_of` reads of one seed (spec section 12.4): the version of the segment holding at the instant. */
export interface ValidSeed {
  /** The segment version's seed: content, conditions, nature, realm, edges, version and ingested_at of that version. */
  seed: Seed;
  /** Where that version's conditions were set (recall's evaluation order). */
  cond: ConditionOrder;
  /** The segment, ends as citations (spec section 2). */
  validity: { from: string; from_ref: string; to?: string; to_ref?: string; basis: "occurred" | "ingested"; order_conflict?: true };
}

/**
 * What a ruleset-1 habit was promoted on (section 11.8, `habitStanding`): its outcome total, the observations its
 * `sources` cite, and its route (route A: the quotes; route B: the confirming user reply). Never changes after
 * the switch that applied it; liveness is read from the log each time.
 */
export interface HabitBasis {
  outcomes: number;
  sources: number[];
  route: { kind: "A"; quotes: number[] } | { kind: "B"; reply: number };
}

/** Where a seed's current conditions were set: record seq, then position within that record. */
export interface ConditionOrder {
  seq: number;
  index: number;
}

type SeedBody = Omit<SeedRec, "id" | "version" | "ingested_at" | "cond">;

const bodyOf = (s: SeedRec): SeedBody => ({
  kind: s.kind,
  content: s.content,
  conditions: s.conditions,
  parsed: s.parsed,
  nature: { ...s.nature },
  edges: [...s.edges],
  reinforced: s.reinforced,
  active: s.active,
  sources: [...s.sources],
  ruleset: s.ruleset,
  ...(s.habit === undefined ? {} : { habit: s.habit }),
  segments: s.segments.map((g) => ({ ...g })),
  erased: s.erased.map((e) => ({ ...e })),
  rolledOut: s.rolledOut,
});

/** `ruleset` is absent in checkpoints written before spec v1: restored as 0 (fail closed, no v1 self belief). */
type SeedBodyJson = Omit<SeedBody, "parsed" | "ruleset"> & { ruleset?: number };
type SeedJson = Omit<SeedRec, "parsed" | "ruleset"> & { ruleset?: number };

/**
 * The derived state of a projection as plain JSON (`Alaya.checkpointState`, `Alaya.restore`). Arrays keep the
 * insertion order of the maps and sets they come from. Parsed conditions are not stored; restore parses them again.
 */
export interface AlayaState {
  retracted: number[];
  seeds: SeedJson[];
  producers: [string, number[]][];
  dreams: { seq: number; results: ChangeResult[]; unverifiable: (Unverifiable | null)[]; consumed: string[] }[];
  undo: [number, [string, { before: SeedBodyJson | null; after: number }][]][];
  rolledBack: string[];
  anomalies: Anomaly[];
  ceilingExcess: CeilingExcess[];
}

interface DreamInfo {
  seq: number;
  batch: Batch;
  raw: Obj[];
  changes: Change[];
  results: ChangeResult[];
  /** Why a verdict cannot be recomputed on this log as it was written (verify skips it), per change. */
  unverifiable: (Unverifiable | undefined)[];
  /** change_ids a switch has listed (applied or voided): each takes effect at most once. */
  consumed: Set<string>;
}

/** What a switch or rollback did to one seed: the state before, and the version it left. */
interface Undo {
  before: SeedBody | undefined;
  after: number;
}

export interface AlayaOptions {
  /** Also check every logged trust ceiling against the inputs still resolvable (verify; spec section 2, ceiling_too_high). */
  audit?: boolean;
  /**
   * Called with a `StaleListenerError` for every `onStale` listener that throws. For the host's logs and
   * metrics; it is not awaited, and what it throws or a promise it returns rejects with is ignored. The
   * purge and the other listeners are not affected.
   */
  onListenerError?: (error: StaleListenerError) => unknown;
}

/** Recomputed verdict of one dream change next to the stored one. */
export interface VerdictCheck {
  seq: number;
  change_id: string;
  stored: string;
  recomputed: ChangeResult;
  /** The recomputation is not comparable (spec section 5: purges never make mismatches). */
  unverifiable: boolean;
  /** Why, when unverifiable. */
  unverifiableReason?: Unverifiable;
}

/**
 * Why a verdict cannot be recomputed as written: `input_purged`, one of the
 * change's own inputs (evidence, quotes, contradicts, checks) is a tombstone;
 * `lineage_uncertain`, an earlier perfume or dream was purged, so the target
 * seed's state at the dream record (content, version) cannot be rebuilt.
 */
export type Unverifiable = "input_purged" | "lineage_uncertain";

export interface SwitchPlan {
  applied: string[];
  voided: string[];
}

/** One v1 self belief as the projection exposes it (`Alaya.selfBeliefs`). */
export interface SelfBelief {
  seed_id: string;
  version: number;
  category: BeliefCategory;
  aspect: string;
  value: string;
  /** The source citation of the whole typed user message the belief states, when it has one. */
  statement?: string;
  /** Citations of the belief's sources, each an evidence observation (`resolveCitation` verifies them). */
  evidence: string[];
  realm: Nature["realm"];
  trust: Trust;
  /** `fact` only when the statement anchors it (spec section 11.5); otherwise `hypothesis`. */
  status: Nature["status"];
  /** Transaction time: ts of the record that made this version take effect. */
  ingested_at: string;
  /** Valid-time evidence: earliest and latest ts of the source observations. */
  observed: { from: string; to: string };
}

/** A live observation as `Alaya.liveObservations` lists it (recall's observed column). */
export interface LiveObservation {
  seq: number;
  /** ts of the observation record. */
  ts: string;
  /** Effective event time `et` (spec section 12.1, `eventTime`): occurred_at when present and not later than ts, else ts. */
  et: string;
  /** The record's occurred_at, present only when it has one not later than ts (spec section 12.1). */
  occurred_at?: string;
  /** Citation of the record (`resolveCitation` verifies it). */
  ref: string;
  channel: Observation["channel"];
  /** Trust derived from the channel (`effectiveTrust`): user only for typed input. */
  trust: Trust;
  session: string;
  content: string;
}

/** Counter-evidence of one self belief in audited recall (spec section 11.6). */
export interface Contradicting {
  contradicting: { ref: string; trust: string }[];
  contradicting_note?: "none_found";
}

export class Alaya {
  private readonly records: ReplayRecord[] = [];
  private readonly tombstoned = new Set<number>();
  private readonly observations: Record<string, Observation> = {};
  // Sets: every cite, evidence and retraction check looks these up, so arrays made long logs quadratic.
  private readonly retracted = new Set<number>();
  private readonly purgedObs = new Set<number>();
  private readonly obsSet: ObsSet = { observations: this.observations, retracted: this.retracted, purged: this.purgedObs };
  private readonly configs: ConfigRecord[] = [];
  private readonly checks: Record<string, CheckRecord> = {};
  private readonly seedMap = new Map<string, SeedRec>();
  /**
   * Index over seed content, so a perfume finds the seeds it may reinforce without scanning every seed: content ->
   * ids of the seeds whose current content it is, and each id's position in seedMap's insertion order (a perfume
   * reinforces the first match in that order). Every write that adds a seed or changes its content goes through
   * putSeed or recontent.
   */
  private readonly byContent = new Map<string, Set<string>>();
  private readonly seedOrder = new Map<string, number>();
  /**
   * How many active seeds hold each trust, so a dream ceiling over every active seed (no `base_seeds`) reads five
   * counters instead of every seed. Every change to a seed's `active` or `nature` goes through putSeed, deactivate
   * or a count(s, -1) / count(s, +1) pair around it.
   */
  private readonly activeTrust = new Map<Trust, number>();
  /**
   * Record seq -> ids of the seeds that rested on it at some point (a source, or a ruleset-1 habit's source, quote or
   * confirming reply), so a retract looks only at those seeds instead of every seed. Ids are only added, never
   * removed: a retract re-checks each listed seed as it is now, so an id whose seed has moved on costs a lookup and
   * nothing else. Every write that sets a seed's sources or habit basis goes through putSeed or fileRests.
   */
  private readonly restingOn = new Map<number, Set<string>>();
  private readonly producerMap = new Map<string, Set<number>>();
  private readonly dreams = new Map<number, DreamInfo>();
  /** seq of every dream record, tombstones included: the n-th is batch b<n>. */
  private readonly dreamSeqs: number[] = [];
  private readonly undo = new Map<number, Map<string, Undo>>();
  private readonly rolledBack = new Set<string>();
  /** A tombstoned perfume or dream was met: later seed versions may differ from what writers saw. */
  private uncertain = false;
  private stale = false;
  private readonly staleListeners = new Set<() => void>();
  private readonly audit: boolean;
  private readonly onListenerError: AlayaOptions["onListenerError"];
  readonly anomalies: Anomaly[] = [];
  readonly ceilingExcess: CeilingExcess[] = [];

  constructor(opts: AlayaOptions = {}) {
    this.audit = opts.audit ?? false;
    if (opts.onListenerError !== undefined && typeof opts.onListenerError !== "function") throw new TypeError("onListenerError must be a function");
    this.onListenerError = opts.onListenerError;
  }

  /** Seq the next applied record must have. */
  get nextSeq(): number {
    return this.records.length;
  }

  /** Citation of the last applied record (it names the namespace): lets a caller check which log this projects. */
  get lastRef(): string | undefined {
    return this.records.at(-1)?.ref;
  }

  /**
   * Apply the next record. Records must come in seq order from 0. A purge
   * record naming a record this instance applied while it was live makes the
   * instance stale: tombstones change history, so the seeds must be rebuilt
   * by a fresh replay of the log after the purge (queries refuse until then).
   */
  apply(r: ReplayRecord): void {
    if (r.seq !== this.records.length) throw new RangeError(`replay expects seq ${this.records.length}, got ${r.seq}`);
    if (this.index(r)) return;
    const p = r.payload;
    switch (r.type) {
      case "perfume":
        this.perfume(r);
        return;
      case "retract":
        this.retract(r);
        return;
      case "dream":
        this.dream(r);
        return;
      case "switch":
        if (p.op === "rollback") this.rollback(r);
        else this.switch(r);
        return;
      case "purge":
        if ([...nums(p.targets), ...nums(p.cascade)].some((s) => s < r.seq && !this.tombstoned.has(s))) this.markStale();
        return;
      default:
        return; // trace: activation statistics are derived from traces, they change no seed
    }
  }

  /**
   * What every record does before its effect, read off the record alone: keep it, and index tombstones,
   * observations, configs and checks (true: the record has no further effect). Shared by apply and restore.
   */
  private index(r: ReplayRecord): boolean {
    this.records.push(r);
    if (r.tombstone) {
      // Only purgeable types may become tombstones (spec section 6). A tombstone
      // on a config, retract, switch or purge record would silently undo a
      // revocation, retraction or rollback, so replay refuses it.
      if (!PURGEABLE.has(r.type)) throw new ProjectionError(r.seq, `a ${r.type} record cannot be a tombstone`);
      this.tombstoned.add(r.seq);
      if (r.type === "observation") this.purgedObs.add(r.seq);
      if (r.type === "dream") this.dreamSeqs.push(r.seq);
      if (r.type === "perfume" || r.type === "dream") this.uncertain = true;
      return true;
    }
    const p = r.payload;
    switch (r.type) {
      case "observation":
        this.observations[String(r.seq)] = p as unknown as Observation;
        return true;
      case "config":
        this.configs.push({ seq: r.seq, payload: p as unknown as Config });
        return true;
      case "check":
        this.checks[String(r.seq)] = r.salt === undefined ? { payload: p } : { salt: r.salt, payload: p };
        return true;
      default:
        return false;
    }
  }

  // -------------------------------------------------------------------------
  // checkpoints (src/alaya/checkpoint.ts): the derived state, as plain JSON

  /**
   * What replay derived from the records so far beyond what `index` reads off them, as plain JSON, in every
   * insertion order that matters (reinforcement ties, verdict and rollback plan order). Refuses a stale
   * projection, like every query: its state still holds what a purge removed.
   */
  checkpointState(): AlayaState {
    this.fresh();
    const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
    const seedJson = (s: SeedRec): SeedJson => ({
      id: s.id,
      kind: s.kind,
      content: s.content,
      conditions: s.conditions,
      nature: { ...s.nature },
      edges: s.edges.map((e) => ({ ...e })),
      reinforced: s.reinforced,
      version: s.version,
      active: s.active,
      ingested_at: s.ingested_at,
      sources: [...s.sources],
      cond: { ...s.cond },
      ruleset: s.ruleset,
      ...(s.habit === undefined ? {} : { habit: copy(s.habit) }),
      segments: copy(s.segments),
      erased: copy(s.erased),
      rolledOut: s.rolledOut,
    });
    const bodyJson = (b: SeedBody): SeedBodyJson => ({
      kind: b.kind,
      content: b.content,
      conditions: b.conditions,
      nature: { ...b.nature },
      edges: b.edges.map((e) => ({ ...e })),
      reinforced: b.reinforced,
      active: b.active,
      sources: [...b.sources],
      ruleset: b.ruleset,
      ...(b.habit === undefined ? {} : { habit: copy(b.habit) }),
      segments: copy(b.segments),
      erased: copy(b.erased),
      rolledOut: b.rolledOut,
    });
    return {
      retracted: [...this.retracted],
      seeds: [...this.seedMap.values()].map(seedJson),
      producers: [...this.producerMap].map(([id, s]) => [id, [...s]]),
      dreams: [...this.dreams.values()].map((d) => ({ seq: d.seq, results: copy(d.results), unverifiable: d.unverifiable.map((u) => u ?? null), consumed: [...d.consumed] })),
      undo: [...this.undo].map(([seq, m]) => [seq, [...m].map(([id, u]) => [id, { before: u.before === undefined ? null : bodyJson(u.before), after: u.after }])]),
      rolledBack: [...this.rolledBack],
      anomalies: copy(this.anomalies),
      ceilingExcess: copy(this.ceilingExcess),
    };
  }

  /**
   * The projection of `records` (seq 0 to n-1) rebuilt from `state`, which `checkpointState()` gave for exactly
   * those records under the same options. Applying the records after them then gives what a replay from scratch
   * gives. Throws when the state does not fit the records (a caller falls back to a full replay).
   */
  static restore(records: readonly ReplayRecord[], state: AlayaState, opts: AlayaOptions = {}): Alaya {
    const a = new Alaya(opts);
    records.forEach((r, i) => {
      if (r.seq !== i) throw new RangeError(`restore expects seq ${i}, got ${r.seq}`);
      if (!a.index(r) && r.type === "dream") a.dreamSeqs.push(r.seq);
    });
    for (const t of state.retracted) a.retracted.add(t);
    const body = (b: SeedBodyJson): SeedBody => ({
      ...b,
      nature: { ...b.nature },
      edges: [...b.edges],
      sources: [...b.sources],
      parsed: parseConditions(b.conditions),
      ruleset: b.ruleset ?? 0,
      segments: b.segments.map((g) => ({ ...g })),
      erased: b.erased.map((e) => ({ ...e })),
    });
    for (const s of state.seeds) a.putSeed({ ...body(s), id: s.id, version: s.version, ingested_at: s.ingested_at, cond: { ...s.cond } });
    for (const [id, seqs] of state.producers) a.producerMap.set(id, new Set(seqs));
    for (const d of state.dreams) {
      const r = a.records[d.seq];
      if (!r || r.tombstone || r.type !== "dream") throw new RangeError(`checkpoint dream ${d.seq} is not a live dream record`);
      const raw = objs(r.payload.changes);
      if (d.results.length !== raw.length || d.unverifiable.length !== raw.length) throw new RangeError(`checkpoint dream ${d.seq} does not match its changes`);
      a.dreams.set(d.seq, {
        seq: d.seq,
        batch: batchOf(r.payload, d.seq),
        raw,
        changes: raw.map(toChange),
        results: d.results,
        unverifiable: d.unverifiable.map((u) => u ?? undefined),
        consumed: new Set(d.consumed),
      });
    }
    for (const [seq, entries] of state.undo) a.undo.set(seq, new Map(entries.map(([id, u]) => [id, { before: u.before === null ? undefined : body(u.before), after: u.after }])));
    for (const k of state.rolledBack) a.rolledBack.add(k);
    // Loops, not push(...): a log may hold any number of anomalies, and spreading that many arguments throws.
    for (const x of state.anomalies) a.anomalies.push(x);
    for (const x of state.ceilingExcess) a.ceilingExcess.push(x);
    return a;
  }

  // -------------------------------------------------------------------------
  // record handlers

  private note(seq: number, rule: string, detail: string, switchIssue?: "bad" | "after_purge"): void {
    this.anomalies.push(switchIssue === undefined ? { seq, rule, detail } : { seq, rule, detail, switch: switchIssue });
  }

  private ref(seq: number): string {
    return this.records[seq]?.ref ?? "";
  }

  /** Add or replace a seed (a replaced id keeps its place in seedMap's order) and index its content. */
  private putSeed(s: SeedRec): void {
    const prev = this.seedMap.get(s.id);
    if (prev === undefined) this.seedOrder.set(s.id, this.seedOrder.size);
    else this.count(prev, -1);
    this.seedMap.set(s.id, s);
    this.count(s, 1);
    this.recontent(s.id, prev?.content, s.content);
    this.fileRests(s);
  }

  /** List seed s under every record it rests on now (restingOn). */
  private fileRests(s: SeedRec): void {
    const on = (q: number) => {
      const ids = this.restingOn.get(q) ?? new Set<string>();
      ids.add(s.id);
      this.restingOn.set(q, ids);
    };
    for (const q of s.sources) on(q);
    if (s.habit) {
      for (const q of s.habit.sources) on(q);
      if (s.habit.route.kind === "A") for (const q of s.habit.route.quotes) on(q);
      else on(s.habit.route.reply);
    }
  }

  /** Add (1) or remove (-1) seed s, as it is now, to or from the active-seed trust counts; an inactive seed counts nowhere. */
  private count(s: SeedRec, d: 1 | -1): void {
    if (!s.active) return;
    const n = (this.activeTrust.get(s.nature.trust) ?? 0) + d;
    if (n === 0) this.activeTrust.delete(s.nature.trust);
    else this.activeTrust.set(s.nature.trust, n);
  }

  private deactivate(s: SeedRec): void {
    this.count(s, -1);
    s.active = false;
  }

  /** The distinct trusts of the active seeds (what a dream ceiling over every active seed takes the lowest of). */
  private activeSeedTrusts(): Trust[] {
    return [...this.activeTrust.keys()];
  }

  /** Move seed id from the index entry of its old content to that of its new one. */
  private recontent(id: string, from: string | undefined, to: string): void {
    if (from === to) return;
    if (from !== undefined) {
      const ids = this.byContent.get(from);
      ids?.delete(id);
      if (ids?.size === 0) this.byContent.delete(from);
    }
    const ids = this.byContent.get(to) ?? new Set<string>();
    ids.add(id);
    this.byContent.set(to, ids);
  }

  /**
   * The seed a perfume of this content, cites and nature reinforces: the first, in seedMap's order, that
   * `reinforces` accepts. Only seeds with exactly this content can match, so only those are checked.
   */
  private reinforcedBy(content: string, cites: readonly number[], nature: Nature): SeedRec | undefined {
    let best: SeedRec | undefined;
    let bestOrder = Infinity;
    for (const id of this.byContent.get(content) ?? []) {
      const order = this.seedOrder.get(id) as number;
      if (order >= bestOrder) continue;
      const s = this.seedMap.get(id) as SeedRec;
      if (!reinforces(this.stateOf(s), content, cites, nature)) continue;
      best = s;
      bestOrder = order;
    }
    return best;
  }

  private addProducer(id: string, seq: number): void {
    const s = this.producerMap.get(id) ?? new Set<number>();
    s.add(seq);
    this.producerMap.set(id, s);
  }

  /**
   * A cite or evidence item: a live observation, not retracted, not purged.
   * Decided by the reference write gate (derivePerfume rejects exactly such
   * cites with cites.invalid), so there is one definition of liveness.
   */
  private obsLive(seq: number): boolean {
    return !("error" in derivePerfume(this.obsSet, "", [seq], "model"));
  }

  private perfume(r: ReplayRecord): void {
    const input = obj(r.payload.input);
    const activity = obj(r.payload.activity);
    if (this.audit) this.auditPerfume(r.seq, activity);
    const importance = obj(r.payload.computed).importance;
    // Write gate (spec section 4): naming only, at or above the threshold then in force, valid cites.
    if (input.suggested_kind !== "naming") return;
    if (typeof importance !== "number" || !perfumeTakesEffect(this.configs, r.seq, importance)) return;
    if (typeof input.content !== "string") return;
    const content = input.content;
    const cites = [...new Set(nums(input.cites))];
    const nature = derivePerfume(this.obsSet, content, cites, trustOf(activity.ceiling));
    if ("error" in nature) {
      this.note(r.seq, nature.error, "perfume cites are not live observations; logged without effect");
      return;
    }
    const s = this.reinforcedBy(content, cites, nature);
    if (s !== undefined) {
      s.version += 1;
      s.ingested_at = r.ts;
      if (s.edges.length < MAX_EDGES) s.edges.push({ type: "cause", ref: r.ref });
      else s.reinforced += 1;
      // Spec section 12.2 item 2: the interval stays, the open segment moves to the reinforced version.
      const open = s.segments.at(-1);
      if (open !== undefined && open.to === undefined) open.version = s.version;
      this.addProducer(s.id, r.seq);
      return;
    }
    const id = `p${r.seq}`;
    this.putSeed({
      id,
      kind: "naming",
      content,
      conditions: [],
      parsed: parseConditions([]),
      nature,
      edges: cites.map((c) => ({ type: "cause", ref: this.ref(c) })),
      reinforced: 0,
      version: 1,
      active: true,
      ingested_at: r.ts,
      sources: cites,
      cond: { seq: r.seq, index: 0 },
      ruleset: 0,
      segments: this.openSegments(1, cites),
      erased: [],
      rolledOut: false,
    });
    this.addProducer(id, r.seq);
  }

  private retract(r: ReplayRecord): void {
    const t = num(r.payload.target);
    if (checkRetractTarget(this.records, t, r.seq) !== "ok") {
      this.note(r.seq, "bad_retract_target", `target ${t} is not an earlier observation or perfume; no effect`);
      return;
    }
    // From here on the target has no effect: seeds resting on a retracted
    // observation, and the seed a retracted perfume created, are invalidated.
    // Versions before the retraction stay as they were (no version change).
    this.retracted.add(t);
    // Only t is new: no active seed rests on an earlier retraction (cites and evidence must be live, and a
    // rollback re-applies enforceRetractions), so checking t alone is the same as re-checking them all. Only the
    // seeds listed under t and the seed p<t> can rest on t.
    const ids = new Set(this.restingOn.get(t));
    ids.add(`p${t}`);
    for (const id of ids) {
      const s = this.seedMap.get(id);
      if (s === undefined) continue;
      // spec v1 (section 11.8): a ruleset-1 habit is recomputed from its remaining sources instead.
      if (s.habit) {
        if (s.active && habitRests(s.habit, t) && !this.habitStands(s.habit).valid) this.deactivate(s);
        continue;
      }
      if (s.sources.includes(t) || creatorOf(s) === t) this.deactivate(s);
    }
  }

  /**
   * A seed resting on a retracted observation, or created by a retracted
   * perfume, is not active (the same effect the reference lineage replay gives
   * a retract). Purged sources need no rule here: a change resting on one never
   * takes effect.
   */
  private enforceRetractions(s: SeedRec): void {
    if (s.habit) {
      if (!this.habitStands(s.habit).valid) this.deactivate(s);
      return;
    }
    const creator = creatorOf(s);
    if (s.sources.some((x) => this.retracted.has(x)) || (creator !== undefined && this.retracted.has(creator))) this.deactivate(s);
  }

  /**
   * Rule context for dream changes and confirmations at the current position. The rules look a seed up only by a
   * change's seed_id (evaluateChange; checkConfirmation reads none), so only the seeds named in `ids` are put in:
   * a context over every seed made each dream record read every seed.
   */
  private ctx(ids: Iterable<string> = []): PromotionContext {
    const seeds: Record<string, SeedState> = {};
    for (const id of ids) {
      const s = this.seedMap.get(id);
      if (s !== undefined) seeds[id] = this.stateOf(s);
    }
    return { ...this.obsSet, seeds, checks: this.checks, configs: this.configs };
  }

  private stateOf(s: SeedRec): SeedState {
    return {
      kind: s.kind,
      trust: s.nature.trust,
      realm: s.nature.realm,
      content: s.content,
      sources: s.sources,
      state: s.active ? "active" : "invalidated",
      version: s.version,
    };
  }

  /** Recompute the verdicts of a dream record about to be written (or just read) at seq. */
  private judge(p: Obj, seq: number, batchNo: number): { batch: Batch; raw: Obj[]; changes: Change[]; results: ChangeResult[] } {
    const batch = batchOf(p, seq);
    const raw = objs(p.changes);
    const changes = raw.map(toChange);
    const idsOk = checkBatchIds(batchNo, { batch_id: batch.batch_id, changes }).ok;
    const ctx = this.ctx(changes.map((c) => c.seed_id));
    const results = changes.map((c): ChangeResult => {
      if (!idsOk) return { verdict: "rejected", rule: "batch.ids" };
      const res = evaluateChange(ctx, batch, c);
      // Spec section 10: a habit that fails the template is rejected before it can be accepted or wait for a confirmation.
      const h = res.verdict !== "rejected" && c.op !== "invalidate" && c.kind === "habit" ? checkHabitSeed(c.content ?? "", c.conditions ?? [], c.evidence.map((e) => this.ref(e))) : undefined;
      if (h && !h.ok) return { verdict: "rejected", rule: h.rule };
      const repeat = h ? this.habitRepeatRule(c, seq) : undefined;
      if (repeat) return { verdict: "rejected", rule: repeat };
      // Spec section 11.5 step 7: an other change is always checked against other/0 and always gets the v1 nature.
      if (res.verdict !== "rejected" && c.op !== "invalidate" && c.kind === "other") return this.otherStep7(c, res, seq);
      // Spec section 11.5 step 7: under ruleset >= 1 a self change is checked against self/0 and gets the v1 nature.
      return res.verdict !== "rejected" && c.op !== "invalidate" && c.kind === "self" && effectiveRuleset(this.configs, seq) >= 1 ? this.selfStep7(c, res, seq) : res;
    });
    return { batch, raw, changes, results };
  }

  /**
   * Step 7 for a self change of a dream record at seq under ruleset >= 1 (spec sections 11.3, 11.5): the self/0
   * checks (route A: the statement must be one of the quotes; route B, a pending change, skips that rule), then
   * the nature of section 11.5 in place of the v0 whole-message rule. A failing check rejects the change.
   */
  private selfStep7(c: Change, res: ChangeResult, seq: number): ChangeResult {
    const routeA = res.verdict === "accepted";
    const check = checkBeliefSeed("self", c.content ?? "", c.conditions ?? [], c.evidence.map((e) => this.ref(e)), () => false, routeA ? (c.quotes ?? []).map((q) => this.ref(q)) : undefined);
    if (!check.ok) return { verdict: "rejected", rule: check.rule };
    const stated = check.belief.statement === undefined ? undefined : c.evidence.find((e) => this.ref(e) === check.belief.statement);
    const o = stated === undefined ? undefined : this.observations[String(stated)];
    const statement = o === undefined ? undefined : { content: o.content, typedUser: effectiveTrust(o) === "user" };
    const subjects = parseSubjects(effectiveConfig(this.configs, seq).subjects);
    const evidence = c.evidence.map((e) => this.observations[String(e)]?.content ?? "");
    const nature = changeNature("self", effectiveRuleset(this.configs, seq), c.content ?? "", evidence, statement, subjects.ok ? subjects.subjects : []);
    return { ...res, nature };
  }

  /**
   * Step 7 for an other change of a dream record at seq, under any ruleset (spec sections 11.4, 11.5): the other/0
   * checks, with `subject.unknown` judged against the `config.subjects` in effect at seq (route A: the statement
   * must be one of the quotes; route B skips that rule). Then the nature of section 11.5 replaces the route's: a
   * third party is always an interpreted hypothesis, whatever the evidence; `subject: user` is a fact only when
   * its statement anchors it in a typed user message that names no registered third party.
   */
  private otherStep7(c: Change, res: ChangeResult, seq: number): ChangeResult {
    const routeA = res.verdict === "accepted";
    const subjects = this.subjectsAt(seq);
    const known = (id: string): boolean => subjects.some((s) => s.id === id);
    const check = checkBeliefSeed("other", c.content ?? "", c.conditions ?? [], c.evidence.map((e) => this.ref(e)), known, routeA ? (c.quotes ?? []).map((q) => this.ref(q)) : undefined);
    if (!check.ok) return { verdict: "rejected", rule: check.rule };
    const lineage = this.otherLineage(c, check.belief, seq);
    if (lineage) return { verdict: "rejected", rule: lineage };
    const stated = check.belief.statement === undefined ? undefined : c.evidence.find((e) => this.ref(e) === check.belief.statement);
    const o = stated === undefined ? undefined : this.observations[String(stated)];
    const statement = o === undefined ? undefined : { content: o.content, typedUser: effectiveTrust(o) === "user" };
    const evidence = c.evidence.map((e) => this.observations[String(e)]?.content ?? "");
    const nature = changeNature("other", effectiveRuleset(this.configs, seq), c.content ?? "", evidence, statement, subjects);
    return { ...res, nature };
  }

  /**
   * `update.subject` and `other.named` (spec sections 11.4, 11.5) for an other change of the dream record at seq:
   * an update keeps the subject of the target's current version, and every source of a third-party profile is an
   * evidence observation that names the subject under the config in effect at seq. Undefined when both hold.
   */
  private otherLineage(c: Change, belief: Belief, seq: number): string | undefined {
    const previous = c.op === "update" ? (this.seedMap.get(c.seed_id)?.content ?? "") : undefined;
    const text = (ref: string): string | undefined => {
      const e = c.evidence.find((x) => this.ref(x) === ref);
      return e === undefined ? undefined : this.observations[String(e)]?.content;
    };
    const r = checkOtherLineage(belief, previous, text, this.subjectsAt(seq));
    return r === "ok" ? undefined : r;
  }

  /** The `config.subjects` in effect for a record at seq (spec section 11.2); a config breaking `config.subjects` counts as none. */
  private subjectsAt(seq: number): Subject[] {
    const p = parseSubjects(effectiveConfig(this.configs, seq).subjects);
    return p.ok ? p.subjects : [];
  }

  private dream(r: ReplayRecord): void {
    this.dreamSeqs.push(r.seq);
    if (this.audit) this.auditDream(r);
    const j = this.judge(r.payload, r.seq, this.dreamSeqs.length);
    const refs = (c: Change) => [...c.evidence, ...(c.quotes ?? []), ...(c.contradicts ?? []), c.relevance ?? -1, c.contradiction ?? -1];
    const unverifiable = j.changes.map((c): Unverifiable | undefined =>
      refs(c).some((s) => this.tombstoned.has(s)) ? "input_purged" : this.uncertain && c.op !== "create" ? "lineage_uncertain" : undefined,
    );
    this.dreams.set(r.seq, { seq: r.seq, ...j, unverifiable, consumed: new Set() });
  }

  /**
   * Why change i of a dream may not take effect in a switch at this position,
   * or undefined when it may: the stored and recomputed verdicts must agree on
   * accepted (or on pending, with a valid confirmation listed in the switch),
   * its evidence must still be live, and the target must be where the change
   * expects it (spec section 7).
   */
  private blocked(info: DreamInfo, i: number, confirmations: readonly Obj[]): string | undefined {
    const c = info.changes[i] as Change;
    const stored = info.raw[i]?.verdict;
    const verdict = info.results[i]?.verdict;
    if (stored !== verdict) return "verdict";
    if (verdict === "rejected") return "rejected";
    if (verdict === "pending") {
      const conf = confirmations.find((x) => x.change_id === c.change_id);
      if (!conf) return "confirm.missing";
      const res = checkConfirmation(this.ctx(), info.batch, c, num(conf.verdict));
      if (!res.ok) return res.rule ?? "confirm";
    }
    if (!c.evidence.every((s) => this.obsLive(s))) return "evidence.invalid";
    const seed = this.seedMap.get(c.seed_id);
    if (c.op === "create") {
      if (seed) return "create.exists";
    } else if (!seed || !seed.active || seed.version !== c.base_version) return "base_version";
    if (c.op !== "invalidate") {
      try {
        parseConditions(c.conditions ?? []);
      } catch {
        return "conditions.invalid";
      }
      if ((c.kind ?? seed?.kind) === "habit") {
        const h = checkHabitSeed(c.content ?? "", c.conditions ?? [], c.evidence.map((e) => this.ref(e)));
        if (!h.ok) return h.rule;
        const repeat = this.habitRepeatRule(c, info.seq);
        if (repeat) return repeat;
      }
      // Spec section 11.5: the self/0 check runs again before a switch takes effect (route A only with quotes).
      if ((c.kind ?? seed?.kind) === "self" && effectiveRuleset(this.configs, info.seq) >= 1) {
        const quotes = verdict === "accepted" ? (c.quotes ?? []).map((q) => this.ref(q)) : undefined;
        const b = checkBeliefSeed("self", c.content ?? "", c.conditions ?? [], c.evidence.map((e) => this.ref(e)), () => false, quotes);
        if (!b.ok) return b.rule;
      }
      // Spec section 11.5: the other/0 check runs again before a switch takes effect, subjects as at the dream record.
      if ((c.kind ?? seed?.kind) === "other") {
        const quotes = verdict === "accepted" ? (c.quotes ?? []).map((q) => this.ref(q)) : undefined;
        const subjects = this.subjectsAt(info.seq);
        const b = checkBeliefSeed("other", c.content ?? "", c.conditions ?? [], c.evidence.map((e) => this.ref(e)), (id) => subjects.some((s) => s.id === id), quotes);
        if (!b.ok) return b.rule;
        const lineage = this.otherLineage(c, b.belief, info.seq);
        if (lineage) return lineage;
      }
    }
    return undefined;
  }

  /**
   * Whether a change a switch lists but the rules block is the host's error
   * ("bad") or may come from a purge ("after_purge"); undefined when the stored
   * verdict disagrees with the recomputed one (verdict_mismatch, or a verdict
   * verify cannot recompute after a purge, covers it). Only a purge that can
   * have changed this very judgment counts: the change's own evidence purged;
   * its confirmation's verdict, request or reply purged; for a target's version
   * or existence, an earlier perfume or dream purged (`uncertain`).
   */
  private switchIssue(why: string, c: Change, conf: Obj | undefined): "bad" | "after_purge" | undefined {
    if (why === "verdict") return undefined;
    // other/0 step 7 rules (spec section 11.4): the host's error, as for habit.* and self.*. other.named is among them.
    if (why.startsWith("other.") || why === "subject.unknown") return "bad";
    // A target's version, existence or previous subject (update.subject, spec 11.4): an earlier perfume or dream purged
    // may have changed it.
    if (why === "base_version" || why === "create.exists" || why === "update.subject") return this.uncertain ? "after_purge" : "bad";
    if (why === "rejected" || why === "confirm.missing" || why === "conditions.invalid" || why.startsWith("habit.") || why.startsWith("self.")) return "bad";
    if (why === "evidence.invalid") return c.evidence.some((s) => this.tombstoned.has(s)) ? "after_purge" : "bad";
    if (why === "confirm" || why.startsWith("confirm.")) {
      const v = num(conf?.verdict);
      const p = this.checks[String(v)]?.payload;
      const chain = p ? [v, num(p.request), num(p.reply)] : [v];
      return chain.some((s) => this.tombstoned.has(s)) ? "after_purge" : "bad";
    }
    return this.uncertain ? "after_purge" : "bad"; // any other rule
  }

  private switch(r: ReplayRecord): void {
    const p = r.payload;
    const d = num(p.target);
    const info = this.dreams.get(d);
    if (!info) {
      // A switch pointing at a purged dream skips those changes (spec section 6).
      if (!this.tombstoned.has(d)) this.note(r.seq, "switch.target", `target ${d} is not an earlier dream record`, "bad");
      return;
    }
    const confirmations = objs(p.confirmations);
    const done = new Map<string, Undo>();
    // A change listed as voided never takes effect later; listed in both, voided wins.
    for (const cid of strs(p.voided)) info.consumed.add(cid);
    const listed = new Set(strs(p.applied));
    for (const cid of listed) if (!info.changes.some((c) => c.change_id === cid)) this.note(r.seq, "switch.change", `dream ${d} has no change ${cid}`, "bad");
    // Changes take effect in the dream's own order (c1, c2, ...), whatever order
    // the switch lists them in, so ties within one switch resolve the same way
    // for every writer.
    for (const [i, c] of info.changes.entries()) {
      const cid = c.change_id;
      if (!listed.has(cid)) continue;
      // The purge closure must reach every record that may have produced a seed,
      // so a dream counts as a producer of what a switch says it applied.
      // The user's confirmation produced it as much as the dream did: the
      // confirm_verdict, its request and the typed reply listed for this change
      // are producers too, so purging any of them clears the seed (and the
      // preview shows it).
      if (info.raw[i]?.verdict !== "rejected") {
        this.addProducer(c.seed_id, d);
        for (const v of confirmations.filter((x) => x.change_id === cid).map((x) => num(x.verdict))) this.addConfirmationProducers(info, c, v);
      }
      if (info.consumed.has(cid)) {
        this.note(r.seq, "switch.once", `change ${cid} of dream ${d} was already listed by a switch`, "bad");
        continue;
      }
      info.consumed.add(cid);
      const why = this.blocked(info, i, confirmations);
      if (why) {
        const conf = confirmations.find((x) => x.change_id === cid);
        this.note(r.seq, why, `change ${cid} of dream ${d} does not take effect`, this.switchIssue(why, c, conf));
        continue;
      }
      done.set(c.seed_id, this.applyChange(c, info.results[i]?.nature, r.ts, { seq: r.seq, index: i + 1 }, effectiveRuleset(this.configs, d)));
      this.noteHabitBasis(info, i, confirmations);
    }
    this.undo.set(r.seq, done);
  }

  /**
   * Only a confirmation of this very change counts: checkConfirmation binds
   * the verdict to the request, the request to this batch, change and
   * proposal, and the reply to the request. A verdict a switch lists for
   * another change produced nothing here.
   */
  private addConfirmationProducers(info: DreamInfo, c: Change, verdictSeq: number): void {
    if (!checkConfirmation(this.ctx(), info.batch, c, verdictSeq).ok) return;
    const v = this.checks[String(verdictSeq)]?.payload ?? {};
    const id = c.seed_id;
    this.addProducer(id, verdictSeq);
    for (const s of [num(v.request), num(v.reply)]) if (s >= 0 && s < verdictSeq) this.addProducer(id, s);
  }

  private applyChange(c: Change, nature: Nature | undefined, ts: string, cond: ConditionOrder, ruleset: number): Undo {
    const prev = this.seedMap.get(c.seed_id);
    const before = prev ? bodyOf(prev) : undefined;
    const edges = (): Edge[] => c.evidence.map((s) => ({ type: "cause", ref: this.ref(s) }));
    if (c.op === "invalidate" && prev) {
      Object.assign(prev, this.supersede(prev, c, undefined));
      this.deactivate(prev);
      prev.version += 1;
      prev.ingested_at = ts;
      return { before, after: prev.version };
    }
    const version = (prev?.version ?? 0) + 1;
    const timeline = prev ? this.supersede(prev, c, version) : { segments: this.openSegments(version, c.evidence), erased: [] };
    const body: SeedBody = {
      kind: (c.kind ?? prev?.kind ?? "naming") as SeedKind,
      content: c.content ?? "",
      conditions: (c.conditions ?? []) as Json[],
      parsed: parseConditions(c.conditions ?? []),
      nature: nature ?? { realm: "interpreted", trust: "model", status: "hypothesis" },
      edges: edges(),
      reinforced: 0,
      active: true,
      sources: [...new Set(c.evidence)],
      ruleset,
      ...timeline,
      rolledOut: false,
    };
    const s: SeedRec = { ...body, id: c.seed_id, version, ingested_at: ts, cond };
    this.putSeed(s);
    return { before, after: s.version };
  }

  // -------------------------------------------------------------------------
  // validity segments (spec sections 12.2, 12.3): derived from the log's event times only, never the wall clock

  /** Effective event time of observation seq (spec section 12.1): occurred_at when valid, else the record's ts. */
  private et(seq: number): string {
    const o = this.observations[String(seq)] as { occurred_at?: string } | undefined;
    return eventTime(this.records[seq]?.ts ?? "", o?.occurred_at);
  }

  /** The observation with the smallest event time, the lower seq on a tie (spec section 12.2); undefined for none. */
  private earliest(seqs: readonly number[]): number | undefined {
    let best: number | undefined;
    for (const q of seqs) {
      if (best === undefined) best = q;
      else {
        const a = this.et(q);
        const b = this.et(best);
        if (a < b || (a === b && q < best)) best = q;
      }
    }
    return best;
  }

  /** The one open segment of a created seed (spec section 12.2 item 1): from the earliest source's event time. */
  private openSegments(version: number, sources: readonly number[]): SegmentRec[] {
    const b = this.earliest(sources);
    return b === undefined ? [] : [{ version, from: this.et(b), from_ref: b }];
  }

  /**
   * The segments after an update (`version`: the new version) or an invalidate (`version` undefined) takes effect on
   * `prev` (spec section 12.3). The qualifying new evidence N: for a user target, its `contradicts` not among the
   * target's sources (D13); otherwise its evidence not among them whose effective trust is at least the target's.
   * N empty is a correction; otherwise the boundary is N's earliest event time (D7). Returns new arrays.
   */
  private supersede(prev: SeedRec, c: Change, version: number | undefined): { segments: SegmentRec[]; erased: ErasedRec[] } {
    const segments = prev.segments.map((g) => ({ ...g }));
    const erased = prev.erased.map((e) => ({ ...e }));
    const last = segments.at(-1);
    if (last === undefined || last.to !== undefined) return { segments, erased }; // not reached: an active seed has an open segment
    const base = new Set(prev.sources);
    const target = prev.nature.trust;
    const newEvidence =
      target === "user"
        ? (c.contradicts ?? []).filter((q) => !base.has(q))
        : c.evidence.filter((q) => {
            const o = this.observations[String(q)];
            return !base.has(q) && o !== undefined && minTrust([effectiveTrust(o), target]) === target;
          });
    const b = this.earliest([...new Set(newEvidence)]);
    if (b === undefined) {
      // Correction (D6): the update's content holds over L's interval; an invalidate drops L, it never held.
      if (version === undefined) segments.pop();
      else last.version = version;
      return { segments, erased };
    }
    const t = this.et(b);
    if (t > last.from) {
      // L closes at T and keeps its own version's content; an update opens [T, open).
      last.to = t;
      last.to_ref = b;
      last.view = { seed: exportSeed(prev), cond: { ...prev.cond } };
      if (version !== undefined) segments.push({ version, from: t, from_ref: b });
      return { segments, erased };
    }
    // T <= L.from: L is empty and dropped. An update takes L's start, flagged when the evidence is older (D9).
    segments.pop();
    if (version !== undefined) segments.push({ version, from: last.from, from_ref: last.from_ref, ...(t < last.from ? { order_conflict: true as const } : {}) });
    else if (t < last.from) erased.push({ version: last.version, from: last.from, from_ref: last.from_ref, by_ref: b });
    return { segments, erased };
  }

  /**
   * Whether a seed is withdrawn from every `as_of` (spec section 12.2 items 4 and 5, D8, D16): the current retract
   * judgment (a source of the current version or the creating perfume retracted; for a ruleset-1 habit, section
   * 11.8 standing), or a rollback of its create. Judged on the current state, so a rollback judges again.
   */
  private withdrawn(s: SeedRec): boolean {
    if (s.rolledOut) return true;
    if (s.habit) return !this.habitStands(s.habit).valid;
    const creator = creatorOf(s);
    return s.sources.some((x) => this.retracted.has(x)) || (creator !== undefined && this.retracted.has(creator));
  }

  /** basis of a segment: `occurred` when every observation that set an end carried a valid occurred_at. */
  private basis(g: { from_ref: number; to_ref?: number }): "occurred" | "ingested" {
    const carried = (q: number): boolean => {
      const occ = (this.observations[String(q)] as { occurred_at?: string } | undefined)?.occurred_at;
      return occ !== undefined && occurredAtOk(this.records[q]?.ts ?? "", occ);
    };
    return carried(g.from_ref) && (g.to_ref === undefined || carried(g.to_ref)) ? "occurred" : "ingested";
  }

  private rollback(r: ReplayRecord): void {
    const target = num(r.payload.target);
    const undo = this.undo.get(target);
    const done = new Map<string, Undo>();
    for (const [k, id] of strs(r.payload.applied).entries()) {
      const u = undo?.get(id);
      const s = this.seedMap.get(id);
      const key = `${target}:${id}`;
      if (!u || !s || this.rolledBack.has(key) || s.version !== u.after) {
        this.note(r.seq, "rollback.skip", `seed ${id} was not changed by switch ${target}, or has changed since`, this.uncertain ? "after_purge" : "bad");
        continue;
      }
      this.rolledBack.add(key);
      const before = bodyOf(s);
      // update -> previous content; invalidate -> active again; create -> invalidated. Versions only go up.
      // Spec section 12.2 item 5: the segments come back with the body; a rollback of a create withdraws the seed.
      if (u.before === undefined) {
        this.deactivate(s);
        s.rolledOut = true;
      } else {
        this.count(s, -1);
        Object.assign(s, bodyOf({ ...s, ...u.before }));
        this.count(s, 1);
        this.recontent(id, before.content, s.content);
        if (u.before.habit === undefined) delete s.habit;
        this.fileRests(s);
      }
      s.version += 1;
      const open = s.segments.at(-1);
      if (u.before !== undefined && open !== undefined && open.to === undefined) open.version = s.version;
      s.ingested_at = r.ts;
      s.cond = { seq: r.seq, index: k + 1 };
      this.enforceRetractions(s);
      done.set(id, { before, after: s.version });
    }
    this.undo.set(r.seq, done);
  }

  // -------------------------------------------------------------------------
  // spec v1 habits (section 11.8): habit.repeat at step 7, and standing after retraction

  /** The observations a habit content's `sources` cite, among `evidence` (rule 12 makes every source one of them). */
  private habitSourceSeqs(content: string, evidence: readonly number[]): number[] {
    let cited: Set<string>;
    try {
      cited = new Set(parseHabit(content).sources);
    } catch {
      return [];
    }
    return evidence.filter((e) => cited.has(this.ref(e)));
  }

  /** Rule 13 (`habit.repeat`, effective ruleset >= 1 at the dream record): the sources come from two sessions or more. */
  private habitRepeatRule(c: Change, dreamSeq: number): "habit.repeat" | undefined {
    if (effectiveRuleset(this.configs, dreamSeq) < 1) return undefined;
    const sessions = this.habitSourceSeqs(c.content ?? "", c.evidence).map((s) => this.observations[String(s)]?.session);
    // A source whose observation cannot be read fails closed.
    return sessions.every((x): x is string => typeof x === "string") && habitRepeats(sessions) ? undefined : "habit.repeat";
  }

  /** After a switch applied change i: record what a ruleset-1 habit rests on (route A quotes, or the route B reply). */
  private noteHabitBasis(info: DreamInfo, i: number, confirmations: readonly Obj[]): void {
    const c = info.changes[i] as Change;
    const s = this.seedMap.get(c.seed_id);
    if (!s || c.op === "invalidate" || s.kind !== "habit" || effectiveRuleset(this.configs, info.seq) < 1) return;
    let outcomes: number;
    try {
      const o = parseHabit(s.content).outcomes;
      outcomes = o.success + o.failure + o.unknown;
    } catch {
      return; // not reached: blocked() checked the template before the change took effect
    }
    const conf = confirmations.find((x) => x.change_id === c.change_id);
    const route: HabitBasis["route"] =
      info.raw[i]?.verdict === "pending" ? { kind: "B", reply: num(this.checks[String(num(conf?.verdict))]?.payload.reply) } : { kind: "A", quotes: [...(c.quotes ?? [])] };
    s.habit = { outcomes, sources: this.habitSourceSeqs(s.content, c.evidence), route };
    this.fileRests(s);
  }

  /** `habitStanding` (src/rules-v1.ts) on the log as it is now: live is an observation neither retracted nor purged. */
  private habitStands(b: HabitBasis): { valid: boolean; strength: number } {
    const obs = (seq: number) => this.observations[String(seq)];
    return habitStanding({
      outcomes: b.outcomes,
      sources: b.sources.map((s) => ({ session: obs(s)?.session ?? "", live: this.obsLive(s) })),
      route:
        b.route.kind === "A"
          ? { kind: "A", quotes: b.route.quotes.map((q) => ({ session: obs(q)?.session ?? "", message_id: obs(q)?.message_id ?? "", live: this.obsLive(q) })) }
          : { kind: "B", reply_live: this.obsLive(b.route.reply) },
    });
  }

  // -------------------------------------------------------------------------
  // ceiling audit (verify): the logged ceiling must not exceed the lowest trust
  // over the inputs still resolvable in the log prefix; tombstones are skipped.

  /** p<k> for a purged perfume k, or b<n>.<change> for a purged n-th dream: ids whose trust cannot be resolved any more. */
  private purgedId(id: string): boolean {
    const p = /^p(\d+)$/.exec(id);
    if (p) return this.tombstoned.has(Number(p[1]));
    const b = /^b(\d+)\./.exec(id);
    const d = b ? this.dreamSeqs[Number(b[1]) - 1] : undefined;
    return d !== undefined && this.tombstoned.has(d);
  }

  private resolvable(): ObsSet {
    return { observations: this.observations, retracted: this.retracted, purged: [] };
  }

  private auditPerfume(seq: number, a: Obj): void {
    const activity: Activity = { session: String(a.session) };
    if (Array.isArray(a.sources)) activity.sources = nums(a.sources).filter((s) => !this.tombstoned.has(s));
    if (Array.isArray(a.recalled)) activity.recalled = strs(a.recalled).filter((id) => !this.purgedId(id));
    if (a.sources_truncated === true) activity.sources_truncated = true;
    if (typeof a.source_floor === "string") activity.source_floor = trustOf(a.source_floor);
    const bound = perfumeCeiling(this.resolvable(), seq, activity, this.seedTrust(activity.recalled));
    this.checkCeiling(seq, trustOf(a.ceiling), bound);
  }

  /**
   * A dream's read range as the reference dreamCeiling takes it. For the host
   * (write time) a tombstone is marked purged and counts as model. For the
   * audit, inputs that are no longer resolvable are left out: tombstones, and
   * perfumes whose cites were purged since.
   */
  private rangeRecords(from: number, to: number, resolvableOnly: boolean): RangeRecord[] {
    const recs: RangeRecord[] = [];
    for (let s = Math.max(0, from); s <= Math.min(to, this.nextSeq - 1); s++) {
      const rec = this.records[s];
      if (!rec || (resolvableOnly && rec.tombstone)) continue;
      const out: RangeRecord = { seq: s, type: rec.type };
      if (rec.tombstone) out.purged = true;
      else if (rec.type === "check") out.check = String(rec.payload.check);
      else if (rec.type === "perfume") {
        const input = obj(rec.payload.input);
        const cites = nums(input.cites);
        if (resolvableOnly && cites.some((c) => this.tombstoned.has(c))) continue;
        out.perfume = { content: String(input.content), cites, ceiling: trustOf(obj(rec.payload.activity).ceiling) };
      }
      recs.push(out);
    }
    return recs;
  }

  private auditDream(r: ReplayRecord): void {
    const range = obj(r.payload.range);
    const recs = this.rangeRecords(num(range.from_seq), Math.min(num(range.to_seq), r.seq - 1), true);
    const base = Array.isArray(r.payload.base_seeds)
      ? strs(r.payload.base_seeds)
          .filter((id) => !this.purgedId(id))
          .map((id) => this.seedMap.get(id)?.nature.trust ?? "model")
      : this.activeSeedTrusts();
    this.checkCeiling(r.seq, trustOf(r.payload.ceiling), dreamCeiling(this.resolvable(), recs, base));
  }

  private checkCeiling(seq: number, logged: Trust, bound: Trust): void {
    // minTrust is the reference order: the logged value is too high when the bound is strictly lower.
    if (logged !== bound && minTrust([logged, bound]) === bound) this.ceilingExcess.push({ seq, logged, bound });
  }

  /**
   * Trust of the seeds a perfume's activity recalled, the only ones perfumeCeiling looks up (an id that is no seed
   * reads as model there). Built from those ids alone, not from every seed: one perfume per seed made that quadratic.
   */
  private seedTrust(recalled: readonly string[] | undefined): Record<string, Trust> {
    const out: Record<string, Trust> = {};
    for (const id of recalled ?? []) {
      const s = this.seedMap.get(id);
      if (s !== undefined) out[id] = s.nature.trust;
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // queries

  /**
   * Every query and every host-side helper refuses on a stale projection:
   * after a purge its state still holds what the purge removed, so anything
   * computed from it (seeds, ceilings, verdicts, plans, previews) may be wrong,
   * and a value written to the log from it would stay wrong for good.
   */
  private fresh(): void {
    if (this.stale) throw new ProjectionError(this.nextSeq - 1, "projection is stale after a purge; replay the log from scratch");
  }

  private markStale(): void {
    if (this.stale) return;
    this.stale = true;
    for (const fn of this.staleListeners) {
      try {
        fn();
      } catch (e) {
        // A listener cannot change what apply did, and the other listeners still run; but a failed
        // invalidation must not go unseen, so the host hears of it (type only, never the thrown text).
        this.reportListenerError(e);
      }
    }
  }

  private reportListenerError(thrown: unknown): void {
    try {
      const r: unknown = this.onListenerError?.(new StaleListenerError(listenerErrorType(thrown)));
      // An async callback that rejects must not become an unhandled rejection.
      if ((typeof r === "object" || typeof r === "function") && r !== null && typeof (r as PromiseLike<unknown>).then === "function") {
        (r as PromiseLike<unknown>).then(undefined, () => undefined);
      }
    } catch {
      // The host's callback is for observation only; it cannot change what apply did.
    }
  }

  /**
   * Call `fn` once, synchronously, the moment a purge makes this instance stale (inside `apply`). Returns a
   * function that removes the listener. For caches that must drop derived data at once; it does not replace
   * the fresh replay a stale projection needs.
   * A listener that throws does not stop the others or the purge; the failure goes to the `onListenerError`
   * option of this projection (a `StaleListenerError`, no thrown text), and is dropped without it.
   */
  onStale(fn: () => void): () => void {
    this.staleListeners.add(fn);
    return () => void this.staleListeners.delete(fn);
  }

  /** True after a purge record named records this instance applied while live. */
  get isStale(): boolean {
    return this.stale;
  }

  /** Every seed, sorted by id (UTF-16 code units, as JCS sorts keys). */
  seeds(): Seed[] {
    this.fresh();
    return [...this.seedMap.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map(exportSeed);
  }

  seed(id: string): Seed | undefined {
    this.fresh();
    const s = this.seedMap.get(id);
    return s ? exportSeed(s) : undefined;
  }

  /**
   * Canonical export: JCS of the seeds sorted by id. Replaying the same log
   * always gives the same string (spec/seed.schema.json, section 2).
   */
  canonicalExport(): string {
    return canonicalize(this.seeds() as unknown as Json);
  }

  /** sha256 of the canonical export. */
  exportHash(): string {
    return sha256Hex(this.canonicalExport());
  }

  /**
   * Active seeds whose activation conditions hold for a recall context
   * (spec section 3, via the src/conditions public API). Conditions are
   * evaluated only at recall time; replay never re-runs recall.
   */
  activated(ctx: RecallContext | PreparedContext, meter?: Meter): Seed[] {
    this.fresh();
    const prepared = isPreparedContext(ctx) ? ctx : prepareContext(ctx);
    return [...this.seedMap.values()]
      .filter((s) => s.active && evaluateConditions(s.parsed, prepared, meter))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(exportSeed);
  }

  /**
   * Records that may have produced each seed: the perfumes that created or
   * reinforced it, and every dream whose change a switch listed as applied.
   * Never truncated; the input of the purge closure.
   */
  producers(): Record<string, number[]> {
    this.fresh();
    const out: Record<string, number[]> = {};
    for (const id of [...this.producerMap.keys()].sort()) out[id] = [...(this.producerMap.get(id) ?? [])].sort((a, b) => a - b);
    return out;
  }

  /**
   * The record that last set a seed's current activation conditions (derived by replay, never declared): the
   * perfume that created it (index 0), or the switch or rollback that last applied a change to it (index: the
   * change's place in the dream, or the seed's place in the rollback, from 1). Reinforcement does not change it.
   * Recall orders evaluation within a tier by it (spec section 3). undefined for an unknown id.
   */
  conditionOrder(id: string): ConditionOrder | undefined {
    this.fresh();
    const c = this.seedMap.get(id)?.cond;
    return c ? { ...c } : undefined;
  }

  /**
   * A seed's validity (spec sections 12.2, 12.3): its segments, oldest first, whether it is withdrawn, and the
   * segments an out-of-order invalidate erased. A read view derived by replay; never logged, never exported.
   * undefined for an unknown id.
   */
  timeline(id: string): Timeline | undefined {
    this.fresh();
    const s = this.seedMap.get(id);
    if (!s) return undefined;
    return {
      withdrawn: this.withdrawn(s),
      segments: s.segments.map((g) => ({
        version: g.version,
        from: g.from,
        from_ref: g.from_ref,
        ...(g.to === undefined ? {} : { to: g.to, to_ref: g.to_ref as number }),
        basis: this.basis(g),
        ...(g.order_conflict ? { order_conflict: true as const } : {}),
      })),
      erased: s.erased.map((e) => ({ ...e })),
    };
  }

  /**
   * What recall `as_of` reads (spec section 12.4): every seed not withdrawn with a segment holding at `at`
   * (`from <= at < to`), as that segment's version, sorted by id. At most one segment of a seed holds at any instant.
   * `at` is a fixed-width UTC timestamp; nothing here reads the wall clock.
   */
  validAt(at: string): ValidSeed[] {
    this.fresh();
    const out: ValidSeed[] = [];
    for (const s of [...this.seedMap.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
      const g = s.segments.find((x) => x.from <= at && (x.to === undefined || at < x.to));
      if (g === undefined || this.withdrawn(s)) continue;
      const seed = g.view === undefined ? exportSeed(s) : structuredClone(g.view.seed);
      seed.version = g.version;
      seed.state = "active";
      out.push({
        seed,
        cond: g.view === undefined ? { ...s.cond } : { ...g.view.cond },
        validity: {
          from: g.from,
          from_ref: this.ref(g.from_ref),
          ...(g.to === undefined ? {} : { to: g.to, to_ref: this.ref(g.to_ref as number) }),
          basis: this.basis(g),
          ...(g.order_conflict ? { order_conflict: true as const } : {}),
        },
      });
    }
    return out;
  }

  /**
   * A habit seed's strength (spec v1 sections 11.6 and 11.8): `sources` its content cites, `live` those neither
   * retracted nor purged, and whether it still stands: a ruleset-1 habit by `habitStanding`; a ruleset-0 habit
   * always (the v0 rule invalidates it as soon as one source is retracted). undefined for any other seed.
   */
  habitStrength(id: string): { sources: number; live: number; stands: boolean } | undefined {
    this.fresh();
    const s = this.seedMap.get(id);
    if (!s || s.kind !== "habit") return undefined;
    if (s.habit) {
      const st = this.habitStands(s.habit);
      return { sources: s.habit.sources.length, live: st.strength, stands: st.valid };
    }
    const seqs = this.habitSourceSeqs(s.content, s.sources);
    return { sources: seqs.length, live: seqs.filter((x) => this.obsLive(x)).length, stands: true };
  }

  /**
   * The self-belief view (spec section 11.3, v1 self beliefs): active self seeds whose current version took
   * effect through a dream record under ruleset >= 1 (so it passed the self/0 checks at step 7), sorted by
   * seed id. Each carries the fixed template fields, the citations of its sources (every one an evidence
   * observation of the change), its nature and both time axes: `ingested_at`, when memory took this version in,
   * and `observed`, the ts range of its source observations. A ruleset-0 self seed is never in this view, even
   * when its content parses as self/0. Raw recall never returns self seeds; this view is for manas and the host.
   */
  selfBeliefs(): SelfBelief[] {
    this.fresh();
    const recs = [...this.seedMap.values()];
    const picked = v1SelfBeliefs(recs.map((s) => ({ seed_id: s.id, version: s.version, kind: s.kind, state: s.active ? "active" : "invalidated", content: s.content, ruleset: s.ruleset })));
    return picked.map(({ seed_id, version, belief }) => {
      const s = this.seedMap.get(seed_id) as SeedRec;
      const ts = s.sources.filter((q) => belief.sources.includes(this.ref(q))).map((q) => this.records[q]?.ts ?? "").filter((t) => t !== "").sort();
      return {
        seed_id,
        version,
        category: belief.category,
        aspect: belief.aspect,
        value: belief.value,
        ...(belief.statement === undefined ? {} : { statement: belief.statement }),
        evidence: [...belief.sources],
        realm: s.nature.realm,
        trust: s.nature.trust,
        status: s.nature.status,
        ingested_at: s.ingested_at,
        observed: { from: ts[0] ?? s.ingested_at, to: ts.at(-1) ?? s.ingested_at },
      };
    });
  }

  /**
   * Every version of an other seed that took effect (spec v1 section 11.7, the `versions` input of
   * `subjectPurgeTargets`): one entry per create or update of kind other that a live switch applied, with the
   * content and evidence of that change, invalidated seeds included. A rollback restores an earlier version's
   * body, which is listed already. In switch order.
   */
  otherVersions(): { seed_id: string; version: number; kind: "other"; content: string; evidence: number[] }[] {
    this.fresh();
    const out: { seed_id: string; version: number; kind: "other"; content: string; evidence: number[] }[] = [];
    for (const [seq, done] of [...this.undo].sort((a, b) => a[0] - b[0])) {
      const p = this.records[seq]?.payload;
      if (p?.op !== "switch") continue;
      const info = this.dreams.get(num(p.target));
      const applied = new Set(strs(p.applied));
      for (const [id, u] of done) {
        const c = info?.changes.find((x) => x.seed_id === id && applied.has(x.change_id) && x.op !== "invalidate");
        if (c?.kind === "other") out.push({ seed_id: id, version: u.after, kind: "other", content: c.content ?? "", evidence: [...c.evidence] });
      }
    }
    return out;
  }

  /** The `config.subjects` in effect now, for a record written next (spec section 11.2; recall's others column). */
  subjects(): Subject[] {
    this.fresh();
    return this.subjectsAt(this.nextSeq).map((s) => ({ id: s.id, names: [...s.names] }));
  }

  /**
   * Counter-evidence of self beliefs for audited recall (spec section 11.6, `auditedContradicting`), from
   * judgments already in the log, never a model call: observations cited by live, unretracted perfumes whose
   * `computed.contradicts` names the belief, and the `contradicts` of dream changes targeting it (update or
   * invalidate, applied or not) whose `contradiction` points at a live check labelled contradicts. Live
   * observations only, newest first, at most 8; an empty list comes with `contradicting_note: "none_found"`.
   */
  contradictingEvidence(seedIds: readonly string[]): Record<string, Contradicting> {
    this.fresh();
    const want = new Set(seedIds);
    const perfumes: { live: boolean; contradicts: string[]; cites: number[] }[] = [];
    const changes: { op: string; target: string; contradicts?: number[]; contradiction?: number }[] = [];
    for (const r of this.records) {
      if (r.tombstone) continue;
      if (r.type === "perfume") {
        const contradicts = strs(obj(r.payload.computed).contradicts).filter((id) => want.has(id));
        if (contradicts.length > 0) perfumes.push({ live: !this.retracted.has(r.seq), contradicts, cites: nums(obj(r.payload.input).cites) });
      } else if (r.type === "dream") {
        for (const c of objs(r.payload.changes)) {
          if (!want.has(String(c.seed_id)) || c.contradiction === undefined) continue;
          changes.push({ op: String(c.op), target: String(c.seed_id), contradicts: nums(c.contradicts), contradiction: num(c.contradiction) });
        }
      }
    }
    const checks: Record<string, { live: boolean; label: string }> = {};
    for (const c of changes) {
      const k = this.checks[String(c.contradiction)];
      if (k?.payload.check === "contradiction") checks[String(c.contradiction)] = { live: true, label: String(k.payload.label) };
    }
    const obsOf: Record<string, AuditObs> = {};
    for (const seq of [...perfumes.flatMap((p) => p.cites), ...changes.flatMap((c) => c.contradicts ?? [])]) {
      const o = this.observations[String(seq)];
      if (o !== undefined) obsOf[String(seq)] = { ref: this.ref(seq), live: this.obsLive(seq), trust: effectiveTrust(o) };
    }
    const out: Record<string, Contradicting> = {};
    for (const id of want) out[id] = auditedContradicting(id, perfumes, changes, checks, obsOf);
    return out;
  }

  /**
   * Every live observation (neither retracted nor purged), seq ascending, as the log recorded it: for recall's
   * observed column (src/recall/README.md). `trust` is the one derived from the channel (`effectiveTrust`);
   * `ref` is the record's citation. Refuses a stale projection, like every query: it may still hold purged text.
   */
  liveObservations(): LiveObservation[] {
    this.fresh();
    const out: LiveObservation[] = [];
    for (const [k, o] of Object.entries(this.observations)) {
      const seq = Number(k);
      if (this.retracted.has(seq) || this.purgedObs.has(seq)) continue;
      const ts = this.records[seq]?.ts ?? "";
      const occ = (o as { occurred_at?: string }).occurred_at;
      out.push({
        seq,
        ts,
        et: eventTime(ts, occ),
        ...(occ !== undefined && occurredAtOk(ts, occ) ? { occurred_at: occ } : {}),
        ref: this.ref(seq),
        channel: o.channel,
        trust: effectiveTrust(o),
        session: o.session,
        content: o.content,
      });
    }
    return out.sort((a, b) => a.seq - b.seq);
  }

  /** Recomputed verdict of every change of every live dream record, next to the stored one. */
  verdicts(): VerdictCheck[] {
    // Each verdict was recomputed at its own dream record, before any purge
    // record that follows it, so an audit replay can report them even when a
    // purge left it stale (verify must not lose verdict_mismatch then).
    if (!this.audit) this.fresh();
    const out: VerdictCheck[] = [];
    for (const info of this.dreams.values()) {
      info.changes.forEach((c, i) => {
        out.push({
          seq: info.seq,
          change_id: c.change_id,
          stored: String(info.raw[i]?.verdict),
          recomputed: info.results[i] ?? { verdict: "rejected" },
          unverifiable: info.unverifiable[i] !== undefined,
          ...(info.unverifiable[i] === undefined ? {} : { unverifiableReason: info.unverifiable[i] }),
        });
      });
    }
    return out;
  }

  /**
   * Seeds each switch made a change take effect on (spec v1 section 11.11, the contradiction metric): for every
   * switch record (op switch, not rollback) with at least one seed it changed, the dream it targets and the
   * seeds, in switch order then dream change order. A listed change that was blocked changed no seed and is not
   * here; a later rollback does not remove an entry (the switch did apply it).
   */
  switchApplied(): { switch: number; dream: number; seeds: string[] }[] {
    this.fresh();
    const out: { switch: number; dream: number; seeds: string[] }[] = [];
    for (const [seq, done] of [...this.undo].sort((a, b) => a[0] - b[0])) {
      const p = this.records[seq]?.payload;
      if (p?.op !== "switch" || done.size === 0) continue;
      out.push({ switch: seq, dream: num(p.target), seeds: [...done.keys()] });
    }
    return out;
  }

  /** The log as the reference purge rules take it. */
  ruleLog(): RuleEntry[] {
    return this.records.map((r) => (r.tombstone ? { seq: r.seq, type: r.type, payload: {}, tombstone: true } : { seq: r.seq, type: r.type, payload: r.payload }));
  }

  // -------------------------------------------------------------------------
  // host side: what a writer computes from the projection before appending

  /** Cascade of a purge of targets over the log so far (spec section 6). */
  purgeCascade(targets: readonly number[]): { cascade: number[] } | { error: "purge.target" } {
    this.fresh();
    return purgeCascade(this.ruleLog(), this.producers(), targets);
  }

  /** What a purge would clear: the preview shown to the user before any purge is written. */
  purgePreview(targets: readonly number[]): { cascade: number[]; seeds: string[] } | { error: "purge.target" } {
    this.fresh();
    return purgePreview(this.ruleLog(), this.producers(), targets);
  }

  /** Trust ceiling of a perfume written next, from the activity the host reports. */
  perfumeCeiling(activity: Activity): Trust {
    this.fresh();
    return perfumeCeiling(this.obsSet, this.nextSeq, activity, this.seedTrust(activity.recalled));
  }

  /** Trust ceiling of a dream record written next, over its read range and base seeds (all active seeds when absent). */
  dreamCeiling(fromSeq: number, toSeq: number, baseSeeds?: readonly string[]): Trust {
    this.fresh();
    const recs = this.rangeRecords(fromSeq, toSeq, false);
    const base = baseSeeds
      ? baseSeeds.map((id) => this.seedMap.get(id)?.nature.trust ?? "model")
      : this.activeSeedTrusts();
    return dreamCeiling(this.obsSet, recs, base);
  }

  /** Host-assigned batch id of the next dream record. */
  nextBatchId(): string {
    this.fresh();
    return `b${this.dreamSeqs.length + 1}`;
  }

  /** Verdicts the writer stores for a dream record appended next. */
  judgeDream(payload: { batch_id: string; model: string; ceiling: Trust; changes: readonly object[] }): ChangeResult[] {
    this.fresh();
    return this.judge(payload as unknown as Obj, this.nextSeq, this.dreamSeqs.length + 1).results;
  }

  /**
   * The next switch for a dream record: accepted changes not yet listed go to
   * applied when they can take effect and to voided otherwise; pending changes
   * are listed only when a valid confirmation is given for them.
   */
  planSwitch(dreamSeq: number, confirmations: readonly { change_id: string; verdict: number }[] = []): SwitchPlan {
    this.fresh();
    const info = this.dreams.get(dreamSeq);
    const plan: SwitchPlan = { applied: [], voided: [] };
    if (!info) return plan;
    const confs = confirmations as unknown as Obj[];
    // Changes take effect in order within one switch: once a change is planned
    // for a seed, a later change of the same batch expects a version that will
    // no longer be current, so it is voided.
    const touched = new Set<string>();
    info.changes.forEach((c, i) => {
      if (info.consumed.has(c.change_id)) return;
      // Listing follows the stored verdict (the first switch lists every accepted
      // change); blocked() voids one whose recomputed verdict disagrees.
      const verdict = info.raw[i]?.verdict;
      // A pending change is listed only with a valid confirmation; once
      // confirmed, it is applied or, when it can no longer take effect
      // (evidence retracted or purged, target moved on), voided (spec section 7).
      if (verdict === "pending") {
        const conf = confs.find((x) => x.change_id === c.change_id);
        if (!conf || !checkConfirmation(this.ctx(), info.batch, c, num(conf.verdict)).ok) return;
      } else if (verdict !== "accepted") return;
      const why = touched.has(c.seed_id) ? "base_version" : this.blocked(info, i, confs);
      (why ? plan.voided : plan.applied).push(c.change_id);
      if (!why) touched.add(c.seed_id);
    });
    return plan;
  }

  /** A rollback of a switch: seeds it changed that have not changed since, and the rest. */
  planRollback(switchSeq: number): SwitchPlan {
    this.fresh();
    const plan: SwitchPlan = { applied: [], voided: [] };
    for (const [id, u] of this.undo.get(switchSeq) ?? []) {
      const ok = this.seedMap.get(id)?.version === u.after && !this.rolledBack.has(`${switchSeq}:${id}`);
      (ok ? plan.applied : plan.voided).push(id);
    }
    return plan;
  }
}

/** Whether retracting t can change a ruleset-1 habit: t is one of its sources or quotes, or its confirming reply. */
function habitRests(b: HabitBasis, t: number): boolean {
  return b.sources.includes(t) || (b.route.kind === "A" ? b.route.quotes.includes(t) : b.route.reply === t);
}

/** The perfume seq k of a seed p<k> an online perfume created; undefined for dream seeds. */
function creatorOf(s: SeedRec): number | undefined {
  const m = /^p(\d+)$/.exec(s.id);
  return m ? Number(m[1]) : undefined;
}

function exportSeed(s: SeedRec): Seed {
  const out: Seed = {
    id: s.id,
    kind: s.kind,
    origin: "acquired",
    content: s.content,
    conditions: s.conditions,
    nature: { valence: "neutral", trust: s.nature.trust, status: s.nature.status },
    realm: s.nature.realm,
    edges: s.edges.map((e) => ({ ...e })),
    version: s.version,
    state: s.active ? "active" : "invalidated",
    ingested_at: s.ingested_at,
  };
  if (s.reinforced > 0) out.reinforced = s.reinforced;
  return out;
}

/** Replay records from seq 0 into a fresh projection. */
export function replay(records: Iterable<ReplayRecord>, opts: AlayaOptions = {}): Alaya {
  const a = new Alaya(opts);
  for (const r of records) a.apply(r);
  return a;
}
