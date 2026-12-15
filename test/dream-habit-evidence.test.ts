// Route A habits: the relevance verifier is given every evidence message of the habit, not only the quotes the dream
// chose (spec/README.md section 5 "Verifiers", 11.15; src/dream/README.md "Route A"). A dream that leaves the outcome
// messages out of its quotes can no longer hide them from the verifier. A habit with more evidence than
// HABIT_VERIFY_MAX_MESSAGES loses its quotes instead and waits for the user (route B), reported in `rerouted`.
// Synthetic data only.
import { afterEach, describe, expect, it } from "vitest";
import { projectionVerifyExtension, replayLog, toReplayRecord } from "../src/alaya/index.js";
import type { Alaya } from "../src/alaya/index.js";
import { FakeDreamBackend, FakeVerifier, HABIT_VERIFY_MAX_MESSAGES, relevanceSeqs, runDream } from "../src/dream/index.js";
import * as root from "../src/index.js";
import type { DreamInput, DreamRound } from "../src/dream/index.js";
import { habitParts } from "../src/dream/habit.js";
import { callVerifiers } from "../src/dream/verify-round.js";
import { LogWriter, verifyLog } from "../src/log/index.js";
import type { DreamChange, DreamPayload, LiveEntry, LogEntry } from "../src/log/index.js";
import { tempRoot } from "./fixtures/log/helpers.js";

const NS = "demo";
const MODEL = "fake-dream@1";
const VERIFIER = "relevance-check@1";
const SIT = "The nightly build broke again, so I ran the clean build first.";
const WORKED = "The clean build worked.";
const FAILED = "The clean build did not help this time.";
const TRIGGER = { keyword: "nightly build" };
const ACTION = { type: "suggest_item", params: { category: "broken build", item: "clean build" } };

const writers: LogWriter[] = [];
afterEach(() => {
  for (const w of writers.splice(0)) w.close();
});

function open(): { dir: string; w: LogWriter } {
  const dir = tempRoot();
  const w = LogWriter.open(dir, NS);
  writers.push(w);
  w.appendConfig({ verifiers: [VERIFIER], detectors: ["code-match@1"], importance_threshold: 500, ruleset: 1, subjects: [] });
  return { dir, w };
}
const typed = (w: LogWriter, content: string, session: string) => w.appendObservation({ channel: "user", input_mode: "typed", session, message_id: `m${w.nextSeq}`, content }).seq;
const dreamAt = (w: LogWriter, seq: number) => (w.log()[seq] as LiveEntry & { type: "dream" }).payload as DreamPayload;
const checkRecords = (w: LogWriter) => w.log().filter((e) => e.kind === "live" && e.type === "check");
const ascending = (xs: readonly number[]) => [...xs].sort((a, b) => a - b);
const seqsOf = (v: FakeVerifier, i = 0) => (v.relevanceCalls[i]?.quotes ?? []).map((q) => q.seq);

async function round(w: LogWriter, script: (input: DreamInput) => unknown, verifier?: FakeVerifier): Promise<DreamRound> {
  const r = (await runDream(w, new FakeDreamBackend(MODEL, script), verifier === undefined ? {} : { verifier, maxVerifierCalls: 16 })).rounds[0];
  if (r === undefined) throw new Error("no round written");
  return r;
}

function expectVerifyClean(dir: string): void {
  const v = verifyLog(dir, NS, { extensions: [projectionVerifyExtension] });
  expect(v.findings).toEqual([]);
  expect(v.ok).toBe(true);
}

/** `n` episodes in alternating sessions: a situation, then (when `outcome` gives one) the message that says how it went. */
function episodes(w: LogWriter, n: number, outcome: (i: number) => "success" | "failure" | "unknown" = () => "success") {
  return Array.from({ length: n }, (_, i) => {
    const session = `s${(i % 2) + 1}`;
    const o = outcome(i);
    const source = typed(w, SIT, session);
    const consequence = o === "unknown" ? undefined : typed(w, o === "success" ? WORKED : FAILED, session);
    return { source, outcome: o, ...(consequence === undefined ? {} : { consequence }) };
  });
}
type Episodes = ReturnType<typeof episodes>;
const fields = (eps: Episodes) => ({ trigger: TRIGGER, action: ACTION, episodes: eps });
/** The evidence the host assembles from the episodes (habitParts): every source and consequence, in episode order. */
const evidenceOf = (eps: Episodes) => eps.flatMap((e) => (e.consequence === undefined ? [e.source] : [e.source, e.consequence]));
/** The same habit in the content form a backend may write itself (spec 11.15 allows it; an update has to use it). */
function contentForm(w: LogWriter, eps: Episodes) {
  const ref = (seq: number) => toReplayRecord(w.log()[seq] as LogEntry).ref;
  return habitParts({ trigger: TRIGGER, action: ACTION, episodes: eps.map((e) => ({ ...e, source: { seq: e.source, ref: ref(e.source) } })) });
}

// ---------------------------------------------------------------------------
describe("the relevance verifier of a habit gets every evidence message, in seq order (AC-1)", () => {
  it("create, habit fields: the consequences the quotes leave out are sent too, ascending", async () => {
    const { w } = open();
    const eps = episodes(w, 3, (i) => (i === 2 ? "failure" : "success"));
    // Episodes in reverse order: the evidence the host assembles is not ascending, the verifier input is.
    const rev = [...eps].reverse();
    const quotes = [eps[0]?.source ?? -1, eps[1]?.source ?? -1];
    const verifier = new FakeVerifier(VERIFIER);
    const r = await round(w, () => ({ proposals: [{ op: "create", kind: "habit", habit: fields(rev), quotes }] }), verifier);
    const evidence = evidenceOf(rev);
    expect(dreamAt(w, r.dream).changes[0]?.evidence).toEqual(evidence);
    expect(evidence).not.toEqual(ascending(evidence));
    expect(verifier.relevanceCalls).toHaveLength(1);
    expect(seqsOf(verifier)).toEqual(ascending(evidence));
    expect(seqsOf(verifier)).toHaveLength(6);
    // The failure message, quoted nowhere, reaches the verifier.
    expect(verifier.relevanceCalls[0]?.quotes.map((q) => q.content)).toContain(FAILED);
    // The proposal it judges still lists the dream's quotes as they were.
    expect((verifier.relevanceCalls[0]?.proposal as { quotes: number[] }).quotes).toEqual(quotes);
  });

  it("create, content form: the same", async () => {
    const { w } = open();
    const eps = episodes(w, 2, (i) => (i === 0 ? "success" : "failure"));
    const verifier = new FakeVerifier(VERIFIER);
    const quotes = eps.map((e) => e.source);
    await round(w, () => ({ proposals: [{ op: "create", kind: "habit", ...contentForm(w, eps), quotes }] }), verifier);
    expect(seqsOf(verifier)).toEqual(ascending(evidenceOf(eps)));
    expect(seqsOf(verifier)).toHaveLength(4);
  });

  it("update (content form, after its contradiction check): every evidence message, the old seed's sources included", async () => {
    const { dir, w } = open();
    const eps = episodes(w, 2);
    const first = await round(w, () => ({ proposals: [{ op: "create", kind: "habit", habit: fields(eps), quotes: eps.map((e) => e.source) }] }), new FakeVerifier(VERIFIER));
    expect(first.applied).toEqual(["c1"]);
    const more = episodes(w, 1, () => "failure");
    const all = [...eps, ...more];
    const verifier = new FakeVerifier(VERIFIER);
    const contradicts = [more[0]?.consequence ?? -1];
    const r = await round(
      w,
      () => {
        const parts = contentForm(w, all);
        // Episode order as the dream wrote it: newest first, so the evidence it lists is not ascending.
        return { proposals: [{ op: "update", target: `${first.batch_id}.c1`, kind: "habit", content: parts.content, conditions: parts.conditions, evidence: [...parts.evidence].reverse(), quotes: [eps[1]?.source, more[0]?.source], contradicts }] };
      },
      verifier,
    );
    expect(verifier.contradictionCalls.map((c) => c.contradicts.map((q) => q.seq))).toEqual([contradicts]);
    expect(verifier.relevanceCalls).toHaveLength(1);
    expect(seqsOf(verifier)).toEqual(ascending(evidenceOf(all)));
    expect(seqsOf(verifier)).toHaveLength(6);
    expect(r.rejected).toEqual([]);
    expectVerifyClean(dir);
  });

  it("the check record still lists the change's quotes, not the evidence sent (AC-3)", async () => {
    const { w } = open();
    const eps = episodes(w, 2);
    const quotes = eps.map((e) => e.source);
    const r = await round(w, () => ({ proposals: [{ op: "create", kind: "habit", habit: fields(eps), quotes }] }), new FakeVerifier(VERIFIER));
    const [check] = checkRecords(w);
    expect(check?.kind === "live" && check.type === "check" ? (check.payload as { quotes: number[] }).quotes : undefined).toEqual(quotes);
    expect(dreamAt(w, r.dream).changes[0]?.relevance).toBe(check?.seq);
    expect(r.applied).toEqual(["c1"]);
  });
});

// ---------------------------------------------------------------------------
describe("every evidence message is checked before the call (AC-1b)", () => {
  /** The rules' own judging bypassed: every change is taken to lack only its relevance check. */
  const lacksRelevance = (a: Alaya): Alaya => Object.assign(Object.create(Object.getPrototypeOf(a) as object) as Alaya, a, { judgeDream: (b: { changes: readonly unknown[] }) => b.changes.map(() => ({ verdict: "rejected", rule: "promotion.relevance" })) });
  const batch = { batch_id: "b1", model: MODEL, ceiling: "user" as const };
  const habitChange = (evidence: number[], quotes: number[]): Omit<DreamChange, "verdict"> => ({ change_id: "c1", op: "create", seed_id: "b1.c1", base_version: null, kind: "habit", content: "{}", conditions: [], evidence, quotes });

  it.each([
    ["a consequence that is a web record", (w: LogWriter) => w.appendObservation({ channel: "web", session: "s1", content: WORKED }).seq],
    ["a consequence that is a pasted user message", (w: LogWriter) => w.appendObservation({ channel: "user", input_mode: "pasted", session: "s1", message_id: `m${w.nextSeq}`, content: WORKED }).seq],
    [
      "a consequence that was retracted",
      (w: LogWriter) => {
        const s = typed(w, WORKED, "s1");
        w.appendRetract({ target: s, reason: "user_request", requested_by: "user" });
        return s;
      },
    ],
    ["a seq with no record", (w: LogWriter) => w.nextSeq + 50],
  ])("%s, outside the quotes: no call (input.untrusted), and the change is not accepted", async (_, bad) => {
    const { w } = open();
    const a = typed(w, SIT, "s1");
    const b = typed(w, SIT, "s2");
    const x = bad(w);
    const entries = w.log().slice();
    const verifier = new FakeVerifier(VERIFIER);
    const change = habitChange([a, x, b], [a, b]);
    const calls = await callVerifiers(verifier, VERIFIER, entries, lacksRelevance(replayLog(entries)), batch, [change], [], () => undefined);
    expect(verifier.relevanceCalls).toEqual([]);
    expect(calls.answers).toEqual([]);
    expect(calls.report).toEqual([{ change_id: "c1", check: "relevance", seq: null, skipped: "input.untrusted" }]);
    expect(replayLog(entries).judgeDream({ ...batch, changes: [change] })[0]?.verdict).not.toBe("accepted");
  });

  it("control: the same with a typed consequence makes the call, with all three messages", async () => {
    const { w } = open();
    const a = typed(w, SIT, "s1");
    const b = typed(w, SIT, "s2");
    const x = typed(w, WORKED, "s1");
    const entries = w.log().slice();
    const verifier = new FakeVerifier(VERIFIER);
    await callVerifiers(verifier, VERIFIER, entries, lacksRelevance(replayLog(entries)), batch, [habitChange([a, x, b], [a, b])], [], () => undefined);
    expect(seqsOf(verifier)).toEqual([a, b, x]);
  });
});

// ---------------------------------------------------------------------------
describe("other kinds and contradiction checks are given what they were before (AC-2)", () => {
  it("relevanceSeqs: a habit's evidence ascending (deduplicated); any other kind's quotes as listed", () => {
    expect(relevanceSeqs({ kind: "habit", evidence: [9, 3, 7, 3], quotes: [7, 3] })).toEqual([3, 7, 9]);
    expect(relevanceSeqs({ kind: "self", evidence: [9, 3, 7], quotes: [7, 3] })).toEqual([7, 3]);
    expect(relevanceSeqs({ kind: "other", evidence: [9, 3, 7], quotes: [7, 3] })).toEqual([7, 3]);
    expect(relevanceSeqs({ kind: "naming", evidence: [9, 3], quotes: [3] })).toEqual([3]);
    expect(relevanceSeqs({ kind: "self", evidence: [1] })).toEqual([]);
    // A copy: nothing the caller does to it reaches the change.
    const c = { kind: "self", evidence: [1, 2], quotes: [1, 2] };
    relevanceSeqs(c).push(5);
    expect(c.quotes).toEqual([1, 2]);
    // Exported from the package root as well.
    expect(root.relevanceSeqs).toBe(relevanceSeqs);
    expect(root.HABIT_VERIFY_MAX_MESSAGES).toBe(HABIT_VERIFY_MAX_MESSAGES);
  });

  it("self and other relevance: the quotes only, though the evidence holds more; contradiction: the contradicting messages only", async () => {
    const { w } = open();
    const self = [typed(w, "I prefer short answers.", "s1"), typed(w, "I prefer short answers.", "s2"), typed(w, "Short answers, please.", "s3")];
    const other = [typed(w, "I keep my notes in plain text files.", "s1"), typed(w, "I keep my notes in plain text files.", "s2"), typed(w, "Plain text notes, as always.", "s3")];
    const verifier = new FakeVerifier(VERIFIER);
    const first = await round(
      w,
      () => ({
        proposals: [
          { op: "create", kind: "self", belief: { category: "preference", aspect: "answers", value: "short", statement: self[0] }, evidence: self, quotes: self.slice(0, 2) },
          { op: "create", kind: "other", belief: { category: "preference", aspect: "notes", value: "plain text files", subject: "user", statement: other[0] }, evidence: other, quotes: other.slice(0, 2) },
        ],
      }),
      verifier,
    );
    expect(first.applied).toEqual(["c1", "c2"]);
    expect([seqsOf(verifier, 0), seqsOf(verifier, 1)]).toEqual([self.slice(0, 2), other.slice(0, 2)]);
    const no = typed(w, "I prefer long answers now.", "s4");
    const v2 = new FakeVerifier(VERIFIER);
    await round(w, () => ({ proposals: [{ op: "invalidate", target: `${first.batch_id}.c1`, evidence: [...self, no], contradicts: [no] }] }), v2);
    expect(v2.contradictionCalls.map((c) => c.contradicts.map((q) => q.seq))).toEqual([[no]]);
    expect(v2.relevanceCalls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
describe(`a habit with more than ${HABIT_VERIFY_MAX_MESSAGES} evidence messages goes to route B (AC-4)`, () => {
  it("is 32", () => expect(HABIT_VERIFY_MAX_MESSAGES).toBe(32));

  /** 16 episodes with their consequence (32 messages), and with `extra` one more episode without (33). */
  function big(w: LogWriter, extra: boolean): Episodes {
    const eps = episodes(w, 16);
    return extra ? [...eps, ...episodes(w, 1, () => "unknown")] : eps;
  }
  const propose = (eps: Episodes) => () => ({ proposals: [{ op: "create", kind: "habit", habit: fields(eps), quotes: [eps[0]?.source, eps[1]?.source] }] });

  it("33 at a user ceiling: quotes removed, pending, reported in rerouted only, no call; replay and verify agree", async () => {
    const { dir, w } = open();
    const eps = big(w, true);
    expect(evidenceOf(eps)).toHaveLength(33);
    const verifier = new FakeVerifier(VERIFIER);
    const r = await round(w, propose(eps), verifier);
    expect(r.ceiling).toBe("user");
    expect(r.rerouted).toEqual([{ change_id: "c1", reason: "habit.evidence_large" }]);
    expect(r.stripped).toEqual([]);
    expect([r.pending, r.applied, r.rejected]).toEqual([["c1"], [], []]);
    const stored = dreamAt(w, r.dream).changes[0];
    expect(Object.keys(stored ?? {})).not.toContain("quotes");
    expect(stored?.verdict).toBe("pending");
    expect(stored?.evidence).toHaveLength(33);
    expect(verifier.relevanceCalls).toEqual([]);
    expect(r.checks).toEqual([]);
    expect(checkRecords(w)).toEqual([]);
    // Nothing about the limit reaches the log: the record holds the change as judged.
    expect(JSON.stringify(dreamAt(w, r.dream))).not.toContain("evidence_large");
    expect(replayLog(w.log().slice(0, r.dream)).judgeDream({ batch_id: r.batch_id, model: MODEL, ceiling: "user", changes: dreamAt(w, r.dream).changes })[0]?.verdict).toBe("pending");
    expectVerifyClean(dir);
  });

  it("33 without a verifier: the same (the limit does not depend on one being configured)", async () => {
    const { dir, w } = open();
    const r = await round(w, propose(big(w, true)));
    expect([r.rerouted, r.stripped, r.pending]).toEqual([[{ change_id: "c1", reason: "habit.evidence_large" }], [], ["c1"]]);
    expectVerifyClean(dir);
  });

  it("exactly 32: verified as usual, with all 32 messages", async () => {
    const { dir, w } = open();
    const eps = big(w, false);
    expect(evidenceOf(eps)).toHaveLength(32);
    const verifier = new FakeVerifier(VERIFIER);
    const r = await round(w, propose(eps), verifier);
    expect(r.rerouted).toEqual([]);
    expect(seqsOf(verifier)).toEqual(ascending(evidenceOf(eps)));
    expect(r.applied).toEqual(["c1"]);
    expect(dreamAt(w, r.dream).changes[0]?.quotes).toEqual([eps[0]?.source, eps[1]?.source]);
    expectVerifyClean(dir);
  });

  it("33 below a user ceiling: only in stripped, never in rerouted", async () => {
    const { dir, w } = open();
    const eps = big(w, true);
    w.appendObservation({ channel: "web", session: "s1", content: "a page about builds" });
    const r = await round(w, propose(eps), new FakeVerifier(VERIFIER));
    expect(r.ceiling).toBe("web");
    expect([r.stripped, r.rerouted, r.pending]).toEqual([["c1"], [], ["c1"]]);
    expectVerifyClean(dir);
  });

  it("33 evidence on a habit without quotes (route B already): not rerouted", async () => {
    const { w } = open();
    const eps = big(w, true);
    const r = await round(w, () => ({ proposals: [{ op: "create", kind: "habit", habit: fields(eps) }] }), new FakeVerifier(VERIFIER));
    expect([r.rerouted, r.pending]).toEqual([[], ["c1"]]);
  });

  // The realistic case: a long-lived habit's update. A user habit's update carries every old source in its evidence
  // (update.sources) and needs a contradiction check on messages newer than them, so the new episode is a failure
  // whose consequence is the contradicting message, as in the update test of AC-1 above.
  /**
   * Creates a habit from `eps` on route A (applied), then a failure episode, then an update (content form) with all.
   * Its quotes come from two sessions, so route A is open to it: only the evidence size can send it to route B.
   */
  async function grow(w: LogWriter, eps: Episodes, verifier: FakeVerifier) {
    const first = await round(w, propose(eps), new FakeVerifier(VERIFIER));
    expect(first.applied).toEqual(["c1"]);
    const more = episodes(w, 1, () => "failure");
    const all = [...eps, ...more];
    const contradicts = [more[0]?.consequence ?? -1];
    const r = await round(
      w,
      () => {
        const parts = contentForm(w, all);
        return { proposals: [{ op: "update", target: `${first.batch_id}.c1`, kind: "habit", content: parts.content, conditions: parts.conditions, evidence: parts.evidence, quotes: [eps[1]?.source, more[0]?.source], contradicts }] };
      },
      verifier,
    );
    expect(verifier.contradictionCalls.map((c) => c.contradicts.map((q) => q.seq))).toEqual([contradicts]);
    return { first, more, all, r };
  }

  it("update of a 32-message habit to 34 at a user ceiling: rerouted like a create, no quotes, pending, no relevance call", async () => {
    const { dir, w } = open();
    const eps = big(w, false);
    expect(evidenceOf(eps)).toHaveLength(32);
    const verifier = new FakeVerifier(VERIFIER);
    const { first, all, r } = await grow(w, eps, verifier);
    expect(evidenceOf(all)).toHaveLength(34);
    expect(r.ceiling).toBe("user");
    expect(r.rerouted).toEqual([{ change_id: "c1", reason: "habit.evidence_large" }]);
    expect(r.stripped).toEqual([]);
    expect([r.pending, r.applied, r.rejected]).toEqual([["c1"], [], []]);
    const stored = dreamAt(w, r.dream).changes[0];
    expect(stored?.op).toBe("update");
    expect(stored?.seed_id).toBe(`${first.batch_id}.c1`);
    expect(Object.keys(stored ?? {})).not.toContain("quotes");
    expect(stored?.verdict).toBe("pending");
    expect(stored?.evidence).toHaveLength(34);
    expect(stored?.evidence).toEqual(expect.arrayContaining(evidenceOf(eps)));
    // The contradiction check is made; the relevance check is not.
    expect(verifier.relevanceCalls).toEqual([]);
    expect(r.checks.map((c) => c.check)).toEqual(["contradiction"]);
    expect(stored?.relevance).toBeUndefined();
    expect(JSON.stringify(dreamAt(w, r.dream))).not.toContain("evidence_large");
    expect(replayLog(w.log().slice(0, r.dream)).judgeDream({ batch_id: r.batch_id, model: MODEL, ceiling: "user", changes: dreamAt(w, r.dream).changes })[0]?.verdict).toBe("pending");
    // Route B: the seed keeps the 32 messages of its create until the user confirms.
    expect(replayLog(w.log()).seed(`${first.batch_id}.c1`)?.version).toBe(1);
    expectVerifyClean(dir);
  });

  it("update to exactly 32: verified as usual, with all 32 messages, and applied", async () => {
    const { dir, w } = open();
    const eps = episodes(w, 15);
    const verifier = new FakeVerifier(VERIFIER);
    const { first, more, all, r } = await grow(w, eps, verifier);
    expect(evidenceOf(all)).toHaveLength(32);
    expect([r.rerouted, r.stripped, r.pending, r.rejected]).toEqual([[], [], [], []]);
    expect(verifier.relevanceCalls).toHaveLength(1);
    expect(seqsOf(verifier)).toEqual(ascending(evidenceOf(all)));
    expect(r.applied).toEqual(["c1"]);
    expect(dreamAt(w, r.dream).changes[0]?.quotes).toEqual([eps[1]?.source, more[0]?.source]);
    expect(replayLog(w.log()).seed(`${first.batch_id}.c1`)?.version).toBe(2);
    expectVerifyClean(dir);
  });
});
