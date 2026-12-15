// Host-side dream runner (spec/README.md sections 5 and 7).
//
// One round: read the base (projection, read range, base seeds), hand them to
// the backend, keep only the proposal fields the runner knows (proposal.ts),
// assign batch_id / change_id / seed ids and fill base_version and
// target_content from the base, compute the trust ceiling, let the projection
// judge every change (Alaya.judgeDream: src/rules.ts evaluateChange plus the
// habit template), write the dream record, then the switch the projection
// plans (Alaya.planSwitch). No rule is restated here.
//
// Failure leaves the projection as it was: the backend call, the output check
// and the judging happen before anything is written; the dream record has no
// effect until its switch is written; a dream record whose switch could not be
// written is closed by the next run with a switch that voids its accepted
// changes, so a failed round can never take effect later.
//
// Optimistic concurrency: online writes may land while the backend runs (it is
// asynchronous; the host keeps using the same writer). If the log moved at all
// during the call (new records, or tombstones of a purge), the output is
// discarded unwritten: otherwise the new records would fall between the range
// and the dream record and never be read, and text a purge erased meanwhile
// could come back through the proposals. With the default range the round is
// then redone once from the same range start to the new end of the log; if the
// log moves again, the run returns `log_advanced`. With an explicit range the
// caller's `to_seq` is a limit the run never exceeds, so there is no redo: it
// returns `log_advanced` at once. Because nothing is awaited between the check
// and the switch, a target cannot move after the base was read in a written
// round; the rules still judge each change against the projection at the dream
// record.
//
// Route A (verify-round.ts): with a verifier, the changes that still lack a
// relevance or contradiction check are sent to it after the ids are assigned:
// a second await, followed by the same log-moved check. Before the first call
// the dream record is checked in its largest possible form, so a record the
// log would refuse costs no call and leaves no check. Only then are the check
// records written, right before the dream record, with nothing awaited in
// between.
import { replayLog, toReplayRecord } from "../alaya/index.js";
import type { Alaya, Seed } from "../alaya/index.js";
import { subjectsNamedIn } from "../belief/index.js";
import type { Subject } from "../belief/index.js";
import type { Json } from "../jcs.js";
import { LogError } from "../log/index.js";
import type { DreamChange, DreamPayload, LogEntry, LogWriter } from "../log/index.js";
import { minTrust } from "../rules.js";
import type { Trust } from "../rules.js";
import type { DreamBackend, DreamInput, DreamInputRecord } from "./backend.js";
import { failureOf, failureSummary } from "./backends/http.js";
import { DreamError } from "./errors.js";
import { parseOutput } from "./proposal.js";
import { callVerifiers, dreamRefusal, writeChecks } from "./verify-round.js";
import type { VerifiedCheck, VerifierBudget, VerifierCalls } from "./verify-round.js";
import type { VerifierBackend } from "./verify.js";

/** Log schema: a dream record lists at most this many base seeds. */
export const MAX_BASE_SEEDS = 1024;
/** Default limit on what one backend call is given: UTF-8 bytes of the input serialized as JSON. */
export const DEFAULT_MAX_INPUT_BYTES = 256 * 1024;
/** Default limit on verifier calls in one run (the redo round included). */
export const DEFAULT_MAX_VERIFIER_CALLS = 16;
/** Largest `maxVerifierCalls`: two checks for each of the 256 changes a round can have. */
export const MAX_VERIFIER_CALLS = 512;
const FN_ID = /^[a-z0-9][a-z0-9._-]{0,63}@[0-9]{1,9}$/;
/**
 * Most evidence messages a route A habit may have for its relevance check, which is given all of them (spec 11.15).
 * A habit create or update with more, `quotes` and a user ceiling loses its `quotes` and goes to route B (`rerouted`).
 * A runner constant, not a rule: nothing of it is logged.
 */
export const HABIT_VERIFY_MAX_MESSAGES = 32;

export interface DreamRunOptions {
  /** Read range; default: from the record after the last round (its dream record and the switch right behind it), or 0, to the end of the log. */
  range?: { from_seq: number; to_seq: number };
  /** Base seeds handed to the backend; default: every active seed. Only these can be targets. */
  baseSeeds?: string[];
  /**
   * Largest input one backend call may be given, in UTF-8 bytes of its JSON (default `DEFAULT_MAX_INPUT_BYTES`).
   * Input over the limit is refused (`input.too_large`) before anything is sent; it is never truncated.
   */
  maxInputBytes?: number;
  /**
   * Host-side verifier for promotion route A (spec section 5). Without one no check record is written, so a change
   * with `quotes` is rejected `promotion.relevance` and a change to a user seed `contradiction.check`.
   */
  verifier?: VerifierBackend;
  /**
   * Most verifier calls this run may make, over both rounds when the first is redone (default
   * `DEFAULT_MAX_VERIFIER_CALLS`, 0..`MAX_VERIFIER_CALLS`). Every call made counts, failed ones included; once
   * none is left the remaining checks are skipped (`verifier.cap`) and those changes are rejected as without a check.
   */
  maxVerifierCalls?: number;
}

export interface DreamRound {
  batch_id: string;
  /** seq of the dream record. */
  dream: number;
  /** seq of the switch record, null when no change could take effect. */
  switch: number | null;
  range: { from_seq: number; to_seq: number };
  ceiling: Trust;
  applied: string[];
  voided: string[];
  /** Route-B changes waiting for a user confirmation (they take effect only in a later switch). */
  pending: string[];
  rejected: { change_id: string; rule: string }[];
  /**
   * Proposals not turned into changes: index in the output and why. `target.unknown`: the target is not a base seed.
   * `seq.unknown`: a seq whose citation the belief or habit fields need names no log record; `path` is that field
   * (fixed names and indices, no model text). The other proposals of the output go on.
   */
  dropped: ({ proposal: number; reason: "target.unknown" } | { proposal: number; reason: "seq.unknown"; path: string })[];
  /** Output fields dropped before the record was built (ids, verdicts, labels, trust, ...). */
  discarded: string[];
  /**
   * Changes whose `quotes` the runner removed because the batch ceiling is below `user` (spec 11.15): self, other and
   * habit creates and updates, which then go to route B. For the host only: the dream record holds the stripped
   * changes and the removed seqs are written nowhere.
   */
  stripped: string[];
  /**
   * Habit creates and updates at a user ceiling whose `quotes` the runner removed because their evidence has more than
   * `HABIT_VERIFY_MAX_MESSAGES` messages, too many for the relevance check, which is given all of them (spec 11.15).
   * They go to route B like the `stripped` ones; a change is listed in one of the two only. For the host only: the
   * dream record holds the stripped change and nothing of this is logged.
   */
  rerouted: { change_id: string; reason: "habit.evidence_large" }[];
  /** Route A checks the changes needed: the check record written, or why none was (`skipped`). Empty without a verifier. */
  checks: VerifiedCheck[];
}

export interface DreamReport {
  /**
   * `written`: the rounds below were written. `idle`: nothing new to read. `log_advanced`: the log moved
   * while the backend ran on the last attempt too, so its output was discarded and nothing more was
   * written; run again later. An explicit `range` is never redone (the run would have to read past its
   * `to_seq`), so a log that moved gives `log_advanced` at once.
   */
  status: "written" | "idle" | "log_advanced";
  /** Dream records left without their switch by an earlier failed round, closed now (all accepted changes voided). */
  closed: number[];
  /** The rounds written: at most one. Empty when the range held nothing new, or the log moved. */
  rounds: DreamRound[];
}

const logWrite = (what: string, e: unknown): DreamError =>
  new DreamError("log.write", `${what}: ${e instanceof LogError ? e.message : String(e)}`, { cause: e });

function inputRecord(e: LogEntry): DreamInputRecord {
  // ref: the record's citation, which a habit/0 proposal lists in `sources` (spec sections 10, 11.8).
  const base = { seq: e.seq, type: e.type, ts: e.header.ts, ref: toReplayRecord(e).ref };
  return e.kind === "tombstone" ? { ...base, purged: true } : { ...base, purged: false, payload: e.payload as unknown as Json };
}

/** Close dream records whose accepted changes no switch has listed (a round that failed after its dream record). */
function closeDangling(writer: LogWriter): number[] {
  const closed: number[] = [];
  const dreams = writer.log().filter((e) => e.kind === "live" && e.type === "dream");
  if (dreams.length === 0) return closed;
  const a = replayLog(writer.log());
  for (const d of dreams) {
    const plan = a.planSwitch(d.seq);
    const ids = [...plan.applied, ...plan.voided];
    if (ids.length === 0) continue;
    let s: LogEntry;
    try {
      s = writer.appendSwitch({ op: "switch", target: d.seq, applied: [], voided: ids });
    } catch (e) {
      throw logWrite(`closing dream ${d.seq}`, e);
    }
    a.apply(toReplayRecord(s));
    closed.push(d.seq);
  }
  return closed;
}

/** Default range start: the record after the last dream record, and after the switch a round wrote right behind it. */
function afterLastRound(entries: readonly LogEntry[]): number {
  const d = entries.findLast((e) => e.type === "dream");
  if (d === undefined) return 0;
  const next = entries[d.seq + 1];
  return next?.kind === "live" && next.type === "switch" && next.payload.target === d.seq ? d.seq + 2 : d.seq + 1;
}

function baseOf(a: Alaya, ids: readonly string[] | undefined): Seed[] {
  if (ids === undefined) {
    const active = a.seeds().filter((s) => s.state === "active");
    if (active.length > MAX_BASE_SEEDS) throw new DreamError("input.invalid", `${active.length} active seeds; select at most ${MAX_BASE_SEEDS} as baseSeeds`);
    return active;
  }
  if (ids.length > MAX_BASE_SEEDS || new Set(ids).size !== ids.length) throw new DreamError("input.invalid", `baseSeeds must be at most ${MAX_BASE_SEEDS} distinct ids`);
  const out: Seed[] = [];
  for (const id of ids) {
    const s = a.seed(id);
    if (s === undefined) throw new DreamError("input.invalid", `base seed ${id} is not in the projection`);
    out.push(s);
  }
  return out;
}

/**
 * The registered subjects a dream input involves (spec 11.15, data minimisation: what is sent to the provider is
 * outside purge): those with a name that holds as a section 3 keyword, untruncated, in some string of the records or
 * the seeds (the rule `other.named` uses; the purge preview, `subjectMatch`, also counts the id and decodes escapes),
 * and the `subject` of every `other` seed. The rest stay registered: an `other` proposal's subject is judged against
 * the config, not against this list.
 */
function involvedSubjects(subjects: Subject[], records: readonly DreamInputRecord[], seeds: readonly Seed[]): Subject[] {
  const keep = new Set(subjectsNamedIn(subjects, [records, seeds]).map((s) => s.id));
  for (const s of seeds) {
    if (s.kind !== "other") continue;
    try {
      const v = JSON.parse(s.content) as unknown;
      if (typeof v === "object" && v !== null && !Array.isArray(v) && typeof (v as { subject?: unknown }).subject === "string") keep.add((v as { subject: string }).subject);
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
    }
  }
  return subjects.filter((s) => keep.has(s.id));
}

/** Live records turned into tombstones so far: a purge finishing without new records changes only this. */
const tombstones = (entries: readonly LogEntry[]): number => entries.reduce((n, e) => n + (e.kind === "tombstone" ? 1 : 0), 0);

/** A round whose output was discarded because the log moved while the backend ran; `range` is what it had read. */
interface Advanced {
  advanced: { from_seq: number; to_seq: number };
}

/** Anything written since `entries` was read: new records, or tombstones of a purge finishing. */
const moved = (writer: LogWriter, entries: readonly LogEntry[]): boolean => writer.nextSeq !== entries.length || tombstones(writer.log()) !== tombstones(entries);

/**
 * Throws `log.write` when the writer can no longer write (closed, its lock lost, or failed), before a model call
 * that would be paid for and then thrown away. An empty `appendObservations` runs the writer's own checks and
 * writes nothing.
 */
function assertCanWrite(writer: LogWriter): void {
  try {
    writer.appendObservations([]);
  } catch (e) {
    throw logWrite("writer", e);
  }
}

/**
 * A purge that is not finished: the user has asked for its records to be erased. Replay already refuses such a log
 * (a purge record naming live records leaves the projection stale), so none of it can be read; this check comes
 * before anything that replays it and names the cause.
 */
function assertNoPendingPurge(writer: LogWriter): void {
  const pending = writer.pendingPurge;
  if (pending !== null) throw new DreamError("purge.pending", `purge ${pending.purgeId} is unfinished (stage ${pending.stage}); finish it with completePurge() before a dream reads the log`);
}

async function round(writer: LogWriter, backend: DreamBackend, range: DreamRunOptions["range"], baseIds: readonly string[] | undefined, maxBytes: number, verifier: VerifierBackend | undefined, budget: VerifierBudget): Promise<DreamRound | Advanced | null> {
  // The redo passes here too: a purge may have got stuck while the backend ran.
  assertNoPendingPurge(writer);
  // --- read the base
  const entries = writer.log().slice();
  const base = replayLog(entries);
  const end = entries.length - 1;
  const from = range?.from_seq ?? afterLastRound(entries);
  const to = range?.to_seq ?? end;
  if (range !== undefined) {
    const ok = [from, to].every((s) => Number.isInteger(s)) && from >= 0 && from <= to && to <= end;
    if (!ok) throw new DreamError("input.invalid", `range ${from}..${to} is not within the log (0..${end})`);
  } else if (from > to) return null; // nothing new since the last dream record
  const seeds = baseOf(base, baseIds);
  const ids = seeds.map((s) => s.id);
  const snapshot = new Map(seeds.map((s) => [s.id, s]));
  const baseCeiling = base.dreamCeiling(from, to, ids);
  const baseSwitch = entries.findLast((e) => e.type === "switch")?.seq ?? null;
  // The backend gets its own copy: nothing it does to the input reaches host state.
  // `subjects`: the config in effect for the next record, which is the dream record's unless the log moves (and
  // then the output is discarded below), cut down to the subjects this input involves (spec 11.15).
  // `sent` stays on the host side (the backend gets a copy): the verifiers take an `other` item's names from it only.
  const records = entries.slice(from, to + 1).map(inputRecord);
  const sent = involvedSubjects(base.subjects(), records, seeds);
  const input: DreamInput = structuredClone({ ns: writer.ns, range: { from_seq: from, to_seq: to }, records, seeds, subjects: sent });
  // Refuse, never truncate: a silently shortened input would drop records the dream is supposed to have read.
  const bytes = Buffer.byteLength(JSON.stringify(input), "utf8");
  if (bytes > maxBytes) {
    throw new DreamError("input.too_large", `input is ${bytes} bytes, over the limit of ${maxBytes}; pass an explicit range (now records ${from}..${to}) or baseSeeds that fit, or raise maxInputBytes`);
  }

  // --- the model call: the first await of a round. A writer that can no longer write would throw its output away.
  assertCanWrite(writer);
  let raw: unknown;
  try {
    raw = await backend.propose(input);
  } catch (e) {
    // Fixed text only: a backend's (or its client library's) message often echoes the request or response body,
    // i.e. memory text, and hosts log errors. A DreamBackendError is kept as cause (its messages are built from
    // fixed text; see backends/http.ts); anything else thrown is dropped.
    throw new DreamError("backend.failed", `the backend call failed: ${failureSummary(e)}`, failureOf(e) === undefined ? undefined : { cause: e });
  }
  // Reading the output can run code of the backend's object (a getter), so the check comes after it: anything
  // written while the backend ran or its output was read (an online record, a purge, tombstones of a purge
  // finishing) invalidates the output: the new records would never be read, and text a purge erased since
  // could come back through the proposals. Nothing is written; the caller reads again.
  // Belief fields cite records by seq; their citations come from the log as read, so the model never copies one.
  const out = parseOutput(raw, (seq) => {
    const e = Number.isSafeInteger(seq) ? entries[seq] : undefined;
    return e === undefined ? undefined : toReplayRecord(e).ref;
  });
  if (moved(writer, entries)) return { advanced: { from_seq: from, to_seq: to } };

  // --- ids and changes; nothing is written until after the verifier calls
  const current = replayLog(writer.log());
  const batchId = current.nextBatchId();
  const dropped: DreamRound["dropped"] = [];
  const changes: Omit<DreamChange, "verdict">[] = [];
  out.proposals.forEach((p, i) => {
    if (p.unknownSeq !== undefined) {
      dropped.push({ proposal: i, reason: "seq.unknown", path: p.unknownSeq });
      return;
    }
    const target = p.target === undefined ? undefined : snapshot.get(p.target);
    if (p.op !== "create" && target === undefined) {
      dropped.push({ proposal: i, reason: "target.unknown" });
      return;
    }
    const change_id = `c${changes.length + 1}`;
    const c: Omit<DreamChange, "verdict"> = {
      change_id,
      op: p.op,
      seed_id: target ? target.id : `${batchId}.${change_id}`,
      base_version: target ? target.version : null,
      evidence: p.evidence,
    };
    if (target) c.target_content = target.content;
    if (p.op !== "invalidate") {
      c.kind = p.kind ?? target?.kind ?? "naming";
      c.content = p.content ?? "";
      c.conditions = p.conditions ?? [];
    }
    if (p.quotes !== undefined) c.quotes = p.quotes;
    if (p.contradicts !== undefined) c.contradicts = p.contradicts;
    changes.push(c);
  });
  // Written-time ceiling, only lowered: over the range and base seeds as the backend saw them and as they are now.
  const ceiling = minTrust([baseCeiling, current.dreamCeiling(from, to, ids)]);
  // Spec 11.15 (user decision of 2026-11-30): below a user ceiling route A is closed, so a self / other / habit
  // create or update keeping `quotes` could only be rejected `promotion.route`. The whole field is removed (an
  // empty list would still count as route A) before any judging and before the verifier calls are chosen, so the
  // change goes to route B and waits for the user. The dream record holds the stripped change, so replay and verify
  // recompute the same verdict; which changes were stripped is reported to the host only, never logged.
  const stripped: string[] = [];
  if (ceiling !== "user") {
    for (const c of changes) {
      if (c.op === "invalidate" || c.quotes === undefined || !(c.kind === "self" || c.kind === "other" || c.kind === "habit")) continue;
      delete c.quotes;
      stripped.push(c.change_id);
    }
  }
  // Spec 11.15 (user decision of 2026-12-04): a route A habit's relevance check is given its whole evidence. Over
  // HABIT_VERIFY_MAX_MESSAGES messages, the runner removes its quotes the same way, at the same point, so it goes to
  // route B and waits for the user instead of being checked. Whether a verifier is configured does not matter. A
  // change stripped above for the ceiling no longer has quotes, so it is never listed here too.
  const rerouted: DreamRound["rerouted"] = [];
  for (const c of changes) {
    if (c.kind !== "habit" || c.op === "invalidate" || c.quotes === undefined || c.evidence.length <= HABIT_VERIFY_MAX_MESSAGES) continue;
    delete c.quotes;
    rerouted.push({ change_id: c.change_id, reason: "habit.evidence_large" });
  }

  // --- route A verifiers: the second await of a round. They get only typed user messages and the proposal as data.
  // The log is unchanged since `entries` (checked above), so `entries` is the log the inputs are built from.
  // The verifier's id is read once: what is gated is what the check records name.
  let verifierId = "";
  if (verifier !== undefined) {
    try {
      verifierId = String(verifier.id);
    } catch {
      verifierId = ""; // not name@version: no call
    }
  }
  // Before the first call: a dream record the log would refuse (over the line limit even in its largest form)
  // fails the round as without a verifier, with no call made and no check written.
  // The writer is checked first: it may have been closed (or have failed) while the backend ran.
  const refuse = (worst: DreamChange[], seq: number): void => {
    assertCanWrite(writer);
    const why = dreamRefusal(writer.ns, seq, { batch_id: batchId, base_switch: baseSwitch, range: { from_seq: from, to_seq: to }, model: backend.model, ceiling, base_seeds: ids, changes: worst });
    if (why !== null) throw logWrite("dream record", new LogError("record.invalid", why));
  };
  // Before every paid call, not only the first: the writer may close, or the log move, during an earlier call.
  const proceed = (): boolean => {
    assertCanWrite(writer);
    return !moved(writer, entries);
  };
  const calls: VerifierCalls = verifier === undefined ? { answers: [], report: [] } : await callVerifiers(verifier, verifierId, entries, current, { batch_id: batchId, model: backend.model, ceiling }, changes, sent, refuse, budget, proceed);
  // A write during the calls (an online record, a config, a purge or its tombstones) discards the round as above:
  // its ids, ceiling and the verifiers' inputs were read before it, and erased text must not come back through a check.
  if (verifier !== undefined && moved(writer, entries)) return { advanced: { from_seq: from, to_seq: to } };

  // --- from here to the switch nothing is awaited, so no other write can come in between
  if (verifier !== undefined) {
    try {
      writeChecks(writer, current, verifierId, batchId, changes, calls);
    } catch (e) {
      throw logWrite("check record", e);
    }
  }
  const results = current.judgeDream({ batch_id: batchId, model: backend.model, ceiling, changes });
  const judged: DreamChange[] = changes.map((c, i) => {
    const r = results[i] ?? { verdict: "rejected" as const, rule: "batch.ids" };
    return r.verdict === "rejected" ? { ...c, verdict: "rejected", rule: r.rule ?? "rejected" } : { ...c, verdict: r.verdict };
  });
  const payload: DreamPayload = { batch_id: batchId, base_switch: baseSwitch, range: { from_seq: from, to_seq: to }, model: backend.model, ceiling, base_seeds: ids, changes: judged };

  let dream: LogEntry;
  try {
    dream = writer.appendDream(payload);
  } catch (e) {
    throw logWrite("dream record", e);
  }
  current.apply(toReplayRecord(dream));
  const plan = current.planSwitch(dream.seq);
  let sw: number | null = null;
  if (plan.applied.length + plan.voided.length > 0) {
    try {
      sw = writer.appendSwitch({ op: "switch", target: dream.seq, applied: plan.applied, voided: plan.voided }).seq;
    } catch (e) {
      throw logWrite(`switch for dream ${dream.seq}`, e);
    }
  }

  return {
    batch_id: batchId,
    dream: dream.seq,
    switch: sw,
    range: payload.range,
    ceiling,
    applied: plan.applied,
    voided: plan.voided,
    pending: judged.filter((c) => c.verdict === "pending").map((c) => c.change_id),
    rejected: judged.filter((c) => c.verdict === "rejected").map((c) => ({ change_id: c.change_id, rule: c.rule ?? "" })),
    dropped,
    discarded: out.discarded,
    stripped,
    rerouted,
    checks: calls.report,
  };
}

/** Writers a run is in progress on: two runs on one writer would build batches on the same base. */
const running = new WeakSet<LogWriter>();

/**
 * Run one dream: close dream records an earlier failed round left without a
 * switch, then run a round. When the log moved while the backend ran, its
 * output is discarded unwritten; with the default range the round is redone
 * once, from the same range start to the new end of the log, and a second move
 * returns `log_advanced` with nothing more written. With an explicit `range`
 * there is no redo (it would read past the caller's `to_seq`): `log_advanced`
 * at once. The writer must be the namespace's open writer; the host may keep
 * appending through it while the backend runs, but only one run per writer at
 * a time (a second concurrent call throws `busy`).
 */
export async function runDream(writer: LogWriter, backend: DreamBackend, opts: DreamRunOptions = {}): Promise<DreamReport> {
  if (!FN_ID.test(backend.model)) throw new DreamError("backend.model", `model id ${JSON.stringify(backend.model)} is not name@version`);
  if (running.has(writer)) throw new DreamError("busy", "a dream run is already in progress on this writer");
  const maxBytes = opts.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new DreamError("input.invalid", `maxInputBytes must be a positive integer, got ${String(maxBytes)}`);
  const maxCalls = opts.maxVerifierCalls ?? DEFAULT_MAX_VERIFIER_CALLS;
  if (!Number.isSafeInteger(maxCalls) || maxCalls < 0 || maxCalls > MAX_VERIFIER_CALLS) throw new DreamError("input.invalid", `maxVerifierCalls must be an integer 0..${MAX_VERIFIER_CALLS}`);
  const budget: VerifierBudget = { left: maxCalls };
  running.add(writer);
  const rounds: DreamRound[] = [];
  try {
    // Before closing dangling batches, which replays the log.
    assertNoPendingPurge(writer);
    const closed = closeDangling(writer);
    let range = opts.range;
    let redone = false;
    for (;;) {
      const r = await round(writer, backend, range, opts.baseSeeds, maxBytes, opts.verifier, budget);
      if (r === null) return { status: "idle", closed, rounds };
      if (!("advanced" in r)) {
        rounds.push(r);
        return { status: "written", closed, rounds };
      }
      if (opts.range !== undefined || redone) return { status: "log_advanced", closed, rounds };
      redone = true;
      range = { from_seq: r.advanced.from_seq, to_seq: writer.nextSeq - 1 };
    }
  } finally {
    running.delete(writer);
  }
}
