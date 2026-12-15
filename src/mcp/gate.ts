// The MCP write and call limits of spec v1 section 11.12, kept by the server process. The log parts are the pure
// functions of src/rules-v1.ts (`perfumeLimit`, `traceLimit`); what only the process can know (the recalls it let
// through, a failed trace write) is kept here, per namespace.
import { toReplayRecord } from "../alaya/index.js";
import type { LogEntry } from "../log/index.js";
import { PERFUME_MAX_RECORDS, PERFUME_RATE, PERFUME_RATE_WINDOW_MS, RECALL_RATE, TRACE_MAX_RECORDS, traceLimit } from "../rules-v1.js";
import type { InputRecord } from "../rules-v1.js";
import { TRACE_RATE_WINDOW_MS } from "../recall/index.js";

/** A log record in the form the dream input holds it (src/dream/runner.ts), as the limits measure it. */
export function inputRecordOf(e: LogEntry): InputRecord {
  const base = { seq: e.seq, type: e.type, ts: e.header.ts, ref: toReplayRecord(e).ref };
  return e.kind === "tombstone" ? { ...base, purged: true } : { ...base, purged: false, payload: e.payload };
}

/** Input records of a log, cached by seq and liveness: computing a record's citation hashes its commit. */
export class InputRecords {
  readonly #cache = new Map<number, { live: boolean; rec: InputRecord }>();

  of(log: readonly LogEntry[]): InputRecord[] {
    return log.map((e) => {
      const hit = this.#cache.get(e.seq);
      if (hit !== undefined && hit.live === (e.kind === "live")) return hit.rec;
      const rec = inputRecordOf(e);
      this.#cache.set(e.seq, { live: e.kind === "live", rec });
      return rec;
    });
  }
}

/** seq of the latest dream record, -1 when there is none. */
export function lastDreamSeq(log: readonly InputRecord[]): number {
  for (let i = log.length - 1; i >= 0; i--) if (log[i]?.type === "dream") return (log[i] as InputRecord).seq;
  return -1;
}

export type RecallRefusal = "recall.rate_limited" | "recall.quota_exceeded" | "recall.unavailable";

/** One recall let through: its clock reading c, the dream record it came after, and whether it left a single trace. */
export interface Admitted {
  c: number;
  dream: number;
  traced: boolean;
}

/**
 * Recalls let through on one namespace (section 11.12): every admitted call counts toward the rate and, until it
 * leaves a single trace record of its own, toward the total; after a failed trace write nothing more is let through.
 */
export class RecallGate {
  readonly #admitted: Admitted[] = [];
  #unavailable = false;

  get unavailable(): boolean {
    return this.#unavailable;
  }

  /** No more recalls on this namespace until the server restarts. */
  stop(): void {
    this.#unavailable = true;
  }

  /** Refusal for a recall checked at clock reading c over this log, or null to let it through. */
  check(log: readonly InputRecord[], c: number): RecallRefusal | null {
    if (this.#unavailable) return "recall.unavailable";
    const fromLog = traceLimit(log, c);
    const inWindow = this.#admitted.filter((a) => a.c > c - TRACE_RATE_WINDOW_MS).length;
    if (fromLog === "recall.rate_limited" || inWindow >= RECALL_RATE) return "recall.rate_limited";
    const dream = lastDreamSeq(log);
    const traces = log.filter((r) => r.type === "trace" && r.seq > dream).length;
    const untraced = this.#admitted.filter((a) => a.dream === dream && !a.traced).length;
    if (fromLog === "recall.quota_exceeded" || traces + untraced >= TRACE_MAX_RECORDS) return "recall.quota_exceeded";
    return null;
  }

  /** Count a call let through; the caller marks it `traced` once its single trace record is in the log. */
  admit(c: number, log: readonly InputRecord[]): Admitted {
    const a: Admitted = { c, dream: lastDreamSeq(log), traced: false };
    this.#admitted.push(a);
    // Entries older than the window that no longer count toward the total can go.
    const dream = a.dream;
    for (let i = this.#admitted.length - 1; i >= 0; i--) {
      const x = this.#admitted[i] as Admitted;
      if (x.c <= c - TRACE_RATE_WINDOW_MS && (x.traced || x.dream !== dream)) this.#admitted.splice(i, 1);
    }
    return a;
  }
}

/**
 * Perfumes that passed the checks and called the host functions but left no record (a host function threw, timed
 * out or gave what the schema refuses, or the write failed). The log alone would not count them, so a call that
 * keeps failing could call the host functions without bound; counted here toward the rate and, until the next
 * dream record, the total (section 11.12: the limits bound how often the host functions run).
 */
export class PerfumeGate {
  readonly #failed: { c: number; dream: number }[] = [];

  /** Refusal for a perfume at clock reading c, on top of what `perfumeLimit` found in the log; null to go on. */
  check(log: readonly InputRecord[], c: number): "perfume.rate_limited" | "perfume.quota_exceeded" | null {
    const dream = lastDreamSeq(log);
    const perfumes = log.filter((r) => r.type === "perfume");
    const inWindow = perfumes.filter((r) => Date.parse(r.ts) > c - PERFUME_RATE_WINDOW_MS).length + this.#failed.filter((f) => f.c > c - PERFUME_RATE_WINDOW_MS).length;
    if (inWindow >= PERFUME_RATE) return "perfume.rate_limited";
    const total = perfumes.filter((r) => r.seq > dream).length + this.#failed.filter((f) => f.dream === dream).length;
    return total >= PERFUME_MAX_RECORDS ? "perfume.quota_exceeded" : null;
  }

  /** Count a perfume whose host functions were called and which wrote no record. */
  failed(c: number, log: readonly InputRecord[]): void {
    const dream = lastDreamSeq(log);
    for (let i = this.#failed.length - 1; i >= 0; i--) {
      const f = this.#failed[i] as { c: number; dream: number };
      if (f.c <= c - PERFUME_RATE_WINDOW_MS && f.dream !== dream) this.#failed.splice(i, 1);
    }
    this.#failed.push({ c, dream });
  }
}

/** One at a time: each task starts after the previous one settled, whatever its outcome. */
export class Serial {
  #tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(task, task);
    this.#tail = next.catch(() => undefined);
    return next;
  }
}

/** Raised by a host hook that missed the call's deadline (section 11.12 per-call timeout, src/mcp/README.md). */
export class DeadlineError extends Error {
  constructor() {
    super("deadline");
    this.name = "DeadlineError";
  }
}

/** A host retriever's own failure: the recall fails (`recall.failed`), unlike a failed trace write. */
export class HookError extends Error {
  constructor() {
    super("host hook failed");
    this.name = "HookError";
  }
}

/** `p`, or a DeadlineError once `deadline` (ms of `now()`) has passed. The timer never keeps the process alive. */
export function beforeDeadline<T>(p: T | Promise<T>, deadline: number, now: () => number): Promise<T> {
  const left = deadline - now();
  if (left <= 0) return Promise.reject(new DeadlineError());
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new DeadlineError()), left);
    t.unref();
    Promise.resolve(p).then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error("host hook failed"));
      },
    );
  });
}
