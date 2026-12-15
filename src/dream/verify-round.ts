// Route A inside a dream round (spec/README.md section 5): which changes get
// a verifier call, what each call is given, and the check records written for
// the answers. The runner calls `callVerifiers` after the ids are assigned and
// before anything is written (an await), checks that the log did not move,
// then `writeChecks` (no await) right before the dream record. Before the
// first call, the dream record is built in its largest possible form and run
// through the log's own record checks: a dream record the log would refuse
// makes no call and writes no check. So a check record is left without its
// dream record only by a write failing between the two (an I/O error).
import { replayLog } from "../alaya/index.js";
import type { Alaya } from "../alaya/index.js";
import type { Subject } from "../belief/index.js";
import { toReplayRecord } from "../alaya/index.js";
import { payloadCommit } from "../jcs.js";
import type { Json } from "../jcs.js";
import type { CheckPayload, DreamChange, DreamPayload, LogEntry, LogWriter } from "../log/index.js";
import { parseLine, serializeLine } from "../log/index.js";
import { buildRecord } from "../log/line.js";
import { contradictionSubjectOf, effectiveConfig, proposalOf } from "../rules.js";
import type { Change, ConfigRecord, Trust } from "../rules.js";
import { failureOf } from "./backends/http.js";
import type { DreamBackendFailure } from "./backends/http.js";
import { CONTRADICTION_LABELS, readLabel, RELEVANCE_LABELS, subjectNames, typedUserMessages } from "./verify.js";
import type { ContradictionLabel, RelevanceLabel, VerifierBackend } from "./verify.js";

const FN_ID = /^[a-z0-9][a-z0-9._-]{0,63}@[0-9]{1,9}$/;
/** Log schema: a rejected change's `rule` is at most this long. */
const MAX_RULE = 64;

/**
 * Why a check needed by a change was not written (the change then stays without it and the rules reject it).
 * - `verifier.id`: the verifier id is not `name@version`.
 * - `verifier.model`: the verifier is the dream's own model.
 * - `verifier.not_allowed`: the verifier is not in the `verifiers` of the config in force.
 * - `input.untrusted`: a message the call would be given (a quote, every evidence message of a habit, a contradicting
 *   message) is not a live typed user message (nothing sent).
 * - `verifier.failed`: the call threw or rejected (a timeout included); `failure` gives the reason when the verifier threw a DreamBackendError.
 * - `verifier.label`: the output is not one of the allowed labels.
 * - `verifier.cap`: the run's verifier call limit (`maxVerifierCalls`) was reached: no call.
 * - `check.moot`: the answer could not change the verdict, so no call: a relevance check after a contradiction check that did not
 *   answer `contradicts`, or a contradiction check for a change another rule rejects even if the check answered `contradicts`
 *   (for example `promotion.trust`: evidence that is not a typed user message). Such a change is then rejected `contradiction.check`,
 *   the first rule it fails (spec section 5 step 4 comes before step 6); its report entry gives in `blocked_by` the rule that
 *   rejects it even with a passing contradiction check.
 * These are host report codes: the spec defines the check records, not why one was not written.
 */
export type VerifySkip = "verifier.id" | "verifier.model" | "verifier.not_allowed" | "input.untrusted" | "verifier.failed" | "verifier.label" | "verifier.cap" | "check.moot";

/** One check a change needed, as reported by the round. `seq` is the check record, null when skipped. */
export interface VerifiedCheck {
  change_id: string;
  check: "relevance" | "contradiction";
  seq: number | null;
  label?: RelevanceLabel | ContradictionLabel;
  skipped?: VerifySkip;
  /** With `verifier.failed`: the DreamBackendError reason (fixed vocabulary; never the error's message). */
  failure?: DreamBackendFailure;
  /**
   * With `check.moot` on a contradiction check: the rule that rejects the change even if the check answered
   * `contradicts` (a rule name, e.g. `promotion.trust`). For the host only: the log records `contradiction.check`.
   */
  blocked_by?: string;
}

/** What is left of a run's verifier calls; every call made takes one, whatever it returns. */
export interface VerifierBudget {
  left: number;
}

type Kind = "relevance" | "contradiction";
/** A verifier answer waiting to be written: the change it binds and its label. */
interface Answer {
  index: number;
  check: Kind;
  label: RelevanceLabel | ContradictionLabel;
}

export interface VerifierCalls {
  answers: Answer[];
  report: VerifiedCheck[];
}

type Unjudged = Omit<DreamChange, "verdict">;
interface Need {
  index: number;
  check: Kind;
}
interface Batch {
  batch_id: string;
  model: string;
  ceiling: Trust;
}

/**
 * The messages a relevance check is given, by seq (spec section 5, "Verifiers"; src/dream/README.md, "Route A"). For a
 * habit: every message its `evidence` lists, in ascending seq order without repeats, not only its `quotes`. Its
 * outcome counts are the dream's claim, and the outcome messages are often not among the quotes (route A quotes must
 * come from different sessions and messages, so an episode's source and its consequence rarely both fit), so only the
 * whole evidence lets the verifier check the counts. For any other kind: its `quotes`, as listed. A copy either way.
 * The acceptance harness builds its verifier-set inputs with this same function.
 */
export function relevanceSeqs(change: { readonly kind?: string; readonly evidence: readonly number[]; readonly quotes?: readonly number[] }): number[] {
  return change.kind === "habit" ? [...new Set(change.evidence)].sort((a, b) => a - b) : [...(change.quotes ?? [])];
}

const judgeRules = (a: Alaya, batch: Batch, changes: readonly Unjudged[]) => a.judgeDream({ ...batch, changes }).map((r) => r.rule);

/**
 * The checks the rules still lack, in call order, and the contradiction checks left out because their answer
 * could not change the verdict. Judged without any check, a change stopped by `contradiction.check` is judged
 * again as if its contradiction check had come back `contradicts` (in memory only). It needs the contradiction
 * check unless that second judgement still rejects it for a rule a check of this round cannot clear: any rule
 * but `contradiction.check` itself (the hypothetical check did not bind, e.g. the verifier is not allowed: the
 * call is gated and reported as before) and, for a route A change, `promotion.relevance`. For example an update
 * of a user self seed whose evidence holds a web record is rejected `promotion.trust` whatever the verifier says.
 * A route A change (quotes given, self / other / habit, batch ceiling user) needs a relevance check only if the
 * rules would then stop it at `promotion.relevance` and nowhere else. A change already doomed by another rule
 * gets no relevance call.
 */
function needed(entries: readonly LogEntry[], current: Alaya, verifierId: string, batch: Batch, changes: readonly Unjudged[]): { todo: Need[]; moot: { index: number; rule: string }[] } {
  const pre = judgeRules(current, batch, changes);
  const routeA = (c: Unjudged) => c.quotes !== undefined && batch.ceiling === "user" && c.op !== "invalidate" && c.kind !== "naming";
  const contradiction = changes.flatMap((_c, index) => (pre[index] === "contradiction.check" ? [index] : []));
  let assumed: (string | undefined)[] = [];
  if (contradiction.length > 0) {
    // A hypothetical projection: each such change with a passing contradiction check. Never written.
    const hypo = replayLog(entries);
    const ts = entries.at(-1)?.header.ts ?? "1970-01-01T00:00:00.000Z";
    const salt = "0".repeat(32);
    const withChecks = changes.map((c) => ({ ...c }));
    contradiction.forEach((i, k) => {
      const c = withChecks[i] as Unjudged;
      const seq = entries.length + k;
      const payload = { check: "contradiction", batch_id: batch.batch_id, change_id: c.change_id, subject_commit: payloadCommit(salt, contradictionSubjectOf(c as unknown as Change)), quotes: [...(c.contradicts ?? [])], verifier: verifierId, label: "contradicts" };
      hypo.apply({ seq, type: "check", ts, tombstone: false, payload, salt, ref: "" });
      c.contradiction = seq;
    });
    assumed = judgeRules(hypo, batch, withChecks);
  }
  const out: Need[] = [];
  const moot: { index: number; rule: string }[] = [];
  changes.forEach((c, index) => {
    if (pre[index] === "contradiction.check") {
      const after = assumed[index];
      if (after !== undefined && after !== "contradiction.check" && !(routeA(c) && after === "promotion.relevance")) {
        moot.push({ index, rule: after });
        return;
      }
      out.push({ index, check: "contradiction" });
      if (routeA(c) && after === "promotion.relevance") out.push({ index, check: "relevance" });
    } else if (routeA(c) && pre[index] === "promotion.relevance") out.push({ index, check: "relevance" });
  });
  return { todo: out, moot };
}

/** Why this verifier may not be called now, or undefined when it may. */
function gate(entries: readonly LogEntry[], verifierId: string, model: string): VerifySkip | undefined {
  if (!FN_ID.test(verifierId)) return "verifier.id";
  if (verifierId === model) return "verifier.model";
  const configs: ConfigRecord[] = [];
  for (const e of entries) if (e.kind === "live" && e.type === "config") configs.push({ seq: e.seq, payload: e.payload });
  // The config in force for a record written next. The check record and the dream record are written with no await
  // after a check that the log did not move, so this is also the config in force for both.
  return effectiveConfig(configs, entries.length).verifiers.includes(verifierId) ? undefined : "verifier.not_allowed";
}

/**
 * Why the log would refuse this dream record, or null when it would take it: the record is built and checked
 * exactly as the writer does (`buildRecord`, `serializeLine`, then the strict reader and schema with the line
 * limit, `parseLine`), with the largest values the header can have at `seq`.
 */
export function dreamRefusal(ns: string, seq: number, payload: DreamPayload): string | null {
  try {
    const record = buildRecord({ ns, seq, ts: "9999-12-31T23:59:59.999Z", type: "dream", prev: "f".repeat(64), salt: "f".repeat(32), payload });
    const text = serializeLine(record as unknown as { [k: string]: Json });
    const check = parseLine(Buffer.from(text.slice(0, -1), "utf8"));
    return check.ok ? null : check.reason;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/**
 * The batch's changes in the largest form the dream record can take after the checks: every change rejected
 * with a rule of the longest length the schema allows, every check field that may be filled set to `seq`.
 */
function worstCase(changes: readonly Unjudged[], todo: readonly Need[], seq: number): DreamChange[] {
  return changes.map((c, i) => {
    const w: DreamChange = { ...c, verdict: "rejected", rule: "x".repeat(MAX_RULE) };
    for (const n of todo) if (n.index === i) w[n.check] = seq;
    return w;
  });
}

/**
 * Ask the verifier for every check the changes need. Writes nothing. `verifierId` is the id read once for the
 * round: it is what is gated and what the check records name. Before the first call, `refuse` is given the
 * dream record's changes in their largest possible form and the largest seq the dream record can get; it throws
 * when the log would refuse that record, so no call is made for a dream record that cannot be written. Inputs are
 * built from the log as read (`entries`) and handed over as copies: nothing the verifier does to them reaches host state.
 * Each call made takes one from `budget`; with none left, the remaining checks are skipped (`verifier.cap`).
 * `proceed` runs before every call that would take one: it throws when the writer can no longer write, and
 * returns false when the log moved, which ends the calls at once (the caller discards the round).
 * `sent` is the `subjects` list the dream input carried (spec 11.15): an `other` item's registered names are taken
 * from it only, so a subject id the model was not sent (it can guess one) never makes the host send that person's
 * names to the verifier's provider; such an id is passed on as unknown (`{ id: null, names: [] }`).
 */
export async function callVerifiers(
  verifier: VerifierBackend,
  verifierId: string,
  entries: readonly LogEntry[],
  current: Alaya,
  batch: Batch,
  changes: readonly Unjudged[],
  sent: readonly Subject[],
  refuse: (worst: DreamChange[], seq: number) => void,
  budget: VerifierBudget = { left: Number.POSITIVE_INFINITY },
  proceed: () => boolean = () => true,
): Promise<VerifierCalls> {
  const answers: Answer[] = [];
  const report: VerifiedCheck[] = [];
  const { todo, moot } = needed(entries, current, verifierId, batch, changes);
  // A contradiction check whose answer could not change the verdict: no call (the change is rejected `contradiction.check`).
  for (const { index, rule } of moot) report.push({ change_id: (changes[index] as Unjudged).change_id, check: "contradiction", seq: null, skipped: "check.moot", blocked_by: rule });
  if (todo.length === 0) return { answers, report };
  const closed = gate(entries, verifierId, batch.model);
  if (closed === undefined) {
    const seq = entries.length + todo.length;
    refuse(worstCase(changes, todo, seq), seq);
  }
  for (const { index, check } of todo) {
    const c = changes[index] as Unjudged;
    const skip = (skipped: VerifySkip, failure?: DreamBackendFailure) => report.push({ change_id: c.change_id, check, seq: null, skipped, ...(failure === undefined ? {} : { failure }) });
    if (closed !== undefined) {
      skip(closed);
      continue;
    }
    // A relevance check after a contradiction check that did not come back `contradicts` could not help the change.
    if (check === "relevance" && todo.some((n) => n.index === index && n.check === "contradiction") && !answers.some((a) => a.index === index && a.label === "contradicts")) {
      skip("check.moot");
      continue;
    }
    // Every message is checked, a habit's consequences outside its quotes included: one that is not a live typed user
    // message stops the call (fail closed).
    const messages = typedUserMessages(entries, check === "relevance" ? relevanceSeqs(c) : (c.contradicts ?? []));
    if (messages === undefined || messages.length === 0) {
      skip("input.untrusted");
      continue;
    }
    if (!(budget.left >= 1)) {
      skip("verifier.cap");
      continue;
    }
    // A writer closed or a log moved during an earlier call: no more paid calls for a round that will be discarded.
    if (!proceed()) break;
    budget.left -= 1;
    // Host data for an `other` item (spec 11.15; for the contradiction verifier, the user decision of 2026-11-30): the
    // names the config in effect registers for its subject. That config is the one for the check and dream records
    // (nothing is awaited between them, and a log that moved discards the round). Not written to the check record.
    const other = check === "relevance" ? c.kind === "other" : current.seed(c.seed_id)?.kind === "other";
    const subject = other ? { subject: subjectNames((check === "relevance" ? c.content : c.target_content) ?? "", sent) } : {};
    let raw: unknown;
    try {
      raw =
        check === "relevance"
          ? await verifier.relevance(structuredClone({ proposal: proposalOf(c as unknown as Change), quotes: messages, ...subject }))
          : await verifier.contradiction(structuredClone({ target_content: c.target_content ?? "", contradicts: messages, ...subject }));
    } catch (e) {
      // Only the reason, from a fixed list: the error's message may hold the request (memory text).
      skip("verifier.failed", failureOf(e));
      continue;
    }
    const label = check === "relevance" ? readLabel(raw, RELEVANCE_LABELS) : readLabel(raw, CONTRADICTION_LABELS);
    if (label === undefined) {
      skip("verifier.label");
      continue;
    }
    answers.push({ index, check, label });
    report.push({ change_id: c.change_id, check, seq: null, label });
  }
  return { answers, report };
}

/**
 * Write a check record for every answer, bound with its own salt to exactly the change the dream record will hold
 * (relevance: `proposal_commit` over the proposal; contradiction: `subject_commit` over what the verifier judged),
 * fill the change's `relevance` / `contradiction` with its seq and apply it to the projection. No await: the caller
 * writes the dream record right after. A log write failure throws; checks written before it bind a batch id whose
 * dream record was never written (see README, "Route A").
 */
export function writeChecks(writer: LogWriter, current: Alaya, verifierId: string, batchId: string, changes: Unjudged[], calls: VerifierCalls): void {
  for (const a of calls.answers) {
    const c = changes[a.index] as Unjudged;
    const rule = c as unknown as Change;
    const build = (salt: string): CheckPayload =>
      a.check === "relevance"
        ? { check: "relevance", batch_id: batchId, change_id: c.change_id, proposal_commit: payloadCommit(salt, proposalOf(rule)), quotes: [...(c.quotes ?? [])], verifier: verifierId, label: a.label as RelevanceLabel }
        : { check: "contradiction", batch_id: batchId, change_id: c.change_id, subject_commit: payloadCommit(salt, contradictionSubjectOf(rule)), quotes: [...(c.contradicts ?? [])], verifier: verifierId, label: a.label as ContradictionLabel };
    const entry = writer.appendCheck(build);
    current.apply(toReplayRecord(entry));
    if (a.check === "relevance") c.relevance = entry.seq;
    else c.contradiction = entry.seq;
    const r = calls.report.find((x) => x.change_id === c.change_id && x.check === a.check);
    if (r) r.seq = entry.seq;
  }
}
