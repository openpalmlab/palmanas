// The read-only MCP server's namespace (spec v1 section 11.12, "Read-only mode"): only `recall`, and nothing ever
// written. It takes no writer lock, so the host (or a writing server) may write the namespace while it runs; it
// reads the log from disk, again whenever the segment files change, and recalls without a trace record.
import { statSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { replayLog, toReplayRecord } from "../alaya/index.js";
import type { Alaya } from "../alaya/index.js";
import { listSegments, nsDir, readLog } from "../log/index.js";
import type { LogEntry } from "../log/index.js";
import { Bm25Retriever, EmbeddingCache } from "../recall/index.js";
import type { Embedder, RecallMode, Retriever } from "../recall/index.js";
import { runRecall } from "../recall/recall.js";
import { beforeDeadline, DeadlineError, InputRecords, RecallGate, Serial } from "./gate.js";
import { boundedRetriever, DEFAULT_CALL_TIMEOUT_MS, MAX_CALL_TIMEOUT_MS, recallRequest } from "./namespace.js";
import type { ToolOutcome } from "./namespace.js";

export interface McpReadOnlyOptions {
  root: string;
  ns: string;
  /** Recall mode, chosen by the host only; default raw. */
  mode?: RecallMode;
  habits?: boolean;
  others?: boolean;
  retriever?: Retriever;
  embedder?: Embedder;
  callTimeoutMs?: number;
  clock?: () => Date;
}

/** Name, size and modification time of every segment: a different value means the log may have changed. */
function fingerprint(root: string, ns: string): string {
  const dir = nsDir(root, ns);
  return JSON.stringify(
    listSegments(root, ns).map((name) => {
      const st = statSync(join(dir, name));
      return [name, st.size, st.mtimeMs];
    }),
  );
}

export class McpReadOnlyNamespace {
  readonly ns: string;
  readonly mode: RecallMode;
  /** Only `recall` is listed and served; nothing is written, no lock is taken. */
  readonly readOnly = true;
  readonly #opts: McpReadOnlyOptions;
  readonly #timeout: number;
  readonly #clock: () => Date;
  readonly #gate = new RecallGate();
  readonly #serial = new Serial();
  readonly #records = new InputRecords();
  readonly #embeddings: EmbeddingCache | undefined;
  #log: LogEntry[];
  #seen: string;
  #alaya: Alaya;
  #deadline = 0;

  private constructor(opts: McpReadOnlyOptions) {
    const t = opts.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    if (!Number.isSafeInteger(t) || t < 1 || t > MAX_CALL_TIMEOUT_MS) throw new RangeError(`callTimeoutMs must be an integer in 1..${MAX_CALL_TIMEOUT_MS}`);
    this.#opts = opts;
    this.#timeout = t;
    this.ns = opts.ns;
    this.mode = opts.mode ?? "raw";
    this.#clock = opts.clock ?? (() => new Date());
    this.#seen = fingerprint(opts.root, opts.ns);
    this.#log = readLog(opts.root, opts.ns);
    this.#alaya = replayLog(this.#log);
    const embedder = opts.embedder;
    this.#embeddings = embedder === undefined ? undefined : new EmbeddingCache({ name: embedder.name, embed: (texts) => this.#hook(embedder.embed(texts)) });
  }

  /** Read the namespace's log (a log the reader refuses fails here). Takes no lock and writes nothing. */
  static open(opts: McpReadOnlyOptions): McpReadOnlyNamespace {
    return new McpReadOnlyNamespace(opts);
  }

  /** Nothing to release: no lock is held. */
  close(): void {}

  #now(): number {
    const d = this.#clock();
    if (!(d instanceof Date) || Number.isNaN(d.getTime())) throw new RangeError("clock must return a valid Date");
    return d.getTime();
  }

  #hook<T>(p: T | Promise<T>): Promise<T> {
    return beforeDeadline(p, this.#deadline, () => performance.now());
  }

  /**
   * Bring the log and the projection up to the files: re-read when a segment changed; apply the new records, or
   * replay when the projection no longer matches the log or a purge made it stale.
   */
  #refresh(): void {
    const now = fingerprint(this.#opts.root, this.#opts.ns);
    if (now !== this.#seen) {
      this.#log = readLog(this.#opts.root, this.#opts.ns);
      this.#seen = now;
    }
    const log = this.#log;
    const n = this.#alaya.nextSeq;
    const last = n > 0 ? log[n - 1] : undefined;
    if (n > log.length || (last !== undefined && toReplayRecord(last).ref !== this.#alaya.lastRef)) this.#alaya = replayLog(log);
    for (let s = this.#alaya.nextSeq; s < log.length && !this.#alaya.isStale; s++) this.#alaya.apply(toReplayRecord(log[s] as LogEntry));
    if (this.#alaya.isStale) this.#alaya = replayLog(log);
  }

  /** The recall tool: the same arguments and limits as the writing server's, without a trace record. */
  recall(args: unknown): Promise<ToolOutcome> {
    const req = recallRequest(args, this.mode);
    if (!req.ok) return Promise.resolve(req);
    return this.#serial.run(async () => {
      const c = this.#now();
      try {
        this.#refresh();
      } catch {
        return { ok: false, error: "recall.failed" };
      }
      const recs = this.#records.of(this.#log);
      const refused = this.#gate.check(recs, c);
      if (refused !== null) return { ok: false, error: refused };
      // Never marked traced: every call let through counts toward the total until the next dream record.
      this.#gate.admit(c, recs);
      this.#deadline = performance.now() + this.#timeout;
      // The instant a trace would have had: c, or the last record's ts when that is later (the writer's ts rule).
      const lastTs = this.#log.at(-1)?.header.ts;
      const now = lastTs !== undefined && lastTs > new Date(c).toISOString() ? lastTs : new Date(c).toISOString();
      const alaya = this.#alaya;
      // Records written meanwhile are read before each embedder send; a purge among them fails the recall.
      const caughtUp = (): void => {
        this.#refresh();
        if (this.#alaya !== alaya) throw new RangeError("the log changed under the recall; recall again");
      };
      try {
        const bounded = boundedRetriever(this.#opts.retriever ?? new Bm25Retriever(), (p) => this.#hook(p));
        const run = await runRecall(
          alaya,
          req.query,
          { ...req.ctx, ns: this.ns, now },
          { mode: this.mode, retriever: bounded, habits: this.#opts.habits ?? false, others: this.#opts.others ?? false, ...(this.#embeddings ? { embeddings: this.#embeddings } : {}) },
          caughtUp,
        );
        caughtUp();
        const r = run.result;
        return { ok: true, value: { items: r.items, ...(r.habits ? { habits: r.habits } : {}), ...(r.others ? { others: r.others } : {}), ...(r.observed ? { observed: r.observed } : {}) } };
      } catch (e) {
        return { ok: false, error: e instanceof DeadlineError ? "recall.timeout" : "recall.failed" };
      }
    });
  }
}
