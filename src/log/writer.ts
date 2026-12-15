// Single writer for one namespace (spec/README.md sections 1, 2, 6, 7).
//
// open() takes the LOCK, truncates a torn last line and reads and checks the
// whole log. Purge recovery then follows spec section 6: first the last purge
// chain is checked; if its continuation records are missing it becomes
// `pendingPurge` (or, if a record it names is already a tombstone,
// purge.unrecoverable). Only after that are missing tombstones of complete chains
// written.
//
// A purge that does not finish, whether by a crash or by an I/O error in this
// process, leaves the writer in the same pending state: every other write is
// refused until completePurge() (or the same purge() call again) finishes it.
// Tombstones are written to a temporary file and renamed into place; the
// in-memory log changes only after the rename succeeded.
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, openSync, readdirSync, renameSync, truncateSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { canonicalize, payloadCommit } from "../jcs.js";
import type { Json } from "../jcs.js";
import { verifyBatchIds } from "../rules.js";
import { LogError } from "./errors.js";
import { MAX_SEGMENT, nsDir, segmentName } from "./layout.js";
import { buildRecord, lineObject, parseLine, serializeLine, splitLines } from "./line.js";
import { acquireLock, assertHeld, releaseLock } from "./lock.js";
import type { HeldLock } from "./lock.js";
import { loadNamespace, readSegmentBytes } from "./reader.js";
import type { SegmentInfo } from "./reader.js";
import { occurredAtOk } from "./event-time.js";
import { appendFsyncEnabled } from "./testing.js";
import { MAX_CASCADE_PER_RECORD, PURGEABLE } from "./types.js";
import type {
  CheckPayload,
  ConfigPayload,
  DreamPayload,
  Header,
  LiveEntry,
  LogEntry,
  ObservationPayload,
  PayloadByType,
  PerfumePayload,
  PurgePayload,
  RecordType,
  RetractPayload,
  SwitchPayload,
  TracePayload,
} from "./types.js";

export const DEFAULT_MAX_LINES_PER_SEGMENT = 100_000;
const TMP_SUFFIX = ".tmp";
const LF = Buffer.from("\n");
/** Transient sharing errors (Windows: another process has the file open). */
const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES"]);
/** Bounded backoff for transient errors: about 1.3 s in total. */
const RETRY_DELAYS_MS = [5, 10, 20, 40, 80, 160, 320, 640];

export interface WriterOptions {
  /** Start a new segment once the current one holds this many lines. */
  maxLinesPerSegment?: number;
  /** Wall clock; ts never goes backwards even if it does. */
  clock?: () => Date;
  /**
   * Salt source, 32 lowercase hex characters per call. Defaults to 16 bytes from
   * the CSPRNG; only tests that must reproduce fixed vectors replace it.
   */
  salt?: () => string;
}

export interface PurgeRequest {
  targets: number[];
  /** The closure minus targets, ascending (computed by the host, spec section 6). */
  cascade: number[];
  reason: "user_request" | "legal" | "policy";
  requested_by: "user" | "host";
}

/**
 * A purge that has not finished. `stage: "parts"`: part 0 is written but not all
 * continuation records are; `stage: "tombstones"`: the chain is complete but some
 * named records are still live on disk.
 */
export interface PendingPurge {
  stage: "parts" | "tombstones";
  purgeId: string;
  headSeq: number;
  parts: number;
  targets: number[];
  reason: PurgeRequest["reason"];
  requested_by: PurgeRequest["requested_by"];
  written: PurgePayload[];
}

interface Pending extends PendingPurge {
  /** The full plan, when this writer knows it (it wrote part 0 itself). */
  plan?: PurgePayload[];
}

/** Split a purge into part 0 and continuation records of at most 256 cascade entries each. */
export function planPurgeParts(purgeId: string, req: PurgeRequest): PurgePayload[] {
  const chunks: number[][] = [];
  for (let i = 0; i < req.cascade.length; i += MAX_CASCADE_PER_RECORD) chunks.push(req.cascade.slice(i, i + MAX_CASCADE_PER_RECORD));
  if (chunks.length === 0) chunks.push([]);
  return chunks.map((cascade, part) =>
    part === 0
      ? { purge_id: purgeId, part, parts: chunks.length, targets: req.targets, cascade, reason: req.reason, requested_by: req.requested_by }
      : { purge_id: purgeId, part, cascade },
  );
}

const sameParts = (a: readonly PurgePayload[], b: readonly PurgePayload[]): boolean =>
  a.every((p, i) => b[i] !== undefined && canonicalize(p as unknown as Json) === canonicalize(b[i] as unknown as Json));

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Run a file operation, retrying transient sharing errors with bounded backoff. */
function withRetry<T>(op: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return op();
    } catch (e) {
      const delay = RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !TRANSIENT.has((e as NodeJS.ErrnoException).code ?? "")) throw e;
      sleepSync(delay);
    }
  }
}

const ioError = (what: string, e: unknown): LogError =>
  e instanceof LogError ? e : new LogError("io.failed", `${what}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`, undefined, { cause: e });

/** A record built and validated, not yet written. */
interface Built {
  type: RecordType;
  salt: string;
  body: unknown;
  record: { header: Header };
  text: string;
}

export class LogWriter {
  private readonly entries: LogEntry[];
  private readonly segments: SegmentInfo[];
  private readonly maxLines: number;
  private readonly clock: () => Date;
  private readonly salt: () => string;
  private pending: Pending | null = null;
  private failure: string | null = null;
  private closed = false;

  private constructor(
    readonly root: string,
    readonly ns: string,
    private readonly lock: HeldLock,
    opts: WriterOptions,
  ) {
    this.maxLines = opts.maxLinesPerSegment ?? DEFAULT_MAX_LINES_PER_SEGMENT;
    if (!Number.isInteger(this.maxLines) || this.maxLines < 1) throw new RangeError("maxLinesPerSegment must be a positive integer");
    this.clock = opts.clock ?? (() => new Date());
    this.salt = opts.salt ?? (() => randomBytes(16).toString("hex"));
    this.dropTempFiles();
    this.truncateTornTail();
    const log = loadNamespace(root, ns);
    this.entries = log.entries;
    this.segments = log.segments;
    this.recoverPurges();
  }

  /** Take the namespace lock and open it for appending. Throws lock.held if another writer has it. */
  static open(root: string, ns: string, opts: WriterOptions = {}): LogWriter {
    const lock = acquireLock(root, ns, new Date());
    try {
      return new LogWriter(root, ns, lock, opts);
    } catch (e) {
      releaseLock(lock);
      throw e;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    releaseLock(this.lock);
  }

  /** The unfinished purge, if any; every other write is refused until it is completed. */
  get pendingPurge(): PendingPurge | null {
    if (!this.pending) return null;
    const p = this.pending;
    return { stage: p.stage, purgeId: p.purgeId, headSeq: p.headSeq, parts: p.parts, targets: [...p.targets], reason: p.reason, requested_by: p.requested_by, written: [...p.written] };
  }

  get nextSeq(): number {
    return this.entries.length;
  }

  /** Records as currently stored (live records and tombstones). */
  log(): readonly LogEntry[] {
    return this.entries;
  }

  /** Host-assigned id of the next dream batch: b<n> for the n-th dream record. */
  nextBatchId(): string {
    return `b${this.entries.filter((e) => e.type === "dream").length + 1}`;
  }

  /** Host-assigned id of the next purge chain: pg<n> for the n-th chain. */
  nextPurgeId(): string {
    return `pg${this.entries.filter((e) => e.kind === "live" && e.type === "purge" && e.payload.part === 0).length + 1}`;
  }

  appendObservation(payload: ObservationPayload): LiveEntry {
    return this.append("observation", payload);
  }

  /**
   * Several observations (for example one turn of a session record) with one
   * write and one fsync per segment touched instead of one per record. Every
   * record is built and validated before anything is written.
   *
   * Not atomic. If a write fails, the records in earlier segments of the batch
   * stay committed and the failed segment's part is cut back. After a crash,
   * any complete line on disk is committed, so part of the batch may be there
   * although the call never returned. A caller that did not receive an
   * acknowledgement must resume from `nextSeq` (after reopening), never
   * re-append the batch blindly.
   */
  appendObservations(payloads: readonly ObservationPayload[]): LiveEntry[] {
    this.assertWritable();
    const built: Built[] = [];
    let prev = this.entries.at(-1)?.header ?? null;
    for (const payload of payloads) {
      const b = this.buildLine("observation", payload, prev);
      built.push(b);
      prev = b.record.header;
    }
    const out: LiveEntry[] = [];
    while (out.length < built.length) {
      const { seg, isNew } = this.currentSegment();
      const room = this.maxLines - seg.lines;
      const group = built.slice(out.length, out.length + room);
      for (const e of this.commit(seg, isNew, group)) out.push(e);
    }
    return out;
  }

  appendPerfume(payload: PerfumePayload): LiveEntry {
    return this.append("perfume", payload);
  }

  /**
   * Trace record. When the recall request is given, query_digest is computed with
   * this record's own salt: sha256(salt bytes || UTF-8(JCS(request))). `at`, when
   * given, is used instead of the clock (the recall's `now`, spec section 3); ts
   * still never goes backwards.
   */
  appendTrace(payload: Omit<TracePayload, "query_digest">, request?: Json, at?: Date): LiveEntry {
    return this.append("trace", (salt) => (request === undefined ? payload : { ...payload, query_digest: payloadCommit(salt, request) }), false, at);
  }

  appendRetract(payload: RetractPayload): LiveEntry {
    const t = this.entries[payload.target];
    if (!Number.isInteger(payload.target) || t === undefined || (t.type !== "observation" && t.type !== "perfume")) {
      throw new LogError("retract.target", `retract target ${payload.target} is not an earlier observation or perfume`);
    }
    return this.append("retract", payload);
  }

  /**
   * Check record. A function payload is given this record's own salt, for the
   * commitments a check carries (proposal_commit, subject_commit, the
   * confirmation code digest: sha256(salt bytes || UTF-8(JCS(...))), spec section 5).
   */
  appendCheck(payload: CheckPayload | ((salt: string) => CheckPayload)): LiveEntry {
    return this.append("check", payload);
  }

  /**
   * Dream batch. Ids must be the host-assigned ones (batch_id = nextBatchId(),
   * change_ids c1, c2, ...). A batch whose ids do not follow this is written only
   * as a whole-batch rejection: every change `rejected` with rule `batch.ids`
   * (spec section 5); anything else is refused, so verify never has to report it.
   */
  appendDream(payload: DreamPayload): LiveEntry {
    const expected = this.nextBatchId();
    const changes = Array.isArray(payload.changes) ? payload.changes : [];
    if (verifyBatchIds(Number(expected.slice(1)), { batch_id: payload.batch_id, changes }) !== "ok") {
      throw new LogError("batch.ids", `dream ids must be ${expected} with change ids c1..c${changes.length}, or every change rejected with rule batch.ids`);
    }
    return this.append("dream", payload);
  }

  appendSwitch(payload: SwitchPayload): LiveEntry {
    return this.append("switch", payload);
  }

  appendConfig(payload: ConfigPayload): LiveEntry {
    return this.append("config", payload);
  }

  /**
   * Write a purge chain (part 0 plus continuation records, consecutively under the
   * lock), then replace every named record with a tombstone. The host must have
   * shown the preview to the user and obtained confirmation first (spec section 6,
   * step 0); the cascade is the host's closure. Returns the chain's records.
   *
   * If it fails part-way, the purge stays pending; calling purge() again with the
   * same request (or completePurge()) resumes it.
   */
  purge(req: PurgeRequest): LiveEntry[] {
    if (this.pending) {
      const p = this.pending;
      const plan = planPurgeParts(p.purgeId, req);
      if (plan.length === p.parts && sameParts(p.written, plan)) return this.completePurge(req.cascade);
      throw new LogError("purge.pending", `purge ${p.purgeId} is unfinished; complete it first`);
    }
    this.assertWritable();
    this.checkPurgeRequest(req, this.nextSeq);
    const plan = planPurgeParts(this.nextPurgeId(), req);
    const head = plan[0] as PurgePayload;
    return this.runChain({
      stage: "parts",
      purgeId: head.purge_id,
      headSeq: this.nextSeq,
      parts: plan.length,
      targets: req.targets,
      reason: req.reason,
      requested_by: req.requested_by,
      written: [],
      plan,
    });
  }

  /**
   * Finish the pending purge and return its chain. While continuation records
   * are missing, `cascade` is the closure the host recomputed from part 0's
   * targets over the log before part 0; it may be omitted when this writer wrote
   * part 0 itself. The parts already written must equal the plan for that
   * cascade, otherwise nothing is written (purge.unrecoverable). When only
   * tombstones are missing, no cascade is needed.
   */
  completePurge(cascade?: number[]): LiveEntry[] {
    this.assertUsable();
    const p = this.pending;
    if (!p) throw new LogError("purge.pending", "no unfinished purge");
    if (p.stage === "parts") {
      const req: PurgeRequest = { targets: p.targets, cascade: cascade ?? [], reason: p.reason, requested_by: p.requested_by };
      const plan = cascade === undefined ? p.plan : planPurgeParts(p.purgeId, req);
      if (!plan) throw new LogError("purge.pending", `the host must recompute the cascade of ${p.purgeId}`);
      if (plan.length !== p.parts || !sameParts(p.written, plan)) {
        throw new LogError("purge.unrecoverable", `written parts of ${p.purgeId} do not match the recomputed plan`);
      }
      if (cascade !== undefined) this.checkPurgeRequest(req, p.headSeq);
      p.plan = plan;
    }
    return this.runChain(p);
  }

  // -------------------------------------------------------------------------

  private assertUsable(): void {
    if (this.closed) throw new LogError("lock.not_held", "writer is closed");
    if (this.failure) throw new LogError("writer.failed", this.failure);
    assertHeld(this.lock);
  }

  private assertWritable(): void {
    this.assertUsable();
    if (this.pending) throw new LogError("purge.pending", `purge ${this.pending.purgeId} is unfinished; call completePurge first`);
  }

  /** Write the missing parts of a chain, then all missing tombstones. Any failure leaves it pending. */
  private runChain(p: Pending): LiveEntry[] {
    if (p.stage === "parts") {
      const plan = p.plan as PurgePayload[];
      for (const part of plan.slice(p.written.length)) {
        this.append("purge", part, true);
        p.written.push(part);
        this.pending = p; // from part 0 on, the purge is pending until it finishes
      }
      p.stage = "tombstones";
    }
    this.pending = p;
    this.completeTombstones();
    this.pending = null;
    return this.entries.slice(p.headSeq, p.headSeq + p.parts) as LiveEntry[];
  }

  private append<T extends RecordType>(type: T, payload: PayloadByType[T] | ((salt: string) => PayloadByType[T]), purgeChain = false, at?: Date): LiveEntry {
    if (purgeChain) this.assertUsable();
    else {
      this.assertWritable();
      if (type === "purge") throw new LogError("record.type", "purge records are written only by purge() / completePurge()");
    }
    const built = this.buildLine(type, payload, this.entries.at(-1)?.header ?? null, at);
    const { seg, isNew } = this.currentSegment();
    return this.commit(seg, isNew, [built])[0] as LiveEntry;
  }

  /** Build and validate one record after `prev` (seq, prev hash, non-decreasing ts). Writes nothing. */
  private buildLine<T extends RecordType>(type: T, payload: PayloadByType[T] | ((salt: string) => PayloadByType[T]), prev: Header | null, at?: Date): Built {
    const salt = this.salt();
    const body = typeof payload === "function" ? payload(salt) : payload;
    const now = (at ?? this.clock()).toISOString();
    const ts = prev !== null && prev.ts > now ? prev.ts : now;
    // Spec section 12.1 (D3): an event time later than the record's own ts is refused, not clamped; the adapter
    // clamps or drops it before writing.
    if (type === "observation") {
      const occ = (body as ObservationPayload).occurred_at;
      if (!occurredAtOk(ts, occ)) throw new LogError("record.invalid", `occurred_at ${String(occ)} is later than ts ${ts}`);
    }
    let text: string;
    let record;
    try {
      record = buildRecord({ ns: this.ns, seq: prev === null ? 0 : prev.seq + 1, ts, type, prev: prev?.hash ?? null, salt, payload: body });
      text = serializeLine(record as unknown as { [k: string]: Json });
    } catch (e) {
      throw new LogError("record.invalid", (e as Error).message);
    }
    // Validate exactly the bytes readers will see: strict reader + schema.
    const check = parseLine(Buffer.from(text.slice(0, -1), "utf8"));
    if (!check.ok) throw new LogError("record.invalid", check.reason);
    return { type, salt, body, record, text };
  }

  /** The segment the next record goes to: the last one, or a new one when it is full. */
  private currentSegment(): { seg: SegmentInfo; isNew: boolean } {
    const last = this.segments.at(-1);
    if (last && last.lines < this.maxLines) return { seg: last, isNew: false };
    if (this.segments.length + 1 > MAX_SEGMENT) throw new LogError("segment.full", "no segment numbers left");
    return { seg: { name: segmentName(this.segments.length + 1), lines: 0, tailBytes: 0 }, isNew: true };
  }

  /** Write records to one segment with a single fsync, then add them to the in-memory log. */
  private commit(seg: SegmentInfo, isNew: boolean, group: readonly Built[]): LiveEntry[] {
    this.appendBytes(seg.name, Buffer.from(group.map((b) => b.text).join(""), "utf8"));
    if (isNew) this.segments.push(seg);
    return group.map((b) => {
      seg.lines += 1;
      const entry = { kind: "live", type: b.type, seq: b.record.header.seq, header: b.record.header, salt: b.salt, payload: b.body, segment: seg.name, line: seg.lines } as LiveEntry;
      this.entries.push(entry);
      return entry;
    });
  }

  /**
   * Append and fsync. On failure the file is cut back to its old length so no
   * torn line is left; if even that fails, the writer refuses further writes.
   */
  private appendBytes(segment: string, data: Buffer): void {
    // The segment is opened for each write and closed right after: a handle kept
    // open would stop readers that open with read-only sharing (Windows) for the
    // writer's whole lifetime. Batches pay this once per segment, like the fsync.
    let fd: number;
    try {
      // Not O_APPEND: on Windows an append-only handle cannot be truncated back.
      // The single writer writes at the end itself.
      fd = withRetry(() => openSync(this.segmentPath(segment), constants.O_WRONLY | constants.O_CREAT));
    } catch (e) {
      throw ioError(`open ${segment}`, e);
    }
    try {
      const size = fstatSync(fd).size;
      try {
        let off = 0;
        while (off < data.length) off += writeSync(fd, data, off, data.length - off, size + off);
        if (appendFsyncEnabled()) fsyncSync(fd);
      } catch (e) {
        try {
          ftruncateSync(fd, size);
          fsyncSync(fd);
        } catch {
          this.failure = `append to ${segment} failed and could not be rolled back; reopen the namespace`;
          throw new LogError("writer.failed", this.failure, undefined, { cause: e });
        }
        throw ioError(`append to ${segment}`, e);
      }
    } finally {
      closeSync(fd);
    }
  }

  private segmentPath(segment: string): string {
    return join(nsDir(this.root, this.ns), segment);
  }

  private dropTempFiles(): void {
    for (const f of readdirSync(nsDir(this.root, this.ns))) {
      if (/^[0-9]{6}\.jsonl\.tmp$/.test(f)) unlinkSync(join(nsDir(this.root, this.ns), f));
    }
  }

  /** A crashed append leaves bytes after the last LF; that record was never committed. */
  private truncateTornTail(): void {
    const names = readdirSync(nsDir(this.root, this.ns)).filter((f) => /^[0-9]{6}\.jsonl$/.test(f)).sort();
    const last = names.at(-1);
    if (last === undefined) return;
    const data = readSegmentBytes(this.root, this.ns, last);
    const { tail } = splitLines(data);
    if (!tail) return;
    const keep = data.length - tail.length;
    if (keep === 0) unlinkSync(this.segmentPath(last));
    else truncateSync(this.segmentPath(last), keep);
  }

  private checkPurgeRequest(req: PurgeRequest, before: number): void {
    const named = (s: number, code: "purge.target" | "purge.cascade", what: string) => {
      const e = Number.isInteger(s) && s < before ? this.entries[s] : undefined;
      if (!e) throw new LogError(code, `${what} ${s} is not an earlier record`);
      if (!PURGEABLE.has(e.type)) throw new LogError(code, `${what} ${s} is a ${e.type}, which cannot be purged`);
      if (e.kind !== "live") throw new LogError(code, `${what} ${s} is already purged`);
    };
    if (!Array.isArray(req.targets) || req.targets.length === 0) throw new LogError("purge.target", "a purge needs at least one target");
    if (new Set(req.targets).size !== req.targets.length) throw new LogError("purge.target", "duplicate target");
    for (const t of req.targets) named(t, "purge.target", "target");
    const targets = new Set(req.targets);
    req.cascade.forEach((c, i) => {
      if (i > 0 && !(c > (req.cascade[i - 1] as number))) throw new LogError("purge.cascade", "cascade must be strictly ascending");
      if (targets.has(c)) throw new LogError("purge.cascade", `cascade entry ${c} is also a target`);
      named(c, "purge.cascade", "cascade entry");
    });
  }

  /** Complete purge chains in the log: [head, ...continuations], plus a cut chain at the end if any. */
  private purgeChains(): { complete: LiveEntry[][]; cut: LiveEntry[] | null } {
    const complete: LiveEntry[][] = [];
    for (let i = 0; i < this.entries.length; i++) {
      const head = this.entries[i];
      if (!head || head.kind !== "live" || head.type !== "purge") continue;
      if (head.payload.part !== 0) throw new LogError("purge.unrecoverable", `purge continuation at seq ${head.seq} without its part 0`, head);
      const n = head.payload.parts ?? 1;
      const chain: LiveEntry[] = [head];
      for (let k = 1; k < n; k++) {
        const e = this.entries[i + k];
        if (e === undefined) return { complete, cut: chain };
        if (e.kind !== "live" || e.type !== "purge" || e.payload.purge_id !== head.payload.purge_id || e.payload.part !== k) {
          throw new LogError("purge.unrecoverable", `purge ${head.payload.purge_id} is interrupted at seq ${i + k}`, e);
        }
        chain.push(e);
      }
      complete.push(chain);
      i += n - 1;
    }
    return { complete, cut: null };
  }

  /** seq -> seq of the purge part that names it, for live purgeable records of complete chains. */
  private missingTombstones(): Map<number, number> {
    const by = new Map<number, number>();
    for (const chain of this.purgeChains().complete) {
      for (const part of chain) {
        if (part.type !== "purge") continue;
        for (const s of [...(part.payload.targets ?? []), ...part.payload.cascade]) {
          const e = this.entries[s];
          if (e && e.kind === "live" && PURGEABLE.has(e.type) && s < part.seq) by.set(s, part.seq);
        }
      }
    }
    return by;
  }

  /**
   * Write every missing tombstone of complete chains, one segment at a time: new
   * content to a temporary file, fsync, rename over the segment (retrying
   * transient sharing errors). The in-memory log changes only after the rename.
   */
  private completeTombstones(): void {
    const by = this.missingTombstones();
    const bySegment = new Map<string, LiveEntry[]>();
    for (const s of by.keys()) {
      const e = this.entries[s] as LiveEntry;
      bySegment.set(e.segment, [...(bySegment.get(e.segment) ?? []), e]);
    }
    for (const [segment, list] of bySegment) {
      const tombs = list.map((e): LogEntry => ({ kind: "tombstone", type: e.type, seq: e.seq, header: e.header, purgedBy: by.get(e.seq) as number, segment: e.segment, line: e.line }));
      const path = this.segmentPath(segment);
      const tmp = `${path}${TMP_SUFFIX}`;
      try {
        const { lines, tail } = splitLines(readSegmentBytes(this.root, this.ns, segment));
        if (tail) throw new LogError("log.corrupt", `segment ${segment} has a torn tail under the writer lock`);
        const out: Uint8Array[] = [...lines];
        for (const t of tombs) out[t.line - 1] = Buffer.from(serializeLine(lineObject(t)).slice(0, -1), "utf8");
        // One buffer, so one write call for the whole segment instead of two per line.
        const data = Buffer.concat(out.flatMap((l) => [l, LF]));
        const fd = openSync(tmp, "w");
        try {
          let off = 0;
          while (off < data.length) off += writeSync(fd, data, off, data.length - off, off);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        withRetry(() => renameSync(tmp, path));
      } catch (e) {
        try {
          unlinkSync(tmp);
        } catch {
          // already gone, or removed on the next open
        }
        throw ioError(`tombstones in ${segment}`, e);
      }
      for (const t of tombs) this.entries[t.seq] = t;
    }
  }

  /**
   * Crash recovery on open (spec section 6, steps 3 and 4). The last purge chain
   * is checked before anything else: a chain cut short becomes pending (stage
   * "parts"); if a record it names is already a tombstone, the namespace is left
   * read-only (purge.unrecoverable). Otherwise missing tombstones of complete
   * chains are written now; if that fails, the purge stays pending (stage
   * "tombstones") and the writer opens so the host can retry.
   */
  private recoverPurges(): void {
    const { complete, cut } = this.purgeChains();
    if (cut) {
      const head = cut[0] as LiveEntry & { type: "purge" };
      const written = cut.map((c) => c.payload as PurgePayload);
      const named = written.flatMap((w) => [...(w.targets ?? []), ...w.cascade]);
      if (named.some((s) => this.entries[s]?.kind === "tombstone")) {
        throw new LogError("purge.unrecoverable", `purge ${head.payload.purge_id} is cut short but records it names are already tombstones`, head);
      }
      this.pending = {
        stage: "parts",
        purgeId: head.payload.purge_id,
        headSeq: head.seq,
        parts: head.payload.parts ?? 1,
        targets: head.payload.targets ?? [],
        reason: head.payload.reason ?? "user_request",
        requested_by: head.payload.requested_by ?? "user",
        written,
      };
      return;
    }
    const missing = this.missingTombstones();
    if (missing.size === 0) return;
    // A loop, not Math.min(...): a purge chain has no total size limit, and spreading that many arguments throws.
    let firstPart = Number.POSITIVE_INFINITY;
    for (const part of missing.values()) if (part < firstPart) firstPart = part;
    const chain = complete.find((c) => c.some((p) => p.seq === firstPart)) as LiveEntry[];
    const head = chain[0] as LiveEntry & { type: "purge" };
    this.pending = {
      stage: "tombstones",
      purgeId: head.payload.purge_id,
      headSeq: head.seq,
      parts: chain.length,
      targets: head.payload.targets ?? [],
      reason: head.payload.reason ?? "user_request",
      requested_by: head.payload.requested_by ?? "user",
      written: chain.map((c) => c.payload as PurgePayload),
    };
    try {
      this.completeTombstones();
      this.pending = null;
    } catch (e) {
      if (!(e instanceof LogError) || e.code !== "io.failed") throw e;
    }
  }
}
