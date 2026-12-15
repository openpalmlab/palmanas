// Whole-log verify (spec/README.md sections 2 and 6): every result that depends
// only on the log. Unlike the reader it never stops at the first problem; it
// reports each finding with its segment and line.
//
// Results that need projection rules (cascade_mismatch, cascade_unverifiable,
// verdict_mismatch, ceiling_too_high, bad_switch_change) are not computed here:
// the projection plugs them in through `extensions`, together with the checks
// it could not run.
import { canonicalize, headerHash, payloadCommit } from "../jcs.js";
import { checkRetractTarget, verifyBatchIds } from "../rules.js";
import type { Json } from "../jcs.js";
import { occurredAtOk } from "./event-time.js";
import { listSegments, segmentName, segmentNumber } from "./layout.js";
import { parseLine, splitLines, toEntry } from "./line.js";
import { readSegmentBytes } from "./reader.js";
import { PURGEABLE } from "./types.js";
import type { LiveEntry, LogEntry, PayloadByType } from "./types.js";

/** Results decided from the log alone. `malformed_line` is not named by the spec (see PR notes). */
export type LogVerifyResult =
  | "chain_broken"
  | "payload_mismatch"
  | "unauthorized_tombstone"
  | "incomplete_purge"
  | "duplicate_batch"
  | "bad_retract_target"
  | "bad_occurred_at"
  | "malformed_line"
  | "non_canonical_line";

/** Results that need projection rules; supplied by a VerifyExtension. */
export type ProjectionVerifyResult = "cascade_mismatch" | "cascade_unverifiable" | "verdict_mismatch" | "ceiling_too_high" | "bad_switch_change";

export type VerifyResult = LogVerifyResult | ProjectionVerifyResult;

export interface Finding<R extends VerifyResult = VerifyResult> {
  result: R;
  segment: string;
  line: number;
  /** seq of the record on that line, when it could be read. */
  seq?: number;
  detail: string;
}

/** A check an extension could not run, and why (for example a verdict whose inputs were purged since). */
export interface SkippedCheck {
  check: string;
  /** The record concerned, when there is one. */
  seq?: number;
  reason: string;
}

/** What an extension reports: its findings, and the checks it skipped. */
export interface ExtensionReport {
  findings: Finding<ProjectionVerifyResult>[];
  notEvaluated: SkippedCheck[];
}

/** Extension point for projection-dependent checks (P1b). `run` may return findings alone (nothing skipped). */
export interface VerifyExtension {
  name: string;
  run(entries: readonly LogEntry[]): Finding<ProjectionVerifyResult>[] | ExtensionReport;
}

/**
 * States a live namespace passes through normally, reported but not errors:
 * `uncommitted_tail`: the last segment ends in bytes without LF (an append in
 * progress, or one a crash cut short; the next writer truncates it);
 * `empty_last_segment`: the last segment has no lines yet (a writer created it
 * and has not appended, or crashed in between; the next append fills it).
 * Readers and the writer treat both the same way (spec section 7).
 */
export interface Notice {
  status: "uncommitted_tail" | "empty_last_segment";
  segment: string;
  line: number;
  detail: string;
}

export interface VerifyReport {
  /**
   * true when there are no findings; notices do not count. "Checked and
   * clean" needs notEvaluated to be empty as well.
   */
  ok: boolean;
  findings: Finding[];
  notices: Notice[];
  /**
   * Checks an extension could not run, each with the extension's name, the
   * record and the reason. Without any extension it holds one entry
   * (extension "", check "projection"): the projection-dependent results were
   * not checked.
   */
  notEvaluated: (SkippedCheck & { extension: string })[];
  /** Every readable record, in seq order (unreadable lines are left out). */
  entries: LogEntry[];
}

export interface VerifyOptions {
  extensions?: readonly VerifyExtension[];
}

type Purge = LiveEntry & { type: "purge"; payload: PayloadByType["purge"] };

function seqOf(value: { [k: string]: Json }): number | undefined {
  const h = value.header;
  if (h === null || typeof h !== "object" || Array.isArray(h)) return undefined;
  return typeof h.seq === "number" ? h.seq : undefined;
}

export function verifyLog(root: string, ns: string, opts: VerifyOptions = {}): VerifyReport {
  const findings: Finding[] = [];
  const notices: Notice[] = [];
  const add = (result: LogVerifyResult, at: { segment: string; line: number }, detail: string, seq?: number) =>
    findings.push(seq === undefined ? { result, segment: at.segment, line: at.line, detail } : { result, segment: at.segment, line: at.line, seq, detail });

  // seq -> entry; null for an unreadable line (its seq is its position in the log).
  const slots: (LogEntry | null)[] = [];
  const untrusted = new Set<number>(); // records whose payload does not match its commit
  let prev: { hash: string; ts: string } | null | undefined = null; // undefined: previous line unreadable

  const names = listSegments(root, ns);
  names.forEach((name, i) => {
    const last = i === names.length - 1;
    if (name !== segmentName(i + 1)) add("chain_broken", { segment: name, line: 1 }, `segment out of sequence; expected ${segmentName(i + 1)}`);
    const { lines, tail } = splitLines(readSegmentBytes(root, ns, name));
    if (lines.length === 0 && !tail) {
      if (last) notices.push({ status: "empty_last_segment", segment: name, line: 1, detail: "last segment has no records yet" });
      else add("chain_broken", { segment: name, line: 1 }, "empty segment before the last one");
    }
    lines.forEach((bytes, j) => {
      const at = { segment: name, line: j + 1 };
      const seq = slots.length;
      const parsed = parseLine(bytes);
      if (!parsed.ok) {
        add("malformed_line", at, parsed.reason);
        slots.push(null);
        prev = undefined;
        return;
      }
      // A stored line is exactly the JCS of the record it holds (spec section 1). Hashes
      // cover JCS forms only, so without this check a byte edit that keeps the parsed
      // value (key order, escape spelling, spacing) would go unnoticed.
      if (!Buffer.from(canonicalize(parsed.value), "utf8").equals(bytes)) {
        add("non_canonical_line", at, "line is not the JCS canonical form of its record", seqOf(parsed.value));
      }
      const e = toEntry(parsed.value, at);
      const broken: string[] = [];
      if (e.header.ns !== ns) broken.push(`ns ${e.header.ns} is not ${ns}`);
      if (e.seq !== seq) broken.push(`seq ${e.seq}, expected ${seq}`);
      if (prev !== undefined && e.header.prev !== (prev?.hash ?? null)) broken.push("prev does not match the previous hash");
      if (headerHash(e.header as unknown as { [k: string]: Json }) !== e.header.hash) broken.push("hash does not match the header");
      if (prev && e.header.ts < prev.ts) broken.push("ts goes backwards");
      if (broken.length > 0) add("chain_broken", at, broken.join("; "), e.seq);
      if (e.kind === "live" && payloadCommit(e.salt, e.payload as unknown as Json) !== e.header.payload_commit) {
        add("payload_mismatch", at, "payload_commit does not match salt and payload", e.seq);
        untrusted.add(seq);
      }
      slots.push(e);
      prev = { hash: e.header.hash, ts: e.header.ts };
    });
    if (tail) {
      const at = { segment: name, line: lines.length + 1 };
      if (last) notices.push({ status: "uncommitted_tail", ...at, detail: `${tail.length} bytes after the last LF (append in progress or cut short)` });
      else add("malformed_line", at, "segment ends without LF but is not the last segment");
    }
  });

  const live = (s: number): LiveEntry | undefined => {
    const e = slots[s];
    return e && e.kind === "live" && !untrusted.has(s) ? e : undefined;
  };
  const named = (p: Purge): number[] => [...(p.payload.targets ?? []), ...p.payload.cascade];
  const purges = slots.filter((e): e is Purge => e !== null && e.kind === "live" && e.type === "purge" && !untrusted.has(e.seq));

  // Tombstone authorization (section 6).
  for (const e of slots) {
    if (!e || e.kind !== "tombstone") continue;
    const p = live(e.purgedBy);
    let why = "";
    if (!PURGEABLE.has(e.type)) why = `a ${e.type} record cannot be purged`;
    else if (e.purgedBy <= e.seq) why = `purged.by ${e.purgedBy} is not later than the record`;
    else if (!p || p.type !== "purge") why = `purged.by ${e.purgedBy} is not a live purge record`;
    else if (!named(p as Purge).includes(e.seq)) why = `purge record ${e.purgedBy} does not name seq ${e.seq}`;
    if (why) add("unauthorized_tombstone", e, why, e.seq);
  }

  // A record named by a purge must be a tombstone.
  for (const p of purges) {
    for (const s of named(p)) {
      const t = slots[s];
      if (s >= slots.length) add("incomplete_purge", p, `names seq ${s}, which does not exist`, p.seq);
      else if (t && t.kind === "live") add("incomplete_purge", t, `named by purge record ${p.seq} but still live`, t.seq);
    }
  }

  // Purge chains: part 0 then parts 1..parts-1, consecutive, one chain per purge_id.
  const seen = new Set<string>();
  let open: { head: Purge; next: number } | null = null;
  const closeOpen = () => {
    if (open && open.next < (open.head.payload.parts ?? 1)) {
      add("incomplete_purge", open.head, `purge ${open.head.payload.purge_id} has ${open.next} of ${open.head.payload.parts ?? 1} parts`, open.head.seq);
    }
    open = null;
  };
  for (const e of slots) {
    const p = e && e.kind === "live" && e.type === "purge" && !untrusted.has(e.seq) ? (e as Purge) : null;
    if (!p) {
      closeOpen();
      continue;
    }
    if (p.payload.part === 0) {
      closeOpen();
      if (seen.has(p.payload.purge_id)) add("incomplete_purge", p, `purge_id ${p.payload.purge_id} is used by an earlier chain`, p.seq);
      seen.add(p.payload.purge_id);
      open = { head: p, next: 1 };
    } else {
      const o = open as { head: Purge; next: number } | null;
      if (o && o.head.payload.purge_id === p.payload.purge_id && o.next === p.payload.part) o.next += 1;
      else add("incomplete_purge", p, `continuation part ${p.payload.part} of ${p.payload.purge_id} out of place`, p.seq);
    }
    const o = open as { head: Purge; next: number } | null;
    if (o && o.next >= (o.head.payload.parts ?? 1)) open = null;
  }
  closeOpen();

  // Dream ids (spec section 5, verifyBatchIds): the n-th dream record must be b<n>
  // with change ids c1.., unless the writer rejected the whole batch for it. A
  // repeated batch_id is never the n-th value, so it is caught here too.
  let n = 0;
  for (const e of slots) {
    if (!e || e.type !== "dream") continue;
    n += 1;
    if (e.kind !== "live" || e.type !== "dream" || untrusted.has(e.seq)) continue;
    if (verifyBatchIds(n, e.payload) !== "ok") {
      add("duplicate_batch", e, `ids are not the host-assigned b${n} / c1..c${e.payload.changes.length} and the batch was not rejected with batch.ids`, e.seq);
    }
  }

  // Retract targets (spec section 1, checkRetractTarget): an earlier observation or perfume.
  const kinds = slots.flatMap((e) => (e ? [{ seq: e.seq, type: e.type }] : []));
  for (const e of slots) {
    if (!e || e.kind !== "live" || e.type !== "retract" || untrusted.has(e.seq)) continue;
    if (checkRetractTarget(kinds, e.payload.target, e.seq) !== "ok") {
      add("bad_retract_target", e, `target ${e.payload.target} is not an earlier observation or perfume`, e.seq);
    }
  }

  // Event time (spec section 12.1): occurred_at must not be later than the record's own ts. Only that line is
  // reported; the chain does not depend on it, and replay treats the value as absent (eventTime).
  for (const e of slots) {
    if (!e || e.kind !== "live" || e.type !== "observation" || untrusted.has(e.seq)) continue;
    const occ = e.payload.occurred_at;
    if (!occurredAtOk(e.header.ts, occ)) add("bad_occurred_at", e, `occurred_at ${String(occ)} is later than ts ${e.header.ts}`, e.seq);
  }

  const entries = slots.filter((e): e is LogEntry => e !== null);
  const notEvaluated: VerifyReport["notEvaluated"] = [];
  if ((opts.extensions ?? []).length === 0) {
    // Without an extension the projection-dependent results were not checked at all: never a clean-looking report.
    notEvaluated.push({
      extension: "",
      check: "projection",
      reason: "no projection extension: cascade_mismatch, cascade_unverifiable, verdict_mismatch, ceiling_too_high and bad_switch_change were not checked",
    });
  }
  for (const ext of opts.extensions ?? []) {
    const r = ext.run(entries);
    // Loops, not push(...): an extension may report any number of findings, and spreading that many arguments throws.
    for (const f of Array.isArray(r) ? r : r.findings) findings.push(f);
    if (!Array.isArray(r)) for (const n of r.notEvaluated) notEvaluated.push({ ...n, extension: ext.name });
  }

  findings.sort((a, b) => segmentNumber(a.segment) - segmentNumber(b.segment) || a.line - b.line);
  return { ok: findings.length === 0, findings, notices, notEvaluated, entries };
}
