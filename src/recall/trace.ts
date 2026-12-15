// Writing recall traces to the log (spec/README.md section 3,
// "Trace"). Every recall through TracedRecall leaves a trace record with ids,
// versions and outcomes only, plus a salted digest of the request; per namespace
// at most TRACE_RATE_LIMIT one-recall records are written per TRACE_RATE_WINDOW_MS,
// and the rest are merged into one coalesced count record, so traces cannot be
// used to flood the log.
import { ProjectionError, toReplayRecord } from "../alaya/index.js";
import type { Alaya, ReplayRecord } from "../alaya/index.js";
import type { Json } from "../jcs.js";
import type { LiveEntry, LogWriter, TraceItem as LogTraceItem, TracePayload } from "../log/index.js";
import { RecallError, runRecall } from "./recall.js";
import type { ObservedMode, RecallMode, RecallOptions, RecallQuery, RecallRequestContext, RecallResult, TraceItem as RecallTraceItem } from "./recall.js";

/** One-recall trace records a namespace may get within one window (spec section 3). */
export const TRACE_RATE_LIMIT = 60;
/** Length of the rate-limit window, ms of record `ts`. */
export const TRACE_RATE_WINDOW_MS = 60_000;
/** Items one coalesced record lists (the schema's items limit); later occurrences are only counted. */
export const MAX_COALESCED_ITEMS = 256;

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * The recall request whose salted hash is a trace's `query_digest` (spec section 3): the mode, the query text
 * the conditions saw (lone surrogates replaced, cut to 8192 code points), the session tags and entities ([]
 * when absent), the task type when given, the observed column's mode when it is not `off` and `as_of` when given. Not `ns` (the record's namespace) and not `now` (the record's ts).
 */
export function traceRequest(mode: RecallMode, text: string, ctx: Readonly<RecallRequestContext>, observed: ObservedMode = "off", asOf?: string): Json {
  const out: { [k: string]: Json } = { mode, query: text, session_tags: [...(ctx.session_tags ?? [])], entities: [...(ctx.entities ?? [])] };
  if (ctx.task_type !== undefined) out.task_type = ctx.task_type;
  // The observed column is part of the request only when it is on, so every earlier request digests as before.
  if (observed !== "off") out.observed = observed;
  // spec section 12.4: as_of joins the request only when given.
  if (asOf !== undefined) out.as_of = asOf;
  return out;
}

/**
 * The projection a coalesced record is filtered against (an `Alaya` is one). Before each coalesced record is
 * written it is brought up to the writer's last record, after checking it is a projection of that log, and it
 * is refused when a purge has made it stale.
 */
export interface TraceProjection {
  readonly nextSeq: number;
  readonly lastRef: string | undefined;
  readonly isStale: boolean;
  apply(r: ReplayRecord): void;
  seed(id: string): { readonly version: number } | undefined;
}

/** What the rate limit did for one trace: the coalesced record it wrote first (or null), and whether to write the trace itself. */
export interface TraceDecision {
  flush: LiveEntry | null;
  write: boolean;
}

/**
 * Whether a held item may still be named: the projection has the seed at that version or later. A purge since
 * the item was held removed its seed from every replay, and a record written after the purge must not name it
 * (spec section 6). The one check for every coalesced record.
 */
export function heldItemLive(live: Pick<TraceProjection, "seed">, it: LogTraceItem): boolean {
  const s = live.seed(it.seed_id);
  return s !== undefined && it.version <= s.version;
}

/**
 * Apply to the projection every record of the writer's log it has not seen, after checking it is a projection
 * of this log: its last applied record must be the writer's record at the same seq (same citation, which
 * carries the namespace, position and payload commit).
 */
function syncProjection(writer: LogWriter, alaya: TraceProjection): void {
  const log = writer.log();
  const n = alaya.nextSeq;
  const last = n > 0 ? log[n - 1] : undefined;
  if (n > log.length || (n > 0 && (last === undefined || alaya.lastRef !== toReplayRecord(last).ref))) {
    throw new RangeError(`the projection is not a projection of this writer's log (namespace ${writer.ns})`);
  }
  for (let s = n; s < log.length; s++) alaya.apply(toReplayRecord(log[s] as (typeof log)[number]));
}

interface Pending {
  count: number;
  from_ts: string;
  to_ts: string;
  /** Earliest clock reading (ms) of a held trace: the batch is due one window after it. */
  since: number;
  items: Map<string, LogTraceItem & { count: number }>;
  dropped: number;
}

/**
 * The per-namespace rate limit (spec section 3), bound to the namespace's single writer. A held batch is due one
 * window after the earliest clock reading among its traces. Its coalesced record is written only by `drain`
 * (or `offer`, which calls it): the projection is synced to the writer's log and checked first, items are
 * filtered by `heldItemLive`, and the batch is cleared only after the writer's append returns, so a refused
 * projection or a failed write keeps the held traces.
 */
export class TraceCoalescer {
  readonly #writer: LogWriter;
  #pending: Pending | null = null;

  constructor(writer: LogWriter) {
    this.#writer = writer;
  }

  /** Traces merged and not yet written. */
  get held(): number {
    return this.#pending?.count ?? 0;
  }

  /** True when held traces are due: the clock reading is at least one window after the earliest held one. */
  due(clock: number): boolean {
    return this.#pending !== null && clock - this.#pending.since >= TRACE_RATE_WINDOW_MS;
  }

  /**
   * One step for a trace at `ts` (clock reading `clock`), given how many one-recall trace records the log has
   * with ts after `clock` minus the window: a due batch is written first, at `ts` (see `drain`; if that throws,
   * the batch is kept and this trace is neither held nor to be written), then this trace is either to be written
   * by the caller (`write`) or held.
   */
  offer(ts: string, items: readonly LogTraceItem[], recent: number, clock: number, alaya: TraceProjection): TraceDecision {
    const flush = this.due(clock) ? this.drain(alaya, new Date(ts)) : null;
    if (recent < TRACE_RATE_LIMIT) return { flush, write: true };
    this.#hold(ts, clock, items);
    return { flush, write: false };
  }

  /**
   * Write the held traces as one coalesced record at `at` (null when none are held), then clear them. The
   * projection is synced to the writer's log first: one of another log is refused, and so is one a purge made
   * stale, even when no held item names a seed; seeds it no longer has are left out of the items.
   */
  drain(alaya: TraceProjection, at: Date): LiveEntry | null {
    if (this.#pending === null) return null;
    syncProjection(this.#writer, alaya);
    if (alaya.isStale) throw new ProjectionError(alaya.nextSeq - 1, "projection is stale after a purge; replay the log from scratch");
    const e = this.#writer.appendTrace(this.#peek(alaya), undefined, at);
    this.#pending = null;
    syncProjection(this.#writer, alaya);
    return e;
  }

  /** Merge one trace (record time `ts`, clock reading `clock`). from_ts / to_ts are the earliest / latest ts. */
  #hold(ts: string, clock: number, items: readonly LogTraceItem[]): void {
    const p = (this.#pending ??= { count: 0, from_ts: ts, to_ts: ts, since: clock, items: new Map(), dropped: 0 });
    p.count += 1;
    if (ts < p.from_ts) p.from_ts = ts;
    if (ts > p.to_ts) p.to_ts = ts;
    if (clock < p.since) p.since = clock;
    for (const it of items) {
      // Spec section 11.6: distinct (seed_id, version, outcome, role); coalesced items carry no manas_adjusted.
      const role = (it as { role?: string }).role;
      const key = `${it.seed_id}\u0000${it.version}\u0000${it.outcome}\u0000${role ?? ""}`;
      const seen = p.items.get(key);
      if (seen) seen.count += 1;
      else if (p.items.size < MAX_COALESCED_ITEMS) p.items.set(key, { seed_id: it.seed_id, version: it.version, outcome: it.outcome, ...(role === undefined ? {} : { role }), count: 1 } as LogTraceItem & { count: number });
      else p.dropped += 1;
    }
  }

  /** The coalesced record for the held batch, items the projection no longer has left out. */
  #peek(live: Pick<TraceProjection, "seed">): TracePayload {
    const p = this.#pending as Pending;
    return {
      op: "recall",
      mode: "raw",
      items: [...p.items.values()].filter((it) => heldItemLive(live, it)).map((it) => ({ ...it })),
      coalesced: { count: p.count, from_ts: p.from_ts, to_ts: p.to_ts, ...(p.dropped > 0 ? { dropped: p.dropped } : {}) },
    };
  }
}

/**
 * A recall trace item as the log stores it: ids, version, outcome, and the spec v1 `manas_adjusted` and `role`
 * (spec/log-record.schema.json traceOne).
 */
function logItem(i: RecallTraceItem): LogTraceItem {
  return { seed_id: i.seed_id, version: i.version, outcome: i.outcome, ...(i.manas_adjusted === true ? { manas_adjusted: true } : {}), ...(i.role === undefined ? {} : { role: i.role }) };
}

export interface TracedRecallOptions {
  /** Clock, read once per recall and per flush; default the wall clock. Inject it for deterministic logs. */
  now?: () => Date;
  /**
   * The host-wide habits switch (spec v1 section 11.6), default false. Fixed for this entry point: a per-call
   * `habits` option is refused, so nothing that passes recall arguments through can turn habits on or off.
   */
  habits?: boolean;
  /** The host-wide others switch (spec v1 section 11.6), default false; fixed for this entry point like `habits`. */
  others?: boolean;
}

export interface TracedRecallResult extends RecallResult {
  log: {
    /** Records this call appended: a coalesced record that came due, then this recall's own trace (if not held). */
    written: LiveEntry[];
    /** True when the rate limit held this recall's trace back to be merged. */
    held: boolean;
  };
}

/**
 * recall that writes its trace to the log of one namespace. The writer is the namespace's single writer; the
 * projection passed to each call must be a projection of that writer's log (checked), and is brought up to the
 * writer's last record before the recall, before writing and after writing (pass the same instance, or a fresh
 * replay after a purge). `now` for the conditions is the later of one clock reading and the last record's ts,
 * and is the trace record's ts. When the trace cannot be written, recall throws (fail closed: no result
 * without its trace) and the held traces are kept.
 */
export class TracedRecall {
  private readonly coalescer: TraceCoalescer;
  private readonly now: () => Date;
  private readonly habits: boolean;
  private readonly others: boolean;

  constructor(
    private readonly writer: LogWriter,
    opts: TracedRecallOptions = {},
  ) {
    this.coalescer = new TraceCoalescer(writer);
    this.now = opts.now ?? (() => new Date());
    if (opts.habits !== undefined && typeof opts.habits !== "boolean") throw new TypeError("habits must be a boolean");
    this.habits = opts.habits ?? false;
    if (opts.others !== undefined && typeof opts.others !== "boolean") throw new TypeError("others must be a boolean");
    this.others = opts.others ?? false;
  }

  /** Traces merged and not yet written; call `flush` before closing the writer, or they are lost. */
  get held(): number {
    return this.coalescer.held;
  }

  async recall(alaya: Alaya, session: string, query: RecallQuery, ctx: Omit<RecallRequestContext, "now">, opts: RecallOptions = {}): Promise<TracedRecallResult> {
    if (typeof session !== "string" || !ID.test(session)) throw new RecallError("bad_options", "/session", "session must be a log id");
    if (typeof ctx !== "object" || ctx === null || Array.isArray(ctx)) throw new RecallError("bad_context", "", "/ must be an object");
    if (Object.prototype.hasOwnProperty.call(ctx, "now")) throw new RecallError("bad_context", "/now", "now is the trace record's ts, read from the TracedRecall clock");
    const ns = (ctx as RecallRequestContext).ns;
    if (ns !== undefined && ns !== this.writer.ns) throw new RecallError("bad_context", "/ns", "ns must be the writer's namespace");
    if (typeof opts === "object" && opts !== null && Object.prototype.hasOwnProperty.call(opts, "habits")) {
      throw new RecallError("bad_options", "/habits", "the habits switch is set when the TracedRecall is created");
    }
    if (typeof opts === "object" && opts !== null && Object.prototype.hasOwnProperty.call(opts, "others")) {
      throw new RecallError("bad_options", "/others", "the others switch is set when the TracedRecall is created");
    }
    this.sync(alaya);
    const clock = this.clock();
    const at = this.instant(clock);
    // Records the host appended while retrieval ran are applied after each retrieval phase and before every embedder
    // send inside it, before recall's fresh snapshots, so a seed or observation retracted meanwhile is neither sent
    // afterwards nor returned. A purge among them makes the projection stale:
    // the recall fails and nothing is written.
    const caughtUp = (): void => {
      this.sync(alaya);
      if (alaya.isStale) throw new ProjectionError(alaya.nextSeq - 1, "a purge landed while the recall ran; replay the log and recall again");
    };
    const run = await runRecall(alaya, query, { ...ctx, ns: this.writer.ns, now: at.toISOString() }, { ...opts, habits: this.habits, others: this.others }, caughtUp);
    // No await since the last catch-up; checked again all the same before the trace is written.
    caughtUp();
    const mode = run.result.trace.mode;
    const items: LogTraceItem[] = run.result.trace.items.map(logItem);
    const written: LiveEntry[] = [];
    const { flush, write } = this.coalescer.offer(at.toISOString(), items, this.recent(clock), clock, alaya);
    if (flush !== null) written.push(flush);
    if (write) written.push(this.writer.appendTrace({ op: "recall", session, mode, items }, traceRequest(mode, run.text, run.context, run.observed, run.asOf), at));
    this.sync(alaya);
    return { ...run.result, log: { written, held: !write } };
  }

  /**
   * Write the held traces as one coalesced record now (null when none are held), against a projection of the
   * writer's log (a fresh replay after a purge): seeds it no longer has are left out of the items.
   */
  flush(alaya: Alaya): LiveEntry | null {
    this.sync(alaya);
    if (this.coalescer.held === 0) return null;
    return this.coalescer.drain(alaya, this.instant(this.clock()));
  }

  private clock(): number {
    const d = this.now();
    if (!(d instanceof Date) || Number.isNaN(d.getTime())) throw new RangeError("clock must return a valid Date");
    return d.getTime();
  }

  /** The record time for a clock reading: never earlier than the last record's ts (the writer's ts rule). */
  private instant(clock: number): Date {
    const d = new Date(clock);
    const last = this.writer.log().at(-1)?.header.ts;
    return last !== undefined && last > d.toISOString() ? new Date(last) : d;
  }

  /**
   * One-recall trace records with ts after `clock` minus the window, counted from the log; tombstoned traces
   * count too, and so do records with a ts ahead of the clock (so a future-dated ts cannot lift the limit).
   */
  private recent(clock: number): number {
    const cutoff = clock - TRACE_RATE_WINDOW_MS;
    const log = this.writer.log();
    let n = 0;
    for (let i = log.length - 1; i >= 0 && n < TRACE_RATE_LIMIT; i--) {
      const e = log[i];
      if (e === undefined || Date.parse(e.header.ts) <= cutoff) break;
      if (e.type === "trace" && (e.kind === "tombstone" || e.payload.coalesced === undefined)) n++;
    }
    return n;
  }

  /** Bring the projection up to the writer's last record (see `syncProjection`). */
  private sync(alaya: Alaya): void {
    syncProjection(this.writer, alaya);
  }
}
