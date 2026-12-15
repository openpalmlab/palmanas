// recall: the only agent-facing read of memory (spec/README.md
// section 3). Pipeline: structural filters, candidate retrieval (BM25 by
// default), activation conditions through evaluateSeed under one budget made
// here for this call, then results that carry realm, trust, status and the
// citations of the log lines behind each seed.
import { ProjectionError } from "../alaya/index.js";
import type { Alaya, ConditionOrder, LiveObservation, Seed, SeedKind, ValidSeed } from "../alaya/index.js";
import {
  ConditionError,
  createRecallBudget,
  evaluateSeed,
  MAX_QUERY_CODE_POINTS,
  parseConditions,
  prepareContext,
} from "../conditions/index.js";
import type { Condition, PreparedContext, RecallBudget, RecallContext, SeedOutcome } from "../conditions/index.js";
import { parseHabit, renderHabit } from "../habit/index.js";
import type { Habit } from "../habit/index.js";
import { habitsColumn, MAX_HABIT_CANDIDATES, v1TraceItems } from "../rules-v1.js";
import { isTimestamp } from "../conditions/parse.js";
import { codePointLength, hasLoneSurrogate, replaceLoneSurrogates, truncateCodePoints } from "../conditions/text.js";
import { manasRank, refSeedId } from "../manas/index.js";
import { othersOf } from "../others/index.js";
import type { OtherItem } from "../others/index.js";
import type { ManasRanked } from "../manas/index.js";
import type { Trust } from "../rules.js";
import { sha256Hex } from "../jcs.js";
import { Bm25Retriever, bm25Rank, byRank } from "./bm25.js";
import { sanitizeQuery } from "./sanitize.js";
import type { SanitizeRule } from "./sanitize.js";
import type { Candidate, Retriever } from "./bm25.js";
import { EmbeddingCache, FusedRetriever, newAllowance, observationKey, vectorFuse } from "./vector.js";
import type { Liveness, Pooled, VectorReport } from "./vector.js";

export type RecallMode = "raw" | "manas" | "audited";
export type Realm = Seed["realm"];
export type Status = Seed["nature"]["status"];

/**
 * Seed kinds the main results may return: in spec v1 (section 11.6) only `naming`. `self` seeds act only through
 * manas (引自果); `habit` seeds appear only in the `habits` column, behind the host's switch; `other`
 * seeds only in the `others` column, behind the host's other switch.
 */
export type RecallKind = Exclude<SeedKind, "self" | "habit" | "other">;

export interface RecallQuery {
  /** Free text. Lone surrogates become U+FFFD; only the first 8192 code points are used. */
  text: string;
  /** Default `["naming"]`. */
  kinds?: readonly RecallKind[];
  realms?: readonly Realm[];
  trusts?: readonly Trust[];
  statuses?: readonly Status[];
  /** `from <= ingested_at < to`, fixed-width UTC timestamps; a missing bound is open. */
  ingested?: { from?: string; to?: string };
  /** Most results to return, 1..256, default 10; the observed column returns at most as many again. */
  limit?: number;
  /**
   * The observed column: live observation records retrieved verbatim (`result.observed`). Default `off`: no
   * observation is read and the result is that of the same query without this field. `also`: seed results and
   * the column; `only`: the column alone (no seed is retrieved or evaluated). Only `trusts` and `ingested`
   * (the record's ts) filter the column.
   */
  observed?: ObservedMode;
  /**
   * Valid time (spec section 12.4), a fixed-width UTC timestamp: "by what is known now, what held at this
   * instant" (D14). The main results become the seeds not withdrawn whose validity segment holds at `as_of`, as that
   * segment's version, each with its `validity`; the observed column keeps observations whose event time is not
   * later than `as_of`. The habits and others columns and manas stay on the current state (D10); conditions keep
   * `now` (D11). Absent: the result is byte-for-byte that of the same query without this field.
   */
  as_of?: string;
}

export type ObservedMode = "off" | "also" | "only";

/**
 * One entry of the observed column: an observation record as the log holds it, never a seed. `status` is always
 * `observed`, never `fact`: the record is what a channel delivered, not something memory established.
 */
export interface ObservedItem {
  /** seq of the observation record. */
  seq: number;
  session: string;
  channel: Trust;
  /** Trust derived from the channel: user only for typed input (spec section 4). */
  trust: Trust;
  /** ts of the record. */
  ts: string;
  /** Only with `as_of`: the record's occurred_at, when it has one (spec section 12.4). */
  occurred_at?: string;
  /** The recorded content, verbatim. */
  content: string;
  /** The record's citation (one entry); it resolves with `resolveCitation`. */
  citations: string[];
  /** Retrieval score (higher is better). */
  score: number;
  status: "observed";
  label: string;
}

/** The condition context without `query`: the query text comes from RecallQuery.text. */
export type RecallRequestContext = Omit<RecallContext, "query">;

export interface RecallOptions {
  /**
   * Default `raw`. `manas` reorders the activated results by agreement with the v1 self beliefs (spec section
   * 11.6, manas@1); `audited` does the same and attaches counter-evidence to every cited belief.
   */
  mode?: RecallMode;
  /** Work-unit limit of this recall's budget, 1..MAX_RECALL_BUDGET (the default). */
  budget?: number;
  /** Candidate retrieval; default BM25. */
  retriever?: Retriever;
  /** Most candidates evaluated, 1..256, default 64. */
  candidates?: number;
  /**
   * Vector retrieval through the host's embedder. When given, the keyword retriever's list and the vector
   * list are fused with RRF (./README.md); when absent, retrieval is the keyword retriever alone.
   */
  embeddings?: EmbeddingCache;
  /**
   * The host-wide habits switch (spec v1 section 11.6), default false: no habit is evaluated, traced or returned.
   * When true, the result has a `habits` column. Set by the host where it creates the recall entry point
   * (`TracedRecall` takes it at construction and refuses it per call); never an agent-facing argument.
   */
  habits?: boolean;
  /**
   * The host-wide others switch (spec v1 section 11.6), default false: no profile is read, traced or returned.
   * When true, the result has an `others` column: profiles of the registered subjects this recall names in its
   * query text or context `entities`. Set by the host where it creates the recall entry point, like `habits`.
   */
  others?: boolean;
  /**
   * Query sanitizing for retrieval (./README.md, spec section 3), default true: a query longer than 200 code
   * points is retrieved by its last question, else its last sentence, else its last 250 code points. Conditions
   * always see the whole query. A host option (`TracedRecall` passes it per call); the MCP tool does not offer it.
   */
  sanitize?: boolean;
}

/** One entry of the `habits` column: cited data, never an instruction (spec sections 10 and 11.6). */
export interface HabitItem {
  seed_id: string;
  version: number;
  /** Citations of the log lines behind the habit (its cause edges). */
  citations: string[];
  /** `renderHabit`: the fixed cited-data format, every value a dream wrote quoted and escaped. */
  rendered: string;
  /** Sources the content cites, and how many are still live and unretracted (section 11.8). */
  strength: { sources: number; live: number };
}

export interface RecallItem {
  seed_id: string;
  version: number;
  kind: RecallKind;
  content: string;
  realm: Realm;
  trust: Trust;
  status: Status;
  /** Citations of the log lines behind the seed (its cause edges); each resolves with `resolveCitation`. */
  citations: string[];
  /** Cause edges beyond the 512 listed in `citations`; absent when zero. */
  reinforced?: number;
  /** Retrieval score (higher is better). */
  score: number;
  /** True exactly when manas or audited moved this item by agreement with self beliefs; always false in raw mode. */
  manas_adjusted: boolean;
  /** Only on adjusted items: the self beliefs that scored, in belief order (at most 8). */
  manas_refs?: ManasRefItem[];
  /** How the agent should read this item: only `status = fact` means the user said it. */
  label: string;
  /**
   * Only with `as_of` (spec section 12.4): the validity segment that holds at `as_of`. `from_ref` / `to_ref` cite the
   * observations whose event time set each end; `basis` is `ingested` when an end is only an ingestion time.
   */
  validity?: ValidSeed["validity"];
}

/** A self belief that moved an item (spec section 11.6). Every citation resolves with `resolveCitation`. */
export interface ManasRefItem {
  /** `<seed_id>@<version>` of the self belief. */
  seed: string;
  /** Citations of the belief's sources. */
  evidence: string[];
  /** Audited mode only: live observations the log already judged to contradict the belief, newest first, at most 8. */
  contradicting?: { ref: string; trust: string }[];
  /** Audited mode only, with an empty `contradicting`: looked, found none in the log. */
  contradicting_note?: "none_found";
}

/** `referenced`: a self belief cited by `manas_refs` (spec section 11.6); never condition-evaluated. */
export type TraceOutcome = "activated" | "hit_not_activated" | "budget_exhausted" | "seed_cap_exceeded" | "conditions_invalid" | "referenced";

export interface TraceItem {
  seed_id: string;
  version: number;
  outcome: TraceOutcome;
  /** Main candidates returned as adjusted items (manas, audited). */
  manas_adjusted?: boolean;
  /** Absent for a main candidate; `belief` for a self belief cited by `manas_refs`; `other` for an others-column profile. */
  role?: "habit" | "belief" | "other";
}

/** What one recall did. `TracedRecall` writes it to the log as a trace record (spec section 3, Trace). */
export interface RecallTrace {
  op: "recall";
  mode: RecallMode;
  retriever: string;
  /**
   * `sanitized` is present only when retrieval used a shorter text than the query (section 3, "Query
   * sanitizing"): the rule and both lengths in code points, never the text.
   */
  query: { repaired: boolean; truncated: boolean; sanitized?: { rule: Exclude<SanitizeRule, "none">; from: number; to: number } };
  /** Returned seed ids, in result (ranking) order. */
  activated: string[];
  /**
   * Every candidate, in evaluation order (tier of content trust and condition author, then condition seq); then,
   * with the habits switch on, the habit candidates (`role: "habit"`); then, in manas and audited mode, one
   * `role: "belief"` item per self belief cited by the returned items; then, with the others switch on, one
   * `role: "other"` item per profile in the `others` column (spec section 11.6, `v1TraceItems`).
   */
  items: TraceItem[];
  budget: { limit: number; spent: number; exhausted: boolean };
  /** Only with `embeddings`: what the vector side did; `status: "unavailable"` means keyword retrieval alone. */
  vector?: Omit<VectorReport, "dropped">;
  /**
   * Only with the observed column on: what it did. Seqs and counts only, never content. Not written to the log:
   * the trace record names seeds only (spec section 3).
   */
  observed?: {
    mode: "also" | "only";
    retriever: string;
    /** Live observations that passed the filters. */
    pool: number;
    /** Retrieved and still live after retrieval, at most `candidates`. */
    candidates: number;
    /** Retrieved but no longer live after retrieval (retracted meanwhile), or beyond `candidates`. */
    dropped: number;
    /** Returned seqs, in result order. */
    returned: number[];
    /** Only with `embeddings`: the vector side of the column (its share of the recall's one allowance). */
    vector?: Omit<VectorReport, "dropped">;
  };
  counts: {
    /** Active seeds that passed the structural filters. */
    pool: number;
    /** Candidates kept from the retriever. */
    candidates: number;
    /** Retriever output dropped: unknown or filtered ids, duplicates, non-finite scores, beyond `candidates`. */
    dropped: number;
    evaluated: number;
    activated: number;
    hit_not_activated: number;
    budget_exhausted: number;
    seed_cap_exceeded: number;
    conditions_invalid: number;
    /** Activated candidates returned (the first `limit` by ranking). */
    returned: number;
  };
}

export interface RecallResult {
  items: RecallItem[];
  /** Only with the host's habits switch on: at most 8 activated habits, in evaluation order. */
  habits?: HabitItem[];
  /** Only with the host's others switch on: profiles of the subjects this recall names, at most 4 each and 8 in all. */
  others?: OtherItem[];
  /** Only with `observed` `also` or `only`: live observation records, at most `limit`, by retrieval rank. */
  observed?: ObservedItem[];
  trace: RecallTrace;
}

export type RecallErrorCode = "bad_query" | "bad_options" | "bad_context" | "not_implemented";

export class RecallError extends Error {
  constructor(
    readonly code: RecallErrorCode,
    readonly path: string,
    message?: string,
  ) {
    super(message ?? `${code} at ${path || "/"}`);
    this.name = "RecallError";
  }
}

const MAX_ITEMS = 256;
const KINDS = new Set<string>(["naming"]);
const REALMS = new Set<string>(["observed", "imagined", "interpreted"]);
const TRUSTS = new Set<string>(["user", "tool", "file", "web", "model"]);
const STATUSES = new Set<string>(["fact", "hypothesis"]);
const QUERY_FIELDS = new Set(["text", "kinds", "realms", "trusts", "statuses", "ingested", "limit", "observed", "as_of"]);
const OPTION_FIELDS = new Set(["mode", "budget", "retriever", "candidates", "embeddings", "habits", "others", "sanitize"]);
const CONTEXT_FIELDS = new Set(["ns", "session_tags", "task_type", "now", "entities"]);

function plainObject(v: unknown, code: RecallErrorCode, path: string, fields: ReadonlySet<string>): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new RecallError(code, path, `${path || "/"} must be an object`);
  const proto = Object.getPrototypeOf(v) as unknown;
  if (proto !== Object.prototype && proto !== null) throw new RecallError(code, path, `${path || "/"} must be a plain object`);
  if (Object.getOwnPropertySymbols(v).length > 0) throw new RecallError(code, path, "symbol keys are not allowed");
  // Neither the message nor the path holds the unknown key (it may be a secret pasted as a field name).
  for (const k of Object.getOwnPropertyNames(v)) if (!fields.has(k)) throw new RecallError(code, `${path}/<unknown>`, `unknown field in ${path || "/"} (the key is not shown); the fields are ${[...fields].join(", ")}`);
  return v as Record<string, unknown>;
}

function enumSet(v: unknown, allowed: ReadonlySet<string>, path: string): ReadonlySet<string> | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) throw new RecallError("bad_query", path, `${path} must be an array`);
  for (let i = 0; i < v.length; i++) {
    const x: unknown = v[i];
    if (typeof x !== "string" || !allowed.has(x)) {
      const self = path === "/kinds" && x === "self";
      const habit = path === "/kinds" && x === "habit";
      const other = path === "/kinds" && x === "other";
      const why = self
        ? "self seeds act only through manas, not raw recall"
        : habit
          ? "habit seeds appear only in the habits column, behind the host's switch"
          : other
            ? "other seeds appear only in the others column, behind the host's switch"
            : `unsupported value at ${path}/${i}`;
      throw new RecallError("bad_query", `${path}/${i}`, why);
    }
  }
  return new Set(v as string[]);
}

function int(v: unknown, dflt: number, max: number, code: RecallErrorCode, path: string): number {
  if (v === undefined) return dflt;
  if (!Number.isSafeInteger(v) || (v as number) < 1 || (v as number) > max) throw new RecallError(code, path, `${path} must be an integer in 1..${max}`);
  return v as number;
}

function timestamp(v: unknown, path: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !isTimestamp(v)) throw new RecallError("bad_query", path, `${path} must be a YYYY-MM-DDTHH:MM:SS.sssZ timestamp`);
  return v;
}

function observedLabel(channel: Trust, trust: Trust): string {
  return `observed: the log recorded this verbatim (channel ${channel}, source trust ${trust}); not established as fact`;
}

function label(s: Seed): string {
  if (s.nature.status === "fact") return "fact: the user's own words, as observed";
  return `hypothesis: memory says this (source trust ${s.nature.trust}, realm ${s.realm}); not established as fact`;
}

/**
 * Recall over a projection. Every candidate is evaluated with `evaluateSeed`
 * against one budget created for this call, in tier and condition-seq order; a seed whose
 * conditions do not hold, whose conditions do not parse, that hit the per-seed
 * cap, or that the budget did not reach is never returned. Results are the
 * first `limit` activated candidates by ranking. Throws `RecallError` on a
 * malformed query, options or context (a missing context included), and
 * `ProjectionError` when the projection is stale, also when a purge lands
 * while the retriever runs.
 */
export async function recall(alaya: Alaya, query: RecallQuery, ctx: RecallRequestContext, opts: RecallOptions = {}): Promise<RecallResult> {
  return (await runRecall(alaya, query, ctx, opts)).result;
}

/** A recall plus what its trace record needs: the repaired, truncated query text and the validated context. */
export interface RecallRun {
  result: RecallResult;
  /** The query text conditions saw: lone surrogates replaced, cut to 8192 code points. */
  text: string;
  context: Readonly<RecallRequestContext>;
  /** The observed column's mode (part of the trace record's recall request when not `off`). */
  observed: ObservedMode;
  /** `as_of` when given (part of the trace record's recall request then, spec section 12.4). */
  asOf?: string;
}

/**
 * `recall`, also returning the query text and context it used. Internal: not exported from the package.
 * `refresh`, when given, brings the projection up to the log after the seed retrieval and the observed column's
 * retrieval each complete, and before every embedder send inside them (TracedRecall syncs it to the writer), so
 * records the host wrote meanwhile are seen: a retract drops its seed or observation (not sent afterwards, not
 * returned), a purge makes the projection stale (the recall throws before any later send).
 */
export async function runRecall(alaya: Alaya, query: RecallQuery, ctx: RecallRequestContext, opts: RecallOptions = {}, refresh?: () => void): Promise<RecallRun> {
  const o = plainObject(opts, "bad_options", "", OPTION_FIELDS);
  const mode = o.mode ?? "raw";
  if (mode !== "raw" && mode !== "manas" && mode !== "audited") throw new RecallError("bad_options", "/mode", "mode must be raw, manas or audited");
  const r = o.retriever ?? new Bm25Retriever();
  if (typeof r !== "object" || r === null || typeof (r as Retriever).retrieve !== "function" || typeof (r as Retriever).name !== "string") {
    throw new RecallError("bad_options", "/retriever", "retriever must have a name and a retrieve function");
  }
  const embeddings = o.embeddings;
  if (embeddings !== undefined && !(embeddings instanceof EmbeddingCache)) throw new RecallError("bad_options", "/embeddings", "embeddings must be an EmbeddingCache");
  // Fusion reads the evaluation tier: tier 0 keyword hits are kept, and seeds are embedded tier by tier.
  const fused = embeddings === undefined ? undefined : new FusedRetriever(r as Retriever, embeddings, tierOf);
  const retriever = fused ?? (r as Retriever);
  const candidateLimit = int(o.candidates, 64, MAX_ITEMS, "bad_options", "/candidates");
  if (o.habits !== undefined && typeof o.habits !== "boolean") throw new RecallError("bad_options", "/habits", "habits must be a boolean");
  const habitsOn = o.habits === true;
  if (o.others !== undefined && typeof o.others !== "boolean") throw new RecallError("bad_options", "/others", "others must be a boolean");
  const othersOn = o.others === true;
  if (o.sanitize !== undefined && typeof o.sanitize !== "boolean") throw new RecallError("bad_options", "/sanitize", "sanitize must be a boolean");
  const sanitizeOn = o.sanitize !== false;
  // createRecallBudget validates the limit (1..MAX_RECALL_BUDGET); checked before any work.
  let budgetLimit: number | undefined;
  if (o.budget !== undefined) {
    budgetLimit = o.budget as number;
    try {
      createRecallBudget(budgetLimit);
    } catch {
      throw new RecallError("bad_options", "/budget", "budget must be an integer in 1..MAX_RECALL_BUDGET");
    }
  }

  const q = plainObject(query, "bad_query", "", QUERY_FIELDS);
  if (typeof q.text !== "string") throw new RecallError("bad_query", "/text", "/text must be a string");
  const kinds = enumSet(q.kinds, KINDS, "/kinds") ?? new Set(["naming"]);
  const realms = enumSet(q.realms, REALMS, "/realms");
  const trusts = enumSet(q.trusts, TRUSTS, "/trusts");
  const statuses = enumSet(q.statuses, STATUSES, "/statuses");
  let from: string | undefined;
  let to: string | undefined;
  if (q.ingested !== undefined) {
    const w = plainObject(q.ingested, "bad_query", "/ingested", new Set(["from", "to"]));
    from = timestamp(w.from, "/ingested/from");
    to = timestamp(w.to, "/ingested/to");
  }
  const limit = int(q.limit, 10, MAX_ITEMS, "bad_query", "/limit");
  const observedMode = (q.observed === undefined ? "off" : q.observed) as ObservedMode;
  if (observedMode !== "off" && observedMode !== "also" && observedMode !== "only") throw new RecallError("bad_query", "/observed", "observed must be off, also or only");
  const withObserved = observedMode !== "off";
  const seedsOff = observedMode === "only";
  const asOf = timestamp(q.as_of, "/as_of");

  // Item 57: lone surrogates in the query become U+FFFD before anything else; then the 8192-code-point cut.
  const repaired = hasLoneSurrogate(q.text);
  const fixed = replaceLoneSurrogates(q.text);
  const truncated = codePointLength(fixed) > MAX_QUERY_CODE_POINTS;
  const text = truncateCodePoints(fixed, MAX_QUERY_CODE_POINTS);
  // Retrieval (BM25, vectors, the observed column) uses the sanitized text; conditions, the others column and the
  // trace request keep the whole query, so sanitizing never changes what a condition sees.
  const sanitized = sanitizeOn ? sanitizeQuery(text) : { text, rule: "none" as const };
  const retrievalText = sanitized.text;

  // A missing context is an error, never an empty one: `not` atoms over absent fields would be true.
  if (typeof ctx === "object" && ctx !== null && Object.prototype.hasOwnProperty.call(ctx, "query")) {
    throw new RecallError("bad_context", "/query", "the query text goes in RecallQuery.text, not in the context");
  }
  const context = plainObject(ctx, "bad_context", "", CONTEXT_FIELDS);
  let prepared;
  try {
    prepared = prepareContext({ ...context, query: text });
  } catch (e) {
    if (e instanceof ConditionError) throw new RecallError("bad_context", e.path, `bad recall context: ${e.message}`);
    throw e;
  }

  // With `as_of` (spec section 12.4) the pool is the seeds holding at that instant, each as its segment's version;
  // `valid` keeps each one's segment and condition order for the latest snapshot. Without it, nothing changes.
  let valid = new Map<string, ValidSeed>();
  const pick = (): Seed[] => {
    if (asOf === undefined) return alaya.seeds();
    valid = new Map(alaya.validAt(asOf).map((v) => [v.seed.id, v]));
    return [...valid.values()].map((v) => v.seed);
  };
  const snapshot = (): Seed[] => {
    // Throws ProjectionError when a purge has left the projection stale.
    if (alaya.isStale) throw new ProjectionError(alaya.nextSeq - 1, "projection is stale after a purge; replay the log before recall");
    if (seedsOff) return [];
    return pick()
      .filter(
        (s) =>
          s.state === "active" &&
          kinds.has(s.kind) &&
          (realms?.has(s.realm) ?? true) &&
          (trusts?.has(s.nature.trust) ?? true) &&
          (statuses?.has(s.nature.status) ?? true) &&
          (from === undefined || s.ingested_at >= from) &&
          (to === undefined || s.ingested_at < to),
      );
  };
  // The retriever gets copies of one snapshot: it cannot rewrite the content or conditions recall evaluates.
  // The vector cache is brought in line with the projection before and after retrieval (also when retrieval
  // throws): a vector of a seed updated, invalidated or purged meanwhile does not stay (stale: all are dropped).
  embeddings?.sync(alaya);
  const shown = snapshot();
  // With `refresh`, the observed column keeps to the records the projection had now: catching up drops, never adds.
  const horizon = refresh === undefined ? Infinity : alaya.nextSeq;
  // After a wait: apply what the host wrote meanwhile (with `refresh`), then drop vectors the projection no longer backs.
  const caughtUp = (): void => {
    if (refresh === undefined) return;
    refresh();
    embeddings?.sync(alaya);
  };
  const observedSnapshot = (): LiveObservation[] =>
    alaya
      .liveObservations()
      .filter((o) => o.seq < horizon && (trusts?.has(o.trust) ?? true) && (from === undefined || o.ts >= from) && (to === undefined || o.ts < to) && (asOf === undefined || o.et <= asOf));
  // Before every embedder send inside retrieval: catch up as after a wait, then the fresh-snapshot rule below (a
  // stale projection throws), so a record purged or retracted during an earlier wait is never sent. The cache
  // sync and the snapshot are redone only when the projection moved: a send costs no full sync otherwise.
  let liveAt = -1;
  let liveIds = new Set<string>();
  const live: Liveness = () => {
    refresh?.();
    if (alaya.isStale || alaya.nextSeq !== liveAt) {
      if (refresh !== undefined) embeddings?.sync(alaya);
      liveIds = new Set([...snapshot().map((s) => s.id), ...(withObserved ? observedSnapshot().map((o) => observationKey(o.seq)) : [])]);
      liveAt = alaya.nextSeq;
    }
    return (id) => liveIds.has(id);
  };
  if (fused !== undefined) fused.live = live;
  let proposed;
  try {
    // With `observed: only` no seed is retrieved: the retriever is not called.
    proposed = seedsOff ? [] : await retriever.retrieve({ query: retrievalText, seeds: structuredClone(shown), limit: candidateLimit });
  } finally {
    embeddings?.sync(alaya);
  }
  caughtUp();
  // The observed column's retrieval, also before the fresh snapshots below: BM25 over the live observations,
  // fused with their vectors when `embeddings` is given (cache keys `#<seq>`; it spends what the seed side left of
  // the recall's one allowance).
  let observedShown = 0;
  let observedProposed: Candidate[] = [];
  let observedVector: Omit<VectorReport, "dropped"> | undefined;
  if (withObserved) {
    const docs = observedSnapshot();
    observedShown = docs.length;
    const kw = bm25Rank(retrievalText, docs.map((o) => ({ id: observationKey(o.seq), content: o.content })), candidateLimit);
    if (embeddings === undefined) observedProposed = kw;
    else {
      const pool: Pooled[] = docs.map((o) => ({ id: observationKey(o.seq), version: 1, content: o.content, digest: sha256Hex(o.content), tier: TIER[o.trust] }));
      try {
        // One allowance per recall: what the seed side left (all of it with `only`, where it sends nothing).
        const v = await vectorFuse(embeddings, retrievalText, pool, kw, candidateLimit, seedsOff ? newAllowance() : (fused?.allowance ?? newAllowance()), live);
        observedProposed = v.list;
        observedVector = v.report;
      } finally {
        embeddings.sync(alaya);
      }
      caughtUp();
    }
  }
  // The awaits above are the only ones in the pipeline. The log may have moved on meanwhile: a purge makes the
  // projection stale (throw), a retract or reinforcement changes seeds and observations. Everything below reads
  // fresh snapshots, so no purged, retracted or filtered-out seed or observation is evaluated or returned.
  // With `refresh`, also no seed the retriever was not shown: catching up drops, never adds.
  const shownIds = refresh === undefined ? undefined : new Set(shown.map((s) => s.id));
  const pool = snapshot().filter((s) => shownIds?.has(s.id) ?? true);
  const liveObserved = withObserved ? new Map(observedSnapshot().map((o) => [observationKey(o.seq), o])) : undefined;
  const byId = new Map(pool.map((s) => [s.id, s]));
  if (!Array.isArray(proposed)) throw new RecallError("bad_options", "/retriever", "retriever must return an array");
  const seen = new Set<string>();
  const kept: Candidate[] = [];
  // With vectors, the keyword output the fused retriever dropped counts here too.
  let dropped = fused?.report.dropped ?? 0;
  for (const c of proposed as readonly unknown[]) {
    const id = typeof c === "object" && c !== null ? (c as Candidate).seed_id : undefined;
    const score = typeof c === "object" && c !== null ? (c as Candidate).score : undefined;
    if (typeof id !== "string" || !byId.has(id) || seen.has(id) || typeof score !== "number" || !Number.isFinite(score)) {
      dropped++;
      continue;
    }
    seen.add(id);
    kept.push({ seed_id: id, score });
  }
  kept.sort(byRank);
  dropped += Math.max(0, kept.length - candidateLimit);
  const candidates = kept.slice(0, candidateLimit);

  // Evaluation order (spec section 3): tier, then the seq of the record that last set the seed's
  // current conditions (the perfume that created it, or the switch or rollback that last applied a change to it),
  // then the position within that record (the change's place in the dream). A later dream that updates an old seed therefore moves it
  // behind every seed whose conditions were set before that update. The tier is the lower of the content's
  // projected trust tier and the tier of whoever wrote the seed's activation conditions (see conditionAuthorTier).
  // Neither the order nor the tier reads anything the writer declares or anything retrieval ranking can be pushed
  // by. Every candidate is evaluated; the returned ranking does not depend on this order.
  // With `as_of`, the order is that of the record that last set the segment version's conditions (spec section 12.4).
  const set = new Map(candidates.map((c) => [c.seed_id, asOf === undefined ? alaya.conditionOrder(c.seed_id) : valid.get(c.seed_id)?.cond]));
  const order = [...candidates]
    .map((c) => byId.get(c.seed_id) as Seed)
    .sort((x, y) => tierOf(x) - tierOf(y) || compareConditionOrder(set.get(x.id), set.get(y.id)) || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));

  // One budget per recall, never shared, never supplied by the caller.
  const budget = createRecallBudget(budgetLimit);
  const items: TraceItem[] = [];
  const active = new Set<string>();
  for (const s of order) {
    let conds: readonly Condition[] | undefined;
    try {
      conds = parseConditions(s.conditions);
    } catch (e) {
      if (!(e instanceof ConditionError)) throw e;
    }
    // Fail closed: conditions that do not parse never activate (and cost no budget).
    const outcome: TraceOutcome = conds === undefined ? "conditions_invalid" : toOutcome(evaluateSeed(conds, prepared, budget));
    items.push({ seed_id: s.id, version: s.version, outcome });
    if (outcome === "activated") active.add(s.id);
  }
  // Spec section 11.6: manas and audited reorder the activated list, before the cut to `limit`, by agreement with
  // the v1 self beliefs (stable: unadjusted results keep the raw order among themselves); raw keeps the ranking.
  // No mode changes any field of a seed: only the order and the manas fields differ.
  const ranked = candidates.filter((c) => active.has(c.seed_id));
  const scoreOf = new Map(ranked.map((c) => [c.seed_id, c.score]));
  const reordered: ManasRanked[] =
    mode === "raw"
      ? ranked.map((c) => ({ seed_id: c.seed_id, score: 0, manas_adjusted: false, manas_refs: [] }))
      : manasRank(alaya, ranked.map((c) => ({ seed_id: c.seed_id, content: (byId.get(c.seed_id) as Seed).content })));
  const returned = reordered.slice(0, limit);
  const audit = mode === "audited" ? alaya.contradictingEvidence([...new Set(returned.flatMap((m) => m.manas_refs.map((r) => refSeedId(r.seed))))]) : undefined;
  const results: RecallItem[] = returned
    .map((m) => {
      const s = byId.get(m.seed_id) as Seed;
      const refs = m.manas_refs.map((r): ManasRefItem => ({ seed: r.seed, evidence: [...r.evidence], ...structuredClone(audit?.[refSeedId(r.seed)] ?? {}) }));
      return {
        seed_id: s.id,
        version: s.version,
        kind: s.kind as RecallKind,
        content: s.content,
        realm: s.realm,
        trust: s.nature.trust,
        status: s.nature.status,
        citations: s.edges.map((e) => e.ref),
        ...(s.reinforced !== undefined ? { reinforced: s.reinforced } : {}),
        score: scoreOf.get(m.seed_id) as number,
        manas_adjusted: m.manas_adjusted,
        ...(m.manas_adjusted ? { manas_refs: refs } : {}),
        label: label(s),
        ...(asOf === undefined ? {} : { validity: structuredClone((valid.get(s.id) as ValidSeed).validity) }),
      };
    });
  const adjusted = new Set(results.filter((r) => r.manas_adjusted).map((r) => r.seed_id));
  const main = items.map((i): TraceItem => (adjusted.has(i.seed_id) ? { ...i, manas_adjusted: true } : i));
  const cited = results.flatMap((r) => (r.manas_refs ?? []).map((x) => x.seed));

  // spec v1 (section 11.6): the habits column, only with the host's switch on. Its candidates are evaluated after
  // every main candidate, on the rest of the same budget, so habits cannot crowd out main results; the main
  // results, their manas / audited order and fields are computed above and do not depend on it.
  // With `observed: only` no seed is evaluated, habit seeds included: the habits and others columns are off.
  const column = habitsOn && !seedsOff ? habitsOf(alaya, prepared, budget) : undefined;
  // spec v1 (section 11.6): the others column, only with the host's other switch on, after everything above: it is
  // never ranked, evaluates no condition and spends no budget, so the main results are those of the same request
  // without it. Every returned profile is traced once with `role: "other"`, `outcome: "referenced"`.
  const others = othersOn && !seedsOff ? othersOf(alaya, prepared) : undefined;
  // The observed column: retrieved observations still live now, by rank, cut to `candidates` then `limit`.
  // It evaluates no condition and spends no budget, and adds no trace item: the trace record names seeds only.
  let observedDropped = 0;
  const observedKept: Candidate[] = [];
  if (liveObserved !== undefined) {
    const seenObs = new Set<string>();
    for (const c of observedProposed) {
      if (!liveObserved.has(c.seed_id) || seenObs.has(c.seed_id)) {
        observedDropped++;
        continue;
      }
      seenObs.add(c.seed_id);
      observedKept.push(c);
    }
    observedKept.sort(byRank);
    observedDropped += Math.max(0, observedKept.length - candidateLimit);
    observedKept.splice(candidateLimit);
  }
  const observed: ObservedItem[] | undefined =
    liveObserved === undefined
      ? undefined
      : observedKept.slice(0, limit).map((c) => {
          const o = liveObserved.get(c.seed_id) as LiveObservation;
          const occurred = asOf !== undefined && o.occurred_at !== undefined ? { occurred_at: o.occurred_at } : {};
          return { seq: o.seq, session: o.session, channel: o.channel, trust: o.trust, ts: o.ts, ...occurred, content: o.content, citations: [o.ref], score: c.score, status: "observed", label: observedLabel(o.channel, o.trust) };
        });
  const traceItems = v1TraceItems({ main, habits: column?.trace ?? [], cited, others: others ?? [] }) as TraceItem[];

  const count = (x: TraceOutcome) => items.filter((i) => i.outcome === x).length;
  const result: RecallResult = {
    items: results,
    ...(column === undefined ? {} : { habits: column.returned }),
    ...(others === undefined ? {} : { others }),
    ...(observed === undefined ? {} : { observed }),
    trace: {
      op: "recall",
      mode,
      retriever: retriever.name,
      query: { repaired, truncated, ...(sanitized.rule === "none" ? {} : { sanitized: { rule: sanitized.rule, from: codePointLength(text), to: codePointLength(retrievalText) } }) },
      activated: results.map((r) => r.seed_id),
      items: traceItems,
      budget: { limit: budget.limit, spent: budget.spent, exhausted: budget.exhausted },
      ...(fused === undefined ? {} : { vector: { status: fused.report.status, sent: fused.report.sent, pending: fused.report.pending, unembeddable: fused.report.unembeddable, errors: fused.report.errors, ...(fused.report.evicted === undefined ? {} : { evicted: fused.report.evicted }) } }),
      ...(observed === undefined || observedMode === "off"
        ? {}
        : {
            observed: {
              mode: observedMode,
              retriever: embeddings === undefined ? "bm25@1" : `rrf@2(bm25@1,vector:${embeddings.embedder.name})`,
              pool: observedShown,
              candidates: observedKept.length,
              dropped: observedDropped,
              returned: observed.map((o) => o.seq),
              ...(observedVector === undefined ? {} : { vector: observedVector }),
            },
          }),
      counts: {
        pool: shown.length,
        candidates: candidates.length,
        dropped,
        evaluated: items.length,
        activated: count("activated"),
        hit_not_activated: count("hit_not_activated"),
        budget_exhausted: count("budget_exhausted"),
        seed_cap_exceeded: count("seed_cap_exceeded"),
        conditions_invalid: count("conditions_invalid"),
        returned: results.length,
      },
    },
  };
  return { result, text, context: context as RecallRequestContext, observed: observedMode, ...(asOf === undefined ? {} : { asOf }) };
}

/**
 * The habits column (spec v1 section 11.6, `habitsColumn`): active habit seeds that pass the section 10 template
 * and still stand (section 11.8), the first MAX_HABIT_CANDIDATES in section 3 evaluation order, each evaluated on
 * the recall's budget. Every candidate is traced with `role: "habit"`; at most MAX_HABITS_RETURNED activated ones
 * are returned, in evaluation order, as cited data.
 */
function habitsOf(alaya: Alaya, prepared: PreparedContext, budget: RecallBudget): { returned: HabitItem[]; trace: TraceItem[] } {
  const parsed = new Map<string, Habit>();
  for (const s of alaya.seeds()) {
    if (s.kind !== "habit" || s.state !== "active" || alaya.habitStrength(s.id)?.stands !== true) continue;
    try {
      parsed.set(s.id, parseHabit(s.content));
    } catch {
      // Fails the template: never a candidate (a switch does not apply such a change; fail closed all the same).
    }
  }
  const byId = new Map(alaya.seeds().map((s) => [s.id, s]));
  const order = [...parsed.keys()]
    .map((id) => byId.get(id) as Seed)
    .sort((x, y) => tierOf(x) - tierOf(y) || compareConditionOrder(alaya.conditionOrder(x.id), alaya.conditionOrder(y.id)) || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))
    .slice(0, MAX_HABIT_CANDIDATES);
  const evaluated = order.map((s) => {
    let conds: readonly Condition[] | undefined;
    try {
      conds = parseConditions(s.conditions);
    } catch (e) {
      if (!(e instanceof ConditionError)) throw e;
    }
    const outcome: TraceOutcome = conds === undefined ? "conditions_invalid" : toOutcome(evaluateSeed(conds, prepared, budget));
    return { seed_id: s.id, version: s.version, active: true, stands: true, outcome };
  });
  const col = habitsColumn(evaluated);
  return {
    returned: col.returned.map(({ seed_id }) => {
      const s = byId.get(seed_id) as Seed;
      const st = alaya.habitStrength(seed_id) ?? { sources: 0, live: 0 };
      return {
        seed_id,
        version: s.version,
        citations: s.edges.map((e) => e.ref),
        rendered: renderHabit(parsed.get(seed_id) as Habit),
        strength: { sources: st.sources, live: st.live },
      };
    }),
    trace: evaluated.map((e) => ({ seed_id: e.seed_id, version: e.version, outcome: e.outcome, role: "habit" as const })),
  };
}

/** Content tiers: user, then the other non-model sources, then model. Larger is evaluated later. */
const TIER: Record<Trust, number> = { user: 0, tool: 1, file: 1, web: 1, model: 2 };
const LOWEST = 2;

/**
 * Tier of the author of a seed's current activation conditions (spec section 3). A seed without conditions
 * has no condition author and keeps its content tier. In the log format the only record that can set a
 * seed's conditions is a dream change (create or update): a perfume input has no conditions field
 * (spec/perfume-input.schema.json) and a perfume always creates `conditions: []`; a rollback restores
 * conditions an earlier record set. So non-empty conditions were written or last changed by a dream, or
 * their author cannot be derived; both are the lowest tier. When the log gains a user- or host-authored
 * condition record, the projection has to expose that author before it may lift a seed out of this tier.
 */
function conditionAuthorTier(s: Seed): number {
  return s.conditions.length === 0 ? 0 : LOWEST;
}

/** Evaluation tier: the lower trust (larger number) of the content tier and the condition-author tier. */
function tierOf(s: Seed): number {
  return Math.max(TIER[s.nature.trust] ?? LOWEST, conditionAuthorTier(s));
}

/** Condition seq ascending, then position within that record; a seed the projection does not know goes last in its tier. */
function compareConditionOrder(a: ConditionOrder | undefined, b: ConditionOrder | undefined): number {
  if (a === undefined || b === undefined) return (a === undefined ? 1 : 0) - (b === undefined ? 1 : 0);
  return a.seq - b.seq || a.index - b.index;
}

function toOutcome(o: SeedOutcome): TraceOutcome {
  if (o === "active") return "activated";
  if (o === "inactive") return "hit_not_activated";
  return o;
}
