// Host-side retraction interpreter (spec/README.md section 11.9). It turns a
// user's natural-language request ("forget the times I had coffee") into
// `retract` candidates and nothing else: it never writes the log, and neither
// the request nor the candidates are logged. The host checks every candidate,
// shows the survivors one per entry outside the agent channel, and writes a
// `retract` (reason user_request, requested_by user) only for the entries the
// user confirmed (`confirmRetractions`). The interpreter's input may hold
// untrusted text, so it can only propose; safety comes from that confirmation.
// `retract` stays host-only: nothing here is part of any agent-facing
// interface. FakeRetractInterpreter is the offline stand-in; a real model
// interpreter implements the same interface (a follow-up).
import { codePointLength } from "../conditions/text.js";
import type { LiveEntry, LogEntry, LogWriter } from "../log/index.js";
import { checkRetractTarget, escapeField } from "../rules.js";

/** Candidates one interpretation may return (section 11.9). */
export const MAX_RETRACT_CANDIDATES = 256;
/** Longest request text, in code points. */
export const MAX_RETRACT_REQUEST = 8192;
/** Longest candidate `reason`, in code points. */
export const MAX_RETRACT_REASON = 256;

/** A record the user may retract, as the interpreter sees it: live, not yet retracted. */
export interface RetractViewRecord {
  seq: number;
  type: "observation" | "perfume";
  ts: string;
  /** An observation's channel (with `/input_mode` when present); `perfume` for a perfume. */
  channel: string;
  /** The observation's text, or the perfume's input content. */
  content: string;
}

export interface RetractView {
  ns: string;
  records: RetractViewRecord[];
}

/** What an interpreter proposes: a target seq and why (free text, shown escaped, never logged). */
export interface RetractCandidate {
  target: number;
  reason: string;
}

export interface RetractInterpreter {
  /** `name@n`, for the host's own bookkeeping; not logged. */
  readonly id: string;
  /** Raw output; read as an array of `{ target, reason }`. */
  interpret(request: string, view: RetractView): Promise<unknown>;
}

/** Deterministic interpreter for tests: `script` returns whatever the test wants, malicious output included. */
export class FakeRetractInterpreter implements RetractInterpreter {
  readonly calls: { request: string; view: RetractView }[] = [];

  constructor(
    readonly id: string,
    private readonly script: (request: string, view: RetractView) => unknown,
  ) {}

  async interpret(request: string, view: RetractView): Promise<unknown> {
    this.calls.push({ request, view });
    return this.script(request, view);
  }
}

export type RetractErrorCode =
  /** The request text is not a string of 1..MAX_RETRACT_REQUEST code points. */
  | "request.invalid"
  /** The interpreter threw or rejected. */
  | "interpreter.failed"
  /** The output is not an array of at most 256 `{ target: integer, reason: string }`. */
  | "output.schema"
  /** A confirmed target was not among the candidates shown. */
  | "confirm.unknown"
  /** A confirmed target can no longer be retracted (purged, retracted meanwhile). */
  | "confirm.target";

export class RetractError extends Error {
  constructor(
    readonly code: RetractErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(`${code}: ${message}`, options);
    this.name = "RetractError";
  }
}

/** One candidate as the host shows it, every field from the log or the interpreter escaped (`escapeField`). */
export interface ShownRetractCandidate {
  target: number;
  type: "observation" | "perfume";
  ts: string;
  channel: string;
  /** The original text, escaped. */
  text: string;
  /** The interpreter's reason, escaped. */
  reason: string;
}

export interface RetractProposal {
  /** Checked candidates, by target seq, duplicates merged (first reason kept). */
  candidates: ShownRetractCandidate[];
  /** Targets dropped by the host's check: not an earlier observation or perfume, purged, or already retracted. */
  dropped: number[];
}

/** Seqs retracted by a retract record of the log (a retract is never a tombstone). */
function retractedIn(log: readonly LogEntry[]): Set<number> {
  const out = new Set<number>();
  for (const e of log) {
    if (e.kind !== "live" || e.type !== "retract") continue;
    const t = e.payload.target;
    if (checkRetractTarget(log, t, e.seq) === "ok") out.add(t);
  }
  return out;
}

/** The record at t if a retract written next may name it: an earlier, live, not yet retracted observation or perfume. */
function retractable(log: readonly LogEntry[], retracted: ReadonlySet<number>, t: number): RetractViewRecord | undefined {
  if (!Number.isSafeInteger(t) || t < 0 || checkRetractTarget(log, t, log.length) !== "ok" || retracted.has(t)) return undefined;
  const e = log[t];
  if (e === undefined || e.kind !== "live") return undefined;
  if (e.type === "observation") {
    const p = e.payload;
    return { seq: e.seq, type: "observation", ts: e.header.ts, channel: p.input_mode === undefined ? p.channel : `${p.channel}/${p.input_mode}`, content: p.content };
  }
  if (e.type === "perfume") return { seq: e.seq, type: "perfume", ts: e.header.ts, channel: "perfume", content: e.payload.input.content };
  return undefined;
}

function readCandidates(raw: unknown): RetractCandidate[] {
  let copy: unknown;
  try {
    copy = JSON.parse(JSON.stringify(raw) ?? "null") as unknown;
  } catch {
    // Fixed text: the copy's error message can name a key the interpreter chose.
    throw new RetractError("output.schema", "output is not JSON data");
  }
  if (!Array.isArray(copy)) throw new RetractError("output.schema", "output is not an array");
  if (copy.length > MAX_RETRACT_CANDIDATES) throw new RetractError("output.schema", `more than ${MAX_RETRACT_CANDIDATES} candidates`);
  return copy.map((c: unknown, i) => {
    const o = typeof c === "object" && c !== null && !Array.isArray(c) ? (c as Record<string, unknown>) : undefined;
    const target = o?.target;
    const reason = o?.reason;
    if (typeof target !== "number" || !Number.isSafeInteger(target)) throw new RetractError("output.schema", `candidates[${i}].target is not an integer`);
    if (typeof reason !== "string" || codePointLength(reason) > MAX_RETRACT_REASON) {
      throw new RetractError("output.schema", `candidates[${i}].reason is not a string of at most ${MAX_RETRACT_REASON} code points`);
    }
    return { target, reason };
  });
}

/**
 * Ask the interpreter for retract candidates and check them against the log as it is when the answer
 * arrives. Writes nothing. Throws RetractError (`request.invalid`, `interpreter.failed`, `output.schema`).
 */
export async function proposeRetractions(writer: LogWriter, interpreter: RetractInterpreter, request: string): Promise<RetractProposal> {
  if (typeof request !== "string" || request.length === 0 || codePointLength(request) > MAX_RETRACT_REQUEST) {
    throw new RetractError("request.invalid", `request must be a string of 1..${MAX_RETRACT_REQUEST} code points`);
  }
  const before = writer.log();
  const retractedBefore = retractedIn(before);
  const records: RetractViewRecord[] = [];
  for (let t = 0; t < before.length; t++) {
    const r = retractable(before, retractedBefore, t);
    if (r) records.push(r);
  }
  let raw: unknown;
  try {
    raw = await interpreter.interpret(request, structuredClone({ ns: writer.ns, records }));
  } catch (e) {
    throw new RetractError("interpreter.failed", "the interpreter failed", { cause: e });
  }
  const proposed = readCandidates(raw);
  // Checked against the log as it is now: a purge or retract written during the call drops its targets.
  const log = writer.log();
  const retracted = retractedIn(log);
  const candidates: ShownRetractCandidate[] = [];
  const dropped: number[] = [];
  const seen = new Set<number>();
  for (const c of proposed) {
    if (seen.has(c.target)) continue;
    seen.add(c.target);
    const r = retractable(log, retracted, c.target);
    if (!r) {
      dropped.push(c.target);
      continue;
    }
    candidates.push({ target: r.seq, type: r.type, ts: r.ts, channel: escapeField(r.channel), text: escapeField(r.content), reason: escapeField(c.reason) });
  }
  candidates.sort((a, b) => a.target - b.target);
  return { candidates, dropped };
}

/**
 * Write a `retract` (reason user_request, requested_by user) for each target the user confirmed, in seq order.
 * Every confirmed target must be a candidate of `proposal` and still retractable; otherwise nothing is written
 * (RetractError `confirm.unknown` / `confirm.target`). An empty confirmation writes nothing.
 */
export function confirmRetractions(writer: LogWriter, proposal: RetractProposal, confirmed: readonly number[]): LiveEntry[] {
  const shown = new Set(proposal.candidates.map((c) => c.target));
  const targets = [...new Set(confirmed)].sort((a, b) => a - b);
  for (const t of targets) if (!shown.has(t)) throw new RetractError("confirm.unknown", `target ${String(t)} was not shown to the user`);
  const log = writer.log();
  const retracted = retractedIn(log);
  for (const t of targets) if (!retractable(log, retracted, t)) throw new RetractError("confirm.target", `target ${t} can no longer be retracted`);
  return targets.map((target) => writer.appendRetract({ target, reason: "user_request", requested_by: "user" }));
}
