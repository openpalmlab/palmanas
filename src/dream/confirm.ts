// Route B host flow (spec/README.md sections 5 and 7): ask the user to confirm
// a pending dream change, then record the reply's verdict and the switch that
// lists it under `confirmations`. See ./README.md, "Route B".
//
// Nothing here restates a rule. Whether a confirmation is valid and whether the
// change can still take effect is decided by the projection (Alaya.planSwitch,
// i.e. src/rules.ts checkConfirmation plus the switch rules of section 7). For
// a clear reason before anything is written, the flow first replays the log
// into a throwaway projection, appends the records it is about to write
// (request, reply, verdict, switch) there, and reads what the projection says
// about that switch; the real records are written only when it says the
// change would take effect (or, once the user has confirmed, that it can no
// longer: then the switch voids it, which is final).
//
// Every entry point is synchronous: there is no await between reading the log
// and the last append, so no other write (an online record, a dream round's
// write, another confirmation) can land in between. A dream run whose backend
// call is in flight sees the log move and discards its output (runner.ts).
import { randomInt } from "node:crypto";
import { replayLog } from "../alaya/index.js";
import type { Alaya, ReplayRecord } from "../alaya/index.js";
import type { Json } from "../jcs.js";
import { payloadCommit } from "../jcs.js";
import { LogError } from "../log/index.js";
import type { LogEntry, LogWriter } from "../log/index.js";
import { trimSpace } from "../messages.js";
import { checkRetractTarget, CODE_MATCH, confirmCodeHash, confirmCodeHashIn, proposalOf, renderConfirmText } from "../rules.js";
import type { Change, ConfirmTemplate } from "../rules.js";

/** Code alphabet (spec section 5): A–H, J–N, P–Z, 2–9; no I, O, 0, 1. */
export const CONFIRM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const CONFIRM_CODE_LENGTH = 6;
/** Log schema: a request's `text` holds at most this many code points. */
export const MAX_CONFIRM_TEXT = 8192;

/** A one-time confirmation code from the CSPRNG. */
export function generateConfirmCode(): string {
  let code = "";
  for (let i = 0; i < CONFIRM_CODE_LENGTH; i++) code += CONFIRM_CODE_ALPHABET[randomInt(CONFIRM_CODE_ALPHABET.length)];
  return code;
}

export type ConfirmErrorCode =
  /** A purge is unfinished; the writer refuses every other write until it is completed. */
  | "purge.pending"
  /** The dream record is missing, not a dream record, or purged. */
  | "dream.invalid"
  /** The dream record has no such change, or its stored verdict is not `pending`. */
  | "change.not_pending"
  /** The batch's accepted changes were never listed by a switch (its round failed after the dream record); a dream run closes it. */
  | "batch.dangling"
  /** The batch was closed by a later dream run after its round failed: none of its changes takes effect. */
  | "batch.closed"
  /** A switch has already listed the change (confirmed before, or voided): each change takes effect at most once. */
  | "change.settled"
  /** The change can no longer take effect (rule from the projection in `rule`: base_version, evidence.invalid, create.exists, verdict, ...). */
  | "change.blocked"
  /** The rendered request would be over the schema's text limit: no request can be written, the change stays pending. */
  | "text.too_long"
  /** The request is missing, not a confirm_request, purged, or does not bind its change (rule `confirm.request`). */
  | "request.invalid"
  /** The request already has a verdict (a one-time code is spent), or a check record after it was purged, so it may have had one. */
  | "request.answered"
  /** The reply is missing, purged or retracted, not a typed user message, not a reply to this request, or not after it. */
  | "reply.invalid"
  /**
   * After the confirm_verdict was written, the switch the projection plans differs from the one simulated
   * before writing it. Not expected to happen (a bug in this flow); no switch is written. The verdict may
   * already be in the log: the next submitConfirmation of the same request and reply re-validates it from
   * the log and writes only the switch, or refuses.
   */
  | "switch.mismatch"
  /** The log refused or failed a write (LogError as cause). */
  | "log.write";

/** A confirmation step that was refused. Unless the code is `log.write` or `switch.mismatch`, nothing was written. */
export class ConfirmError extends Error {
  constructor(
    readonly code: ConfirmErrorCode,
    message: string,
    readonly rule?: string,
    options?: { cause?: unknown },
  ) {
    super(`${code}: ${message}`, options);
    this.name = "ConfirmError";
  }
}

/** What was written and what the host UI shows next to the code. Holds no secret: safe to log or keep. */
export interface ConfirmationRequest {
  /** seq of the confirm_request record: the host UI attaches the user's reply to it (`reply_to`). */
  request: number;
  dream: number;
  batch_id: string;
  change_id: string;
  /** The escaped fields as the host UI shows them, one per line (the logged text without its code-digest line). */
  display: string[];
  /** The logged request text (escaped host template; its last line is the code's salted hash). */
  text: string;
}

/** requestConfirmation's result: the request, and apart from it the code. */
export interface IssuedConfirmation {
  request: ConfirmationRequest;
  /**
   * The one-time code, in plaintext. Route it only to the user, in the host UI outside the agent channel,
   * next to `request.display`. Never forward it to the agent, a dream or a backend, and never write it to
   * the host's own logs, traces or diagnostics: the request record keeps only its salted hash. The user's
   * reply is the code in plaintext and is logged as a typed user observation (later dream input), by which
   * time the code is spent. The code is not secret from readers of the log (32^6 codes, spec section 5):
   * it counts only because only the host writes typed user replies and verdicts.
   */
  code: string;
}

export interface ConfirmationResult {
  /**
   * `accepted`: the reply was the code and the switch applied the change. `voided`: the reply was the code,
   * but the change could no longer take effect (`rule`), so the switch voided it for good. `denied`: the
   * reply was not the code; a `deny` verdict spends the request and nothing is switched (the change stays
   * pending; the host may issue a new request).
   */
  status: "accepted" | "voided" | "denied";
  request: number;
  reply: number;
  /** seq of the confirm_verdict record. */
  verdict: number;
  /** seq of the switch record; null when denied. */
  switch: number | null;
  /** Why the change was voided (the projection's rule). */
  rule?: string;
}

type Live = LogEntry & { kind: "live" };
const live = (e: LogEntry | undefined): e is Live => e?.kind === "live";
/** A live record's payload as plain JSON, for reading fields across payload types. */
const pl = (e: Live): { [k: string]: Json } => e.payload as unknown as { [k: string]: Json };
const strs = (v: Json | undefined): string[] => (Array.isArray(v) ? v.map(String) : []);
const obj = (v: Json | undefined): { [k: string]: Json } => (v !== null && typeof v === "object" && !Array.isArray(v) ? v : {});

function writeFailed(what: string, e: unknown): ConfirmError {
  return new ConfirmError("log.write", `${what}: ${e instanceof LogError ? e.message : String(e)}`, undefined, { cause: e });
}

/**
 * The contents of the change's `contradicts` messages, in order, as its request shows them (template v2,
 * `counterEvidence` in src/rules.ts); undefined when one is not a live observation record (purged).
 */
function counterOf(entries: readonly LogEntry[], change: Change): string[] | undefined {
  const out: string[] = [];
  for (const s of change.contradicts ?? []) {
    const e = entries[s];
    if (!live(e) || e.type !== "observation") return undefined;
    out.push(String(pl(e).content));
  }
  return out;
}

/** The pending change `changeId` of dream record `dreamSeq`, with the batch checks both entry points share. */
function pendingChange(entries: readonly LogEntry[], a: Alaya, dreamSeq: number, changeId: string): { batchId: string; change: Change } {
  const d = entries[dreamSeq];
  if (!Number.isSafeInteger(dreamSeq) || !live(d) || d.type !== "dream") throw new ConfirmError("dream.invalid", `${dreamSeq} is not a live dream record`);
  const p = d.payload as unknown as { [k: string]: Json };
  const batchId = String(p.batch_id);
  const changes = Array.isArray(p.changes) ? p.changes.map(obj) : [];
  const raw = changes.find((c) => c.change_id === changeId);
  if (raw === undefined || raw.verdict !== "pending") throw new ConfirmError("change.not_pending", `dream ${dreamSeq} has no pending change ${changeId}`);
  // Batch state, read off the switches that target this dream record.
  const switches = entries.filter((e): e is Live => live(e) && e.type === "switch" && e.payload.op === "switch" && e.payload.target === dreamSeq);
  const listed = new Set(switches.flatMap((s) => [...strs(pl(s).applied), ...strs(pl(s).voided)]));
  const accepted = changes.filter((c) => c.verdict === "accepted").map((c) => String(c.change_id));
  if (accepted.some((cid) => !listed.has(cid))) {
    throw new ConfirmError("batch.dangling", `dream ${dreamSeq}: accepted changes were never switched (its round failed); run a dream to close it`);
  }
  // A round's switch applies what the projection plans; a first switch applying none of what could take effect
  // then is the runner closing a round that failed after its dream record: nothing of that batch takes effect.
  const first = switches[0];
  if (first !== undefined && accepted.length > 0 && strs(pl(first).applied).length === 0 && replayLog(entries.slice(0, first.seq)).planSwitch(dreamSeq).applied.length > 0) {
    throw new ConfirmError("batch.closed", `dream ${dreamSeq} was closed by switch ${first.seq} after its round failed`);
  }
  if (listed.has(changeId)) throw new ConfirmError("change.settled", `change ${changeId} of dream ${dreamSeq} was already listed by a switch`);
  const verdict = a.verdicts().find((v) => v.seq === dreamSeq && v.change_id === changeId);
  if (verdict?.recomputed.verdict !== "pending") {
    throw new ConfirmError("change.blocked", `change ${changeId} of dream ${dreamSeq} no longer judges pending (${verdict?.recomputed.rule ?? "verdict"})`, "verdict");
  }
  return { batchId, change: raw as unknown as Change };
}

/**
 * Append records to a throwaway projection of `entries` and return the rule
 * that keeps `changeId` from taking effect in the last one (a switch), or
 * undefined when it takes effect.
 */
function simulate(entries: readonly LogEntry[], records: Omit<ReplayRecord, "seq" | "ts" | "ref" | "tombstone">[], changeId: string): string | undefined {
  const a = replayLog(entries);
  const ts = entries.at(-1)?.header.ts ?? new Date(0).toISOString();
  records.forEach((r, i) => a.apply({ ...r, seq: entries.length + i, ts, tombstone: false, ref: "simulated" }));
  const last = entries.length + records.length - 1;
  const note = a.anomalies.find((n) => n.seq === last && n.detail.includes(`change ${changeId} `));
  return note?.rule;
}

const simSalt = "0".repeat(32);

/**
 * Route B, step 1: write a confirm_request for pending change `changeId` of
 * dream record `dream` and return the one-time code with what the host UI
 * shows. Refused, with nothing written, when the change is not pending, its
 * batch is dangling or closed, a switch already listed it, it could no longer
 * take effect even if confirmed (target moved, evidence retracted or purged),
 * or the request text would be over the limit. Several requests for one change
 * may be outstanding; the first confirmed one settles it.
 */
export function requestConfirmation(writer: LogWriter, dream: number, changeId: string): IssuedConfirmation {
  const purge = writer.pendingPurge;
  if (purge !== null) throw new ConfirmError("purge.pending", `purge ${purge.purgeId} is unfinished; finish it with completePurge() first`);
  const entries = writer.log().slice();
  const { batchId, change } = pendingChange(entries, replayLog(entries), dream, changeId);
  const code = generateConfirmCode();
  // The pending change passed its contradiction checks, so its counter-evidence is live; fail closed all the same.
  const counter = counterOf(entries, change);
  if (counter === undefined) throw new ConfirmError("change.blocked", `change ${changeId} of dream ${dream} cites counter-evidence that is gone`, "evidence.invalid");
  // Template v2, unless its counter-evidence lines push it over the limit: then v0, which verify accepts as well
  // and whose length does not depend on the counter-evidence (spec section 5), so v2 is never worse than v0.
  // The digest line has a fixed length, so the throwaway salt measures the real text.
  const fits = (t: ConfirmTemplate) => Array.from(renderConfirmText(batchId, change, confirmCodeHash(simSalt, code), counter, t)).length <= MAX_CONFIRM_TEXT;
  const template: ConfirmTemplate | undefined = fits(2) ? 2 : fits(0) ? 0 : undefined;
  if (template === undefined) {
    throw new ConfirmError("text.too_long", `the request text for ${batchId}/${changeId} would be over ${MAX_CONFIRM_TEXT} code points once escaped; the change stays pending`);
  }
  // Would a correct reply make it take effect now? Ask the projection, with a throwaway salt and code.
  const probe = renderConfirmText(batchId, change, confirmCodeHash(simSalt, code), counter, template);
  const n = entries.length;
  const rule = simulate(
    entries,
    [
      { type: "check", salt: simSalt, payload: { check: "confirm_request", batch_id: batchId, change_id: changeId, dream, proposal_commit: payloadCommit(simSalt, proposalOf(change)), text: probe } },
      { type: "observation", payload: { channel: "user", input_mode: "typed", session: "simulated", message_id: "simulated", reply_to: n, content: code } },
      { type: "check", payload: { check: "confirm_verdict", request: n, reply: n + 1, detector: CODE_MATCH, label: "confirm" } },
      { type: "switch", payload: { op: "switch", target: dream, applied: [changeId], voided: [], confirmations: [{ change_id: changeId, verdict: n + 2 }] } },
    ],
    changeId,
  );
  if (rule !== undefined) throw new ConfirmError("change.blocked", `change ${changeId} of dream ${dream} could not take effect if confirmed (${rule})`, rule);

  let text = "";
  let req: LogEntry;
  try {
    req = writer.appendCheck((salt) => {
      text = renderConfirmText(batchId, change, confirmCodeHash(salt, code), counter, template);
      return { check: "confirm_request", batch_id: batchId, change_id: changeId, dream, proposal_commit: payloadCommit(salt, proposalOf(change)), text };
    });
  } catch (e) {
    throw writeFailed("confirm_request", e);
  }
  return { request: { request: req.seq, dream, batch_id: batchId, change_id: changeId, display: text.split("\n").slice(0, -1), text }, code };
}

/**
 * Route B, steps 3–4 and the switch: judge the user's reply `reply` (a typed
 * user observation the host's sense adapter wrote, with `reply_to` = request,
 * set by where in the UI the user answered) to confirmation request `request`
 * with code-match@1, write the confirm_verdict, and on `confirm` the switch
 * listing it under `confirmations`. Refused, with nothing written, when the
 * request or reply is not usable (see ConfirmErrorCode); see
 * ConfirmationResult for what is written otherwise.
 *
 * If the switch write fails after a `confirm` verdict, calling again with the
 * same request and reply writes only the switch.
 */
export function submitConfirmation(writer: LogWriter, request: number, reply: number): ConfirmationResult {
  const purge = writer.pendingPurge;
  if (purge !== null) throw new ConfirmError("purge.pending", `purge ${purge.purgeId} is unfinished; finish it with completePurge() first`);
  const entries = writer.log().slice();
  const r = entries[request];
  if (!Number.isSafeInteger(request) || !live(r) || r.type !== "check" || r.payload.check !== "confirm_request") {
    throw new ConfirmError("request.invalid", `${request} is not a live confirm_request`, "confirm.request");
  }
  const rp = r.payload;
  const a = replayLog(entries);
  const { batchId, change } = pendingChangeFor(entries, a, rp.dream, rp.change_id, rp.batch_id);
  const counter = counterOf(entries, change);
  const hash = counter === undefined ? undefined : confirmCodeHashIn(batchId, change, rp.text, counter);
  if (hash === undefined || rp.proposal_commit !== payloadCommit(r.salt, proposalOf(change)) || rp.dream >= request) {
    throw new ConfirmError("request.invalid", `request ${request} does not bind change ${batchId}/${change.change_id}`, "confirm.request");
  }

  // One verdict per request. A confirm verdict whose switch was never written is resumed below.
  const later = entries.slice(request + 1);
  const verdicts = later.filter((e): e is Live => live(e) && e.type === "check" && e.payload.check === "confirm_verdict" && e.payload.request === request);
  const only = verdicts.length === 1 ? verdicts[0] : undefined;
  const resume = only !== undefined && pl(only).reply === reply && pl(only).label === "confirm" ? only : undefined;
  if (resume === undefined && (verdicts.length > 0 || later.some((e) => e.kind === "tombstone" && e.type === "check"))) {
    throw new ConfirmError("request.answered", `request ${request} already has a verdict, or a check record after it was purged; issue a new request`);
  }

  const o = entries[reply];
  const why = replyProblem(entries, request, reply, o, resume?.seq ?? entries.length);
  if (why !== undefined) throw new ConfirmError("reply.invalid", `${reply} ${why}`, "confirm.reply");
  const content = String(pl(o as Live).content);
  const label = confirmCodeHash(r.salt, trimSpace(content)) === hash ? "confirm" : "deny";

  if (label === "deny") {
    let v: LogEntry;
    try {
      v = writer.appendCheck({ check: "confirm_verdict", request, reply, detector: CODE_MATCH, label });
    } catch (e) {
      throw writeFailed("confirm_verdict", e);
    }
    return { status: "denied", request, reply, verdict: v.seq, switch: null };
  }

  // Ask the projection what the switch will do before writing anything (or, resuming, anything more).
  const cid = change.change_id;
  const verdictSeq = resume?.seq ?? entries.length;
  const sim: Omit<ReplayRecord, "seq" | "ts" | "ref" | "tombstone">[] = [];
  if (resume === undefined) sim.push({ type: "check", payload: { check: "confirm_verdict", request, reply, detector: CODE_MATCH, label } });
  sim.push({ type: "switch", payload: { op: "switch", target: rp.dream, applied: [cid], voided: [], confirmations: [{ change_id: cid, verdict: verdictSeq }] } });
  const rule = simulate(entries, sim, cid);
  if (rule !== undefined && rule.startsWith("confirm")) {
    throw new ConfirmError("request.invalid", `the projection does not accept this confirmation (${rule})`, rule);
  }

  let vSeq = verdictSeq;
  if (resume === undefined) {
    try {
      vSeq = writer.appendCheck({ check: "confirm_verdict", request, reply, detector: CODE_MATCH, label }).seq;
    } catch (e) {
      throw writeFailed("confirm_verdict", e);
    }
  }
  const confirmations = [{ change_id: cid, verdict: vSeq }];
  const plan = replayLog(writer.log()).planSwitch(rp.dream, confirmations);
  const applied = plan.applied.includes(cid);
  if (plan.applied.length + plan.voided.length !== 1 || applied !== (rule === undefined)) {
    // The projection and the simulation disagree: write nothing more. The verdict may already be in the log;
    // the next submit of the same request and reply re-validates it and writes only the switch, or refuses.
    throw new ConfirmError("switch.mismatch", `planned switch ${JSON.stringify(plan)} for ${cid} differs from the simulated one (${rule ?? "applies"})`, rule);
  }
  let sw: LogEntry;
  try {
    sw = writer.appendSwitch({ op: "switch", target: rp.dream, applied: plan.applied, voided: plan.voided, confirmations });
  } catch (e) {
    throw writeFailed(`switch for dream ${rp.dream}`, e);
  }
  return applied
    ? { status: "accepted", request, reply, verdict: vSeq, switch: sw.seq }
    : { status: "voided", request, reply, verdict: vSeq, switch: sw.seq, rule: rule ?? "voided" };
}

/** pendingChange for a request's fields, which must name a batch whose id matches. */
function pendingChangeFor(entries: readonly LogEntry[], a: Alaya, dream: number, changeId: string, batchId: string): { batchId: string; change: Change } {
  const out = pendingChange(entries, a, dream, changeId);
  if (out.batchId !== batchId) throw new ConfirmError("request.invalid", `request names batch ${batchId}, dream ${dream} is ${out.batchId}`, "confirm.request");
  return out;
}

/** Why `reply` cannot answer `request` (written before `before`), or undefined. */
function replyProblem(entries: readonly LogEntry[], request: number, reply: number, o: LogEntry | undefined, before: number): string | undefined {
  if (!Number.isSafeInteger(reply) || o === undefined || o.type !== "observation") return "is not an observation";
  if (!live(o)) return "is purged";
  const p = o.payload;
  if (p.channel !== "user" || p.input_mode !== "typed") return "is not a typed user message";
  if (p.reply_to !== request) return `does not reply to request ${request} (reply_to is ${String(p.reply_to)})`;
  if (reply <= request || reply >= before) return `is not between request ${request} and the verdict`;
  const log = entries.map((e) => ({ seq: e.seq, type: e.type }));
  const retracted = entries.some((e) => live(e) && e.type === "retract" && e.payload.target === reply && checkRetractTarget(log, reply, e.seq) === "ok");
  return retracted ? "is retracted" : undefined;
}
