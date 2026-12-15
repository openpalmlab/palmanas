// Projection checkpoints (phase 2a): a host-side cache of the replayed seed store
// at a log position, so that a replay reads, checks and applies only the lines
// after it. A checkpoint is never a source of truth: one that is missing,
// damaged, written under other options or no longer bound to the log is
// deleted and the log is replayed from scratch, without an error.
//
// Key. A checkpoint is restored without recomputing the rules, so its content
// must be authenticated: every file carries HMAC-SHA256 under the host's key.
// Without a key (at least MIN_KEY_BYTES) checkpoints are neither read nor
// written. The key must not be stored in the checkpoint directory.
//
// Binding. A checkpoint covers the first `count` records and stores, for every
// segment file they sit in, the byte length and sha256 of the covered part,
// plus the header hash of the last covered record. It is used only when the log
// still holds exactly those bytes. A purge rewrites the purged lines into
// tombstones without changing any header hash, so the head hash alone would not
// notice it; the byte digests do. The lines after the checkpoint are read with
// the same checks as the log reader (src/log/reader.ts loadNamespace), chained
// to the stored head hash.
//
// Purge. A checkpoint whose covered lines a purge has rewritten, or that a
// purge record after it names (tombstones not written yet), is deleted: by
// pruneCheckpoints, by the next checkpointed replay, and at once when the
// projection a checkpointed replay returned applies a purge record that makes
// it stale (Alaya.onStale). A checkpoint is checked against the log again right
// after it is written, so a replay that read the log before a purge cannot
// leave a copy behind a prune that ran meanwhile. Verification (verifyLog,
// verifyProjection) never reads checkpoints.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { headerHash, payloadCommit } from "../jcs.js";
import type { Json } from "../jcs.js";
import { assertNs, listSegments, segmentName } from "../log/index.js";
import type { LogEntry } from "../log/index.js";
import { parseLine, splitLines, toEntry } from "../log/line.js";
import { readSegmentBytes } from "../log/reader.js";
import { replayNamespace, toReplayRecord } from "./log.js";
import { Alaya } from "./projection.js";
import type { AlayaOptions, AlayaState } from "./projection.js";
import type { ReplayRecord } from "./types.js";

/**
 * Bump whenever the projection's derived state or its meaning changes: older checkpoints are then discarded.
 * /3: spec v1.1 step 7 (`update.subject`, `other.named`, two-code-point labels) rejects changes /2 accepted.
 * /4: step 4 (2026-11-30, ruleset >= 1) leaves pending a change to a user seed below a user ceiling that /3 accepted.
 * /5: spec 12.1 schema_version 2. Restoring does not parse the covered lines again, so code from before 12.1 must
 *     not take a checkpoint of a log holding version-2 records: with a new format it discards it, reads the log in
 *     full and refuses the version-2 records (section 1, fail closed).
 * /6: spec 12.2-12.3 validity segments: every seed body (current and in rollback undo) carries its segments, the
 *     erased list and the withdrawal by a rollback of its create; a /5 checkpoint has none of them.
 */
export const CHECKPOINT_FORMAT = "palmanas-alaya-checkpoint/6";
/** Shortest key that enables checkpoints. */
export const MIN_KEY_BYTES = 16;
const FILE = /^(\d{12})\.ckpt$/;
/** A checkpoint being written, or left behind by a write that failed or crashed. */
const TMP = /^\d{12}\.ckpt\.[0-9a-f]{12}\.tmp$/;
const fileName = (count: number) => `${String(count).padStart(12, "0")}.ckpt`;

export interface CheckpointOptions extends AlayaOptions {
  /** Directory of the checkpoint cache (one subdirectory per namespace). Keep it outside the log root. */
  dir: string;
  /** Write a new checkpoint when the replay applied at least this many records after the one it started from (default 1024). */
  every?: number;
  /** Checkpoints kept per namespace, newest first (default 2). */
  keep?: number;
  /**
   * HMAC-SHA256 key (at least MIN_KEY_BYTES) authenticating checkpoint content. Without it no checkpoint is
   * read or written. Keep it out of the checkpoint directory.
   */
  key?: Uint8Array;
}

export interface DiscardedCheckpoint {
  file: string;
  reason: string;
}

export interface CheckpointReplay {
  alaya: Alaya;
  /** Records restored from a checkpoint; 0 for a replay from scratch. */
  from: number;
  /** Records covered by the checkpoint this replay wrote, if it wrote one and it is still bound to the log. */
  saved?: number;
  /** Checkpoints deleted because they were damaged or no longer bound to the log, or a directory not readable. */
  discarded: DiscardedCheckpoint[];
}

interface SegmentPrefix {
  name: string;
  /** Covered bytes from the start of the segment; they end with LF. */
  bytes: number;
  /** Covered lines. */
  lines: number;
  sha256: string;
}

interface Meta {
  format: string;
  ns: string;
  count: number;
  /** Header hash of record count - 1. */
  head: string;
  audit: boolean;
  segments: SegmentPrefix[];
}

interface Body {
  records: ReplayRecord[];
  state: AlayaState;
}

/** Where reading starts: segment index, byte offset and lines before it there, and the line counts of the closed segments before it. */
interface Start {
  segment: number;
  offset: number;
  line: number;
  closed: number[];
}

/** Entries read, and per segment the committed bytes and lines. */
interface Read {
  entries: LogEntry[];
  segments: { bytes: number; lines: number }[];
}

/** Segment files of a namespace as read once: every later step uses these bytes. */
export interface LogBytes {
  names: string[];
  data: Buffer[];
}

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const mac = (key: Uint8Array, text: string) => createHmac("sha256", key).update(text).digest("hex");

function readBytes(root: string, ns: string): LogBytes {
  const names = listSegments(root, ns);
  return { names, data: names.map((n) => readSegmentBytes(root, ns, n)) };
}

/**
 * Committed records from a position on, with the checks of loadNamespace (src/log/reader.ts): segment
 * sequence, torn tail only at the end of the last segment, strict line, schema, namespace, seq, prev chain,
 * header hash, payload commit. null on anything else; the caller then replays through the log reader, which
 * reports the error.
 */
function readFrom(ns: string, log: LogBytes, start: Start, seq: number, prev: string | null): Read | null {
  const entries: LogEntry[] = [];
  const ends: { bytes: number; lines: number }[] = [];
  for (let i = 0; i < log.names.length; i++) {
    const name = log.names[i] as string;
    if (name !== segmentName(i + 1)) return null;
    const data = log.data[i] as Buffer;
    const last = i === log.names.length - 1;
    if (i < start.segment) {
      ends.push({ bytes: data.length, lines: start.closed[i] ?? 0 });
      continue;
    }
    const from = i === start.segment ? start.offset : 0;
    const before = i === start.segment ? start.line : 0;
    const { lines, tail } = splitLines(data.subarray(from));
    if (tail && !last) return null;
    if (before + lines.length === 0 && !last) return null;
    for (const [j, bytes] of lines.entries()) {
      const parsed = parseLine(bytes);
      if (!parsed.ok) return null;
      const e = toEntry(parsed.value, { segment: name, line: before + j + 1 });
      if (e.header.ns !== ns || e.seq !== seq + entries.length || e.header.prev !== prev) return null;
      if (headerHash(e.header as unknown as { [k: string]: Json }) !== e.header.hash) return null;
      if (e.kind === "live" && payloadCommit(e.salt, e.payload as unknown as Json) !== e.header.payload_commit) return null;
      prev = e.header.hash;
      entries.push(e);
    }
    ends.push({ bytes: data.length - (tail?.length ?? 0), lines: before + lines.length });
  }
  return { entries, segments: ends };
}

function checkpointDir(opts: CheckpointOptions, ns: string): string {
  assertNs(ns);
  return join(opts.dir, ns);
}

/**
 * Entries of a namespace's checkpoint directory; [] when it does not exist. When it cannot be read (not a
 * directory, no permission), pruneCheckpoints throws and a replay treats it as holding no checkpoints.
 */
function listDir(dir: string, discarded: DiscardedCheckpoint[], strict: boolean): string[] {
  try {
    return readdirSync(dir);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return [];
    if (strict) throw new Error(`cannot read checkpoint directory: ${code ?? (e as Error).message}`, { cause: e });
    discarded.push({ file: ".", reason: `directory unreadable (${code ?? "error"}); no checkpoint used` });
    return [];
  }
}

/** Checkpoint files among directory entries, newest first. */
function checkpointsIn(entries: readonly string[]): { file: string; count: number }[] {
  return entries
    .map((f) => ({ file: f, m: FILE.exec(f) }))
    .filter((x): x is { file: string; m: RegExpExecArray } => x.m !== null)
    .map((x) => ({ file: x.file, count: Number(x.m[1]) }))
    .sort((a, b) => b.count - a.count);
}

/** The text of a checkpoint file: MAC, then the meta line, then the body line. */
function split(text: string, key: Uint8Array): { meta: string; body: string } | string {
  const a = text.indexOf("\n");
  const b = text.indexOf("\n", a + 1);
  if (a !== 64 || b < 0 || !text.endsWith("\n")) return "truncated or malformed";
  const want = Buffer.from(mac(key, text.slice(a + 1)));
  const got = Buffer.from(text.slice(0, a));
  if (got.length !== want.length || !timingSafeEqual(got, want)) return "digest mismatch";
  return { meta: text.slice(a + 1, b), body: text.slice(b + 1, -1) };
}

/** Why a checkpoint is not bound to this log as read (its file is then deleted), or null when it is. */
function bindingProblem(meta: Meta, ns: string, log: LogBytes, file: string): string | null {
  if (meta.format !== CHECKPOINT_FORMAT) return "format";
  if (meta.ns !== ns || file !== fileName(meta.count) || meta.count < 1) return "names another namespace or position";
  if (meta.segments.length === 0 || meta.segments.length > log.names.length) return "segments missing";
  for (const [i, s] of meta.segments.entries()) {
    const data = log.data[i];
    const lastCovered = i === meta.segments.length - 1;
    if (s.name !== log.names[i] || !data) return `segment ${s.name} missing`;
    // A covered segment before the last one is closed: it may not have grown. A purge shows up as changed bytes.
    if ((lastCovered ? data.length < s.bytes : data.length !== s.bytes) || sha256(data.subarray(0, s.bytes)) !== s.sha256) return `segment ${s.name} changed`;
  }
  return null;
}

function parseMeta(text: string): Meta | null {
  try {
    const m = JSON.parse(text) as Meta;
    return typeof m === "object" && m !== null && Array.isArray(m.segments) && typeof m.count === "number" && typeof m.head === "string" ? m : null;
  } catch {
    return null;
  }
}

/** A purge record among `entries` that names a record below `count` (its tombstones may not be written yet). */
function purgesBelow(entries: readonly LogEntry[], count: number): boolean {
  return entries.some((e) => e.kind === "live" && e.type === "purge" && [...(e.payload.targets ?? []), ...e.payload.cascade].some((s) => s < count));
}

/** Where the lines after a checkpoint start. */
function after(meta: Meta): Start {
  const s = meta.segments.at(-1) as SegmentPrefix;
  return { segment: meta.segments.length - 1, offset: s.bytes, line: s.lines, closed: meta.segments.map((x) => x.lines) };
}

interface Candidate {
  file: string;
  meta: Meta;
  body: string;
}

const keyOf = (opts: CheckpointOptions): Uint8Array | undefined => (opts.key && opts.key.length >= MIN_KEY_BYTES ? opts.key : undefined);

/** Why a bound checkpoint must still go because of the lines after it, or null: they do not read, or a purge names a covered record. */
function suffixProblem(ns: string, log: LogBytes, meta: Meta): string | null {
  const rest = readFrom(ns, log, after(meta), meta.count, meta.head);
  if (rest === null) return "log after it does not read cleanly";
  return purgesBelow(rest.entries, meta.count) ? "a later purge names a covered record" : null;
}

/**
 * Check every checkpoint of a namespace against the log bytes; delete the ones that are damaged or no longer
 * bound (so nothing a purge erased survives in them), and partial files. Returns the usable ones, newest first.
 */
function sweep(dir: string, ns: string, log: LogBytes, key: Uint8Array, discarded: DiscardedCheckpoint[], strict: boolean): Candidate[] {
  const entries = listDir(dir, discarded, strict);
  // Partial files hold log text too; a write still in progress elsewhere then fails its rename, which only costs a later replay time.
  for (const f of entries.filter((x) => TMP.test(x))) discard(join(dir, f), f, "unfinished write", discarded, strict);
  const out: Candidate[] = [];
  for (const { file } of checkpointsIn(entries)) {
    const path = join(dir, file);
    let reason: string | null;
    let cand: Candidate | undefined;
    try {
      const parts = split(readFileSync(path, "utf8"), key);
      if (typeof parts === "string") reason = parts;
      else {
        const meta = parseMeta(parts.meta);
        reason = meta ? (bindingProblem(meta, ns, log, file) ?? suffixProblem(ns, log, meta)) : "malformed meta";
        if (meta && reason === null) cand = { file, meta, body: parts.body };
      }
    } catch (e) {
      reason = `unreadable: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`;
    }
    if (reason === null && cand) {
      out.push(cand);
      continue;
    }
    discard(path, file, reason ?? "unknown", discarded, strict);
  }
  return out;
}

function discard(path: string, file: string, reason: string, discarded: DiscardedCheckpoint[], strict: boolean): void {
  try {
    rmSync(path, { force: true });
  } catch (e) {
    // A file a purge made invalid must not stay: pruneCheckpoints fails loudly, a replay only reports it.
    if (strict) throw new Error(`could not delete checkpoint ${file}: ${(e as Error).message}`, { cause: e });
    discarded.push({ file, reason: `${reason}; delete failed` });
    return;
  }
  discarded.push({ file, reason });
}

/**
 * Delete every checkpoint of a namespace that is damaged or no longer bound to the log (after a purge: every
 * checkpoint covering a purged line, or named by a purge record whose tombstones are not written yet), partial
 * files, and the oldest beyond `keep`. Without a key nothing can be authenticated, so every checkpoint goes.
 * Throws when the directory cannot be read or such a file cannot be deleted.
 */
export function pruneCheckpoints(root: string, ns: string, opts: CheckpointOptions): DiscardedCheckpoint[] {
  const dir = checkpointDir(opts, ns);
  const discarded: DiscardedCheckpoint[] = [];
  const key = keyOf(opts);
  if (!key) {
    for (const f of listDir(dir, discarded, true).filter((x) => FILE.test(x) || TMP.test(x))) discard(join(dir, f), f, "no key: cannot authenticate", discarded, true);
    return discarded;
  }
  sweep(dir, ns, readBytes(root, ns), key, discarded, true);
  trim(dir, opts.keep ?? 2, discarded, true);
  return discarded;
}

function trim(dir: string, keep: number, discarded: DiscardedCheckpoint[], strict: boolean): void {
  for (const { file } of checkpointsIn(listDir(dir, discarded, strict)).slice(Math.max(1, keep))) discard(join(dir, file), file, "older than the newest kept", discarded, strict);
}

/**
 * Replay a namespace from its newest usable checkpoint (or from scratch), then write a new checkpoint when
 * enough records were applied. The result is the projection a replay from scratch (replayNamespace) gives;
 * a log that does not read cleanly throws exactly as replayNamespace does. Without a key this is
 * replayNamespace: no checkpoint is read or written.
 */
export function replayNamespaceCheckpointed(root: string, ns: string, opts: CheckpointOptions): CheckpointReplay {
  if (!keyOf(opts)) return { alaya: replayNamespace(root, ns, opts), from: 0, discarded: [] };
  return replayFromLogBytes(root, ns, opts, readBytes(root, ns));
}

/**
 * replayNamespaceCheckpointed over log bytes read earlier. Exported for tests only (not from the package): a
 * reader that read the log before a purge and writes its checkpoint after it.
 */
export function replayFromLogBytes(root: string, ns: string, opts: CheckpointOptions, log: LogBytes): CheckpointReplay {
  const key = keyOf(opts);
  if (!key) return { alaya: replayNamespace(root, ns, opts), from: 0, discarded: [] };
  const dir = checkpointDir(opts, ns);
  const audit = opts.audit ?? false;
  const discarded: DiscardedCheckpoint[] = [];
  for (const c of sweep(dir, ns, log, key, discarded, false)) {
    if (c.meta.audit !== audit) continue; // written under other options: valid, but not for this replay
    const rest = readFrom(ns, log, after(c.meta), c.meta.count, c.meta.head);
    if (rest === null) break; // sweep read it already; kept for the type
    let alaya: Alaya;
    let records: ReplayRecord[];
    try {
      const body = JSON.parse(c.body) as Body;
      if (body.records.length !== c.meta.count) throw new RangeError("record count");
      alaya = Alaya.restore(body.records, body.state, opts);
      records = body.records;
    } catch (e) {
      discard(join(dir, c.file), c.file, `does not restore: ${(e as Error).message}`, discarded, false);
      continue;
    }
    const suffix = rest.entries.map(toReplayRecord);
    try {
      for (const r of suffix) alaya.apply(r);
    } catch {
      break; // the projection refuses the log: replay from scratch throws the same error
    }
    return finish(root, dir, ns, log, rest, records.concat(suffix), alaya, c.meta.count, opts, key, discarded);
  }
  const all = readFrom(ns, log, { segment: 0, offset: 0, line: 0, closed: [] }, 0, null);
  // Damage, or a writer between listing and reading: the log reader decides, and nothing is cached.
  if (all === null) return { alaya: autoPrune(replayNamespace(root, ns, opts), root, ns, opts), from: 0, discarded };
  const records = all.entries.map(toReplayRecord);
  const alaya = new Alaya(opts);
  try {
    for (const r of records) alaya.apply(r);
  } catch {
    return { alaya: autoPrune(replayNamespace(root, ns, opts), root, ns, opts), from: 0, discarded };
  }
  return finish(root, dir, ns, log, all, records, alaya, 0, opts, key, discarded);
}

/**
 * Prune the namespace's checkpoints the moment the projection applies a purge record that makes it stale, so a
 * host that keeps applying records to it needs no call of its own for that purge. A failure is left to the next
 * replay or prune (a listener cannot change what apply did).
 */
function autoPrune(alaya: Alaya, root: string, ns: string, opts: CheckpointOptions): Alaya {
  alaya.onStale(() => void pruneCheckpoints(root, ns, opts));
  return alaya;
}

/** Write a checkpoint of `alaya` (built from `records`, the lines of `log` up to the end of `read`) when due. */
function finish(root: string, dir: string, ns: string, log: LogBytes, read: Read, records: ReplayRecord[], alaya: Alaya, from: number, opts: CheckpointOptions, key: Uint8Array, discarded: DiscardedCheckpoint[]): CheckpointReplay {
  const count = alaya.nextSeq;
  const out: CheckpointReplay = { alaya: autoPrune(alaya, root, ns, opts), from, discarded };
  if (alaya.isStale || count === 0 || records.length !== count || count - from < Math.max(1, opts.every ?? 1024)) return out;
  const last = read.entries.at(-1);
  if (!last) return out;
  const n = log.names.indexOf(last.segment) + 1;
  const segments: SegmentPrefix[] = log.names.slice(0, n).map((name, i) => {
    const end = read.segments[i] as { bytes: number; lines: number };
    return { name, bytes: end.bytes, lines: end.lines, sha256: sha256((log.data[i] as Buffer).subarray(0, end.bytes)) };
  });
  const meta: Meta = { format: CHECKPOINT_FORMAT, ns, count, head: last.header.hash, audit: opts.audit ?? false, segments };
  const file = fileName(count);
  const path = join(dir, file);
  try {
    const body: Body = { records, state: alaya.checkpointState() };
    const content = `${JSON.stringify(meta)}\n${JSON.stringify(body)}\n`;
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `${file}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      writeFileSync(tmp, `${mac(key, content)}\n${content}`);
      renameSync(tmp, path);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  } catch {
    return out; // a cache that cannot be written is only a slower next replay
  }
  // The log may have changed since it was read (a purge, then a prune that could not see this file yet): check
  // the new file against the log as it is now. If the purge's tombstones land after this check, the file
  // already exists then, and the prune that follows the purge deletes it.
  let problem: string | null;
  try {
    const now = readBytes(root, ns);
    problem = bindingProblem(meta, ns, now, file) ?? suffixProblem(ns, now, meta);
  } catch (e) {
    problem = `log unreadable: ${(e as Error).message}`;
  }
  if (problem !== null) {
    discard(path, file, `the log changed while it was written: ${problem}`, discarded, false);
    return out;
  }
  out.saved = count;
  trim(dir, opts.keep ?? 2, discarded, false);
  return out;
}
