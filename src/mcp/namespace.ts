// One namespace as the MCP server serves it (spec v1 section 11.12): the server's own writer and projection, the
// two agent tools `recall` and `perfume`, and every limit that keeps an agent within its quota. Transport-free: the
// SDK wiring is ./server.ts, the transports ./transport.ts.
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv/dist/2020.js";
import { projectionVerifyExtension, replayLog, toReplayRecord } from "../alaya/index.js";
import type { Alaya } from "../alaya/index.js";
import { DEFAULT_MAX_LINES_PER_SEGMENT, formatCitation, LogError, LogWriter, parseCitation, segmentName, verifyLog } from "../log/index.js";
import type { LogEntry, PerfumeInput, PerfumePayload, VerifyResult } from "../log/index.js";
import { Bm25Retriever, EmbeddingCache, TracedRecall } from "../recall/index.js";
import type { Embedder, ObservedMode, RecallMode, RecallQuery, RecallRequestContext, Retriever } from "../recall/index.js";
import { perfumeComputedBound, perfumeLimit } from "../rules-v1.js";
import { isTimestamp } from "../conditions/parse.js";
import { beforeDeadline, DeadlineError, HookError, InputRecords, PerfumeGate, RecallGate, Serial } from "./gate.js";

/** A host function the perfume tool calls after its limits pass: its id goes into the record's `computed`. */
export interface HostFunction<T> {
  id: string;
  fn: (input: PerfumeInput) => T | Promise<T>;
}

export interface McpNamespaceOptions {
  root: string;
  ns: string;
  /** The session every perfume's `activity.session` names (startup flag). */
  session: string;
  /** Recall mode, chosen by the host only; default raw. */
  mode?: RecallMode;
  /** The habits and others columns (host switches), default off. */
  habits?: boolean;
  others?: boolean;
  importance: HostFunction<number>;
  contradiction?: HostFunction<readonly string[]>;
  /** Keyword retriever, default BM25. */
  retriever?: Retriever;
  /** Vector retrieval through the host's embedder: off unless given. It needs a call and cost limit of its own. */
  embedder?: Embedder;
  /** Deadline for the host hooks of one call (retriever, embedder, importance and contradiction), ms; default 30 s. */
  callTimeoutMs?: number;
  /** Clock for c (section 3); default the wall clock. Deadlines use a monotonic clock of their own. */
  clock?: () => Date;
}

/** What a tool returns: a value for the agent, or a stable error code (never record content or the request). */
export type ToolOutcome = { ok: true; value: unknown } | { ok: false; error: string; field?: string };

export const DEFAULT_CALL_TIMEOUT_MS = 30_000;
export const MAX_CALL_TIMEOUT_MS = 600_000;
/** Section 11.12: argument limits of the recall tool. */
export const RECALL_LIMITS = { query: 8192, list: 16, token: 128, limit: 32 } as const;
const RECALL_ARGS = new Set(["query", "session_tags", "entities", "task_type", "limit", "mode", "observed", "as_of"]);
const MAX_RECALLED = 256;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const FN_ID = /^[a-z0-9][a-z0-9._-]{0,63}@[0-9]{1,9}$/;
/**
 * Verify results the startup gate lets through: spec section 2 calls `cascade_unverifiable` informational, not an
 * error (a lawful purge history can leave it, and nothing can repair it). Every other result fails the gate.
 */
const NOT_AN_ERROR: ReadonlySet<VerifyResult> = new Set(["cascade_unverifiable"]);

const fail = (error: string, field?: string): ToolOutcome => (field === undefined ? { ok: false, error } : { ok: false, error, field });
const codePoints = (s: string): number => [...s].length;
const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v) as object | null);
const text = (v: unknown, max: number): boolean => typeof v === "string" && v.length > 0 && codePoints(v) <= max;
const tokens = (v: unknown): boolean => Array.isArray(v) && v.length <= RECALL_LIMITS.list && v.every((t) => text(t, RECALL_LIMITS.token));

let perfumeSchema: ValidateFunction | undefined;
function perfumeInputValid(v: unknown): boolean {
  if (perfumeSchema === undefined) {
    const ajv = new Ajv2020({ strict: true, allErrors: false });
    const spec = new URL("../../spec/", import.meta.url);
    for (const f of ["citation.schema.json", "perfume-input.schema.json"]) ajv.addSchema(JSON.parse(readFileSync(new URL(f, spec), "utf8")) as object, f);
    perfumeSchema = ajv.getSchema("perfume-input.schema.json") as ValidateFunction;
  }
  return perfumeSchema(v) === true;
}

/** Whether seq is a live, unretracted observation of this log (the section 4 write gate). */
function liveObservation(log: readonly LogEntry[], seq: number): boolean {
  const e = log[seq];
  return e !== undefined && e.kind === "live" && e.type === "observation" && !log.some((r) => r.kind === "live" && r.type === "retract" && r.payload.target === seq);
}

/** The citation the writer will give the next record; its sha8 is always 8 hex characters, so only its length matters. */
function nextRef(ns: string, log: readonly LogEntry[]): string {
  const last = log.at(-1);
  if (last === undefined) return formatCitation({ ns, segment: segmentName(1), start: 1, end: 1, sha8: "00000000" });
  if (last.line < DEFAULT_MAX_LINES_PER_SEGMENT) return formatCitation({ ns, segment: last.segment, start: last.line + 1, end: last.line + 1, sha8: "00000000" });
  return formatCitation({ ns, segment: segmentName(Number(last.segment.slice(0, 6)) + 1), start: 1, end: 1, sha8: "00000000" });
}

/** A recall call checked (section 11.12): the query and context it asks for, or the refusal. Both servers share it. */
export function recallRequest(args: unknown, mode: RecallMode): { ok: true; query: RecallQuery; ctx: Omit<RecallRequestContext, "now"> } | { ok: false; error: string; field?: string } {
  if (!isPlain(args)) return { ok: false, error: "recall.bad_arguments" };
  if (Object.prototype.hasOwnProperty.call(args, "ns")) return { ok: false, error: "tool.ns_refused", field: "ns" };
  for (const k of Object.keys(args)) if (!RECALL_ARGS.has(k)) return { ok: false, error: "recall.bad_arguments" };
  if (args.mode !== undefined && (args.mode !== "raw" || mode !== "raw")) return { ok: false, error: "recall.mode_refused", field: "mode" };
  if (!text(args.query, RECALL_LIMITS.query)) return { ok: false, error: "recall.bad_arguments", field: "query" };
  for (const k of ["session_tags", "entities"] as const) if (args[k] !== undefined && !tokens(args[k])) return { ok: false, error: "recall.bad_arguments", field: k };
  if (args.task_type !== undefined && !text(args.task_type, RECALL_LIMITS.token)) return { ok: false, error: "recall.bad_arguments", field: "task_type" };
  const limit = args.limit;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > RECALL_LIMITS.limit)) return { ok: false, error: "recall.bad_arguments", field: "limit" };
  if (args.observed !== undefined && args.observed !== "off" && args.observed !== "also" && args.observed !== "only") return { ok: false, error: "recall.bad_arguments", field: "observed" };
  // spec section 12.4: as_of is a fixed-width UTC timestamp; it filters only, nothing is written for it.
  if (args.as_of !== undefined && (typeof args.as_of !== "string" || !isTimestamp(args.as_of))) return { ok: false, error: "recall.bad_arguments", field: "as_of" };
  const ctx = {
    ...(args.session_tags === undefined ? {} : { session_tags: [...(args.session_tags as string[])] }),
    ...(args.entities === undefined ? {} : { entities: [...(args.entities as string[])] }),
    ...(args.task_type === undefined ? {} : { task_type: args.task_type as string }),
  };
  const query = {
    text: args.query as string,
    ...(limit === undefined ? {} : { limit: limit as number }),
    ...(args.observed === undefined ? {} : { observed: args.observed as ObservedMode }),
    ...(args.as_of === undefined ? {} : { as_of: args.as_of as string }),
  };
  return { ok: true, query, ctx };
}

/** The host's keyword retriever bounded by the call's deadline; its own failures marked as such (`HookError`). */
export function boundedRetriever(retriever: Retriever, hook: <T>(p: T | Promise<T>) => Promise<T>): Retriever {
  return {
    name: retriever.name,
    retrieve: async (input) => {
      try {
        return await hook(retriever.retrieve(input));
      } catch (e) {
        throw e instanceof DeadlineError ? e : new HookError();
      }
    },
  };
}

export class McpNamespace {
  readonly writer: LogWriter;
  readonly ns: string;
  readonly mode: RecallMode;
  /** This server writes (perfume, traces); see ./readonly.ts for the one that does not. */
  readonly readOnly = false;
  /**
   * Whether the log passed the startup verify (the log and projection checks of `palmanas verify`) when the server
   * opened it, under the writer lock: no finding but `cascade_unverifiable`. When false, every tool call is refused
   * with `tool.log_unverified` and nothing is written.
   */
  readonly verified: boolean;
  readonly #opts: McpNamespaceOptions;
  readonly #timeout: number;
  readonly #clock: () => Date;
  readonly #traced: TracedRecall;
  readonly #gate = new RecallGate();
  readonly #perfumeGate = new PerfumeGate();
  readonly #serial = new Serial();
  readonly #records = new InputRecords();
  readonly #recalled = new Set<string>();
  readonly #embeddings: EmbeddingCache | undefined;
  #alaya: Alaya;
  /** The c of the call in progress: the writer and the traced recall read it instead of the clock. */
  #pinned: Date | null = null;
  #deadline = 0;

  private constructor(opts: McpNamespaceOptions) {
    if (!ID.test(opts.session)) throw new RangeError("session must be a log id");
    if (!FN_ID.test(opts.importance.id) || (opts.contradiction !== undefined && !FN_ID.test(opts.contradiction.id))) throw new RangeError("host function ids must be name@version");
    const t = opts.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    if (!Number.isSafeInteger(t) || t < 1 || t > MAX_CALL_TIMEOUT_MS) throw new RangeError(`callTimeoutMs must be an integer in 1..${MAX_CALL_TIMEOUT_MS}`);
    this.#opts = opts;
    this.#timeout = t;
    this.ns = opts.ns;
    this.mode = opts.mode ?? "raw";
    this.#clock = opts.clock ?? (() => new Date());
    this.writer = LogWriter.open(opts.root, opts.ns, { clock: () => this.#pinned ?? this.#clock() });
    // The startup gate (section 11.12): checked once, under the lock just taken, so no other party writes meanwhile.
    try {
      this.verified = verifyLog(opts.root, opts.ns, { extensions: [projectionVerifyExtension] }).findings.every((f) => NOT_AN_ERROR.has(f.result));
    } catch (e) {
      this.writer.close();
      throw e;
    }
    this.#alaya = replayLog(this.writer.log());
    this.#traced = new TracedRecall(this.writer, { now: () => this.#pinned ?? this.#clock(), habits: opts.habits ?? false, others: opts.others ?? false });
    const embedder = opts.embedder;
    this.#embeddings = embedder === undefined ? undefined : new EmbeddingCache({ name: embedder.name, embed: (texts) => this.#hook(embedder.embed(texts)) });
  }

  /**
   * Open the namespace: takes its writer lock, which no other party may share while the server runs, then runs the
   * whole-log verify once (`verified`).
   */
  static open(opts: McpNamespaceOptions): McpNamespace {
    return new McpNamespace(opts);
  }

  close(): void {
    this.writer.close();
  }

  #now(): number {
    const d = this.#clock();
    if (!(d instanceof Date) || Number.isNaN(d.getTime())) throw new RangeError("clock must return a valid Date");
    return d.getTime();
  }

  /** A host hook's result, bounded by the deadline of the call in progress. */
  #hook<T>(p: T | Promise<T>): Promise<T> {
    return beforeDeadline(p, this.#deadline, () => performance.now());
  }

  /** Bring the projection up to the writer's log. Only this server writes, so it never goes stale. */
  #sync(): void {
    const log = this.writer.log();
    if (this.#alaya.isStale || this.#alaya.nextSeq > log.length) this.#alaya = replayLog(log);
    for (let s = this.#alaya.nextSeq; s < log.length; s++) this.#alaya.apply(toReplayRecord(log[s] as LogEntry));
  }

  /** The recall tool. Arguments are checked first; then, one call at a time, the limits; then retrieval and trace. */
  recall(args: unknown): Promise<ToolOutcome> {
    if (!this.verified) return Promise.resolve(fail("tool.log_unverified"));
    const req = recallRequest(args, this.mode);
    if (!req.ok) return Promise.resolve(req);
    const { query, ctx } = req;
    return this.#serial.run(async () => {
      const c = this.#now();
      const recs = this.#records.of(this.writer.log());
      const refused = this.#gate.check(recs, c);
      if (refused !== null) return fail(refused);
      const admitted = this.#gate.admit(c, recs);
      this.#pinned = new Date(c);
      this.#deadline = performance.now() + this.#timeout;
      try {
        // The retriever's own failures are marked as such, so only a failed trace write stops recalls.
        const bounded = boundedRetriever(this.#opts.retriever ?? new Bm25Retriever(), (p) => this.#hook(p));
        const r = await this.#traced.recall(this.#alaya, this.#opts.session, query, ctx, { mode: this.mode, retriever: bounded, ...(this.#embeddings ? { embeddings: this.#embeddings } : {}) });
        admitted.traced = !r.log.held;
        for (const id of [...r.items, ...(r.habits ?? []), ...(r.others ?? [])].map((i) => i.seed_id)) this.#recalled.add(id);
        return { ok: true, value: { items: r.items, ...(r.habits ? { habits: r.habits } : {}), ...(r.others ? { others: r.others } : {}), ...(r.observed ? { observed: r.observed } : {}) } };
      } catch (e) {
        if (e instanceof DeadlineError) return fail("recall.timeout");
        if (e instanceof LogError) {
          // The trace could not be written: let nothing more through until the server restarts (section 11.12).
          this.#gate.stop();
          return fail("recall.unavailable");
        }
        return fail("recall.failed");
      } finally {
        this.#pinned = null;
      }
    });
  }

  /** The perfume tool: input exactly perfume-input.schema.json; check, host functions and write as one step. */
  perfume(args: unknown): Promise<ToolOutcome> {
    if (!this.verified) return Promise.resolve(fail("tool.log_unverified"));
    if (isPlain(args) && Object.prototype.hasOwnProperty.call(args, "ns")) return Promise.resolve(fail("tool.ns_refused", "ns"));
    if (!perfumeInputValid(args)) return Promise.resolve(fail("perfume.bad_input"));
    const input = structuredClone(args) as PerfumeInput;
    // Every used_refs citation names the bound namespace: checked syntactically, before any lookup (section 4).
    if ((input.used_refs ?? []).some((r) => parseCitation(r)?.ns !== this.ns)) return Promise.resolve(fail("perfume.bad_input", "used_refs"));
    return this.#serial.run(async () => {
      const c = this.#now();
      const log = this.writer.log();
      if (!input.cites.every((s) => liveObservation(log, s))) return fail("perfume.cites_invalid", "cites");
      const recalled = this.#recalled.size <= MAX_RECALLED ? { recalled: [...this.#recalled] } : {};
      const activity = { kind: "tool_call" as const, session: this.#opts.session, ...recalled };
      const lastTs = log.at(-1)?.header.ts;
      const ts = lastTs !== undefined && lastTs > new Date(c).toISOString() ? lastTs : new Date(c).toISOString();
      const bound = perfumeComputedBound(this.#opts.importance.id, this.#opts.contradiction?.id);
      const next = { seq: this.writer.nextSeq, type: "perfume", ts, ref: nextRef(this.ns, log), purged: false, payload: { input, activity: { ...activity, ceiling: "model" }, computed: bound } };
      const recs = this.#records.of(log);
      // The log part, then the perfumes that called the host functions and wrote nothing.
      const fromLog = perfumeLimit(recs, c, next);
      const failed = this.#perfumeGate.check(recs, c);
      if (fromLog === "perfume.rate_limited" || failed === "perfume.rate_limited") return fail("perfume.rate_limited");
      if (fromLog !== "ok" || failed !== null) return fail("perfume.quota_exceeded");
      this.#deadline = performance.now() + this.#timeout;
      let stage: "host" | "write" = "host";
      try {
        const importance = await this.#hook(this.#opts.importance.fn(structuredClone(input)));
        let computed: PerfumePayload["computed"] = { importance, importance_fn: this.#opts.importance.id };
        const con = this.#opts.contradiction;
        if (con !== undefined) computed = { ...computed, contradicts: [...(await this.#hook(con.fn(structuredClone(input))))], contradiction_fn: con.id };
        stage = "write";
        this.#sync();
        const ceiling = this.#alaya.perfumeCeiling(activity);
        this.#pinned = new Date(c);
        const e = this.writer.appendPerfume({ input, activity: { ...activity, ceiling }, computed });
        return { ok: true, value: { seq: e.seq, ref: toReplayRecord(e).ref } };
      } catch (e) {
        // The host functions ran and nothing was written: this call still counts (PerfumeGate).
        this.#perfumeGate.failed(c, recs);
        if (stage === "host") return fail(e instanceof DeadlineError ? "perfume.timeout" : "perfume.host_failed");
        // A host function's output the schema refuses, or the writer could not write.
        return fail(e instanceof LogError && e.code === "record.invalid" ? "perfume.host_failed" : "perfume.write_failed");
      } finally {
        this.#pinned = null;
      }
    });
  }
}
