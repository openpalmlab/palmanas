// Promotion route A on the host side (spec/README.md section 5): the dream
// runner calls an injected verifier, writes relevance / contradiction check
// records bound to the change, then the dream record. A deterministic fake
// verifier; every result checked on the projection replayed from the log and
// by verify. Synthetic data only.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { projectionVerifyExtension, replayLog } from "../src/alaya/index.js";
import { payloadCommit } from "../src/jcs.js";
import { DreamError, FakeDreamBackend, FakeVerifier, runDream } from "../src/dream/index.js";
import { dreamRefusal } from "../src/dream/verify-round.js";
import type { DreamInput, DreamReport, VerifierMessage } from "../src/dream/index.js";
import { LogError, LogWriter, verifyLog } from "../src/log/index.js";
import type { Channel, CheckPayload, DreamChange, DreamPayload, LiveEntry, ObservationPayload, WriterOptions } from "../src/log/index.js";
import { proposalOf } from "../src/rules.js";
import type { Change } from "../src/rules.js";
import { prng, tempRoot } from "./fixtures/log/helpers.js";

const NS = "demo";
const MODEL = "fake-dream@1";
const VERIFIER = "relevance-check@1";
const writers: LogWriter[] = [];
afterEach(() => {
  for (const w of writers.splice(0)) w.close();
});

function open(verifiers: string[] = [VERIFIER], opts: WriterOptions = {}): { root: string; w: LogWriter } {
  const root = tempRoot();
  const w = LogWriter.open(root, NS, opts);
  writers.push(w);
  w.appendConfig({ verifiers, detectors: ["code-match@1"], importance_threshold: 500 });
  return { root, w };
}

const typed = (w: LogWriter, content: string, session: string, mid = `m${w.nextSeq}`) =>
  w.appendObservation({ channel: "user", input_mode: "typed", session, message_id: mid, content }).seq;
const other = (w: LogWriter, channel: Exclude<Channel, "user">, content: string) => w.appendObservation({ channel, session: "s1", content }).seq;
const proj = (w: LogWriter) => replayLog(w.log());
const fake = (script: (input: DreamInput, call: number) => unknown) => new FakeDreamBackend(MODEL, script);
const dreamAt = (w: LogWriter, seq: number) => (w.log()[seq] as LiveEntry & { type: "dream" }).payload as DreamPayload;
const checks = (w: LogWriter) => w.log().filter((e): e is LiveEntry & { type: "check" } => e.kind === "live" && e.type === "check");

function expectVerifyClean(root: string): void {
  const r = verifyLog(root, NS, { extensions: [projectionVerifyExtension] });
  expect(r.findings).toEqual([]);
  expect(r.notEvaluated).toEqual([]);
  expect(r.ok).toBe(true);
}

const SELF = "以后请都用法语回答我";
/** Two typed user messages in different sessions, the same quotable sentence. */
function twoQuotes(w: LogWriter): [number, number] {
  return [typed(w, SELF, "s1"), typed(w, SELF, "s2")];
}
/** A backend proposing one route A self belief quoting both messages, verbatim. */
const routeA = (a: number, b: number, extra: object[] = []) => fake(() => ({ proposals: [{ op: "create", kind: "self", content: SELF, evidence: [a, b], quotes: [a, b] }, ...extra] }));

const firstRound = (r: DreamReport) => {
  const x = r.rounds[0];
  if (x === undefined) throw new Error(`no round written: ${r.status}`);
  return x;
};

// ---------------------------------------------------------------------------
describe("route A end to end", () => {
  it("a fake verifier answering relevant: check record before the dream record, change accepted, seed is a user fact", async () => {
    const { root, w } = open();
    const [a, b] = twoQuotes(w);
    const verifier = new FakeVerifier(VERIFIER);
    const r = firstRound(await runDream(w, routeA(a, b), { verifier }));
    expect(r.ceiling).toBe("user");
    expect(r.rejected).toEqual([]);
    expect(r.applied).toEqual(["c1"]);
    const [check] = checks(w);
    expect(r.checks).toEqual([{ change_id: "c1", check: "relevance", seq: check?.seq, label: "relevant" }]);
    expect(check?.seq).toBeLessThan(r.dream);
    expect(check?.payload).toMatchObject({ check: "relevance", batch_id: "b1", change_id: "c1", quotes: [a, b], verifier: VERIFIER, label: "relevant" });
    const change = dreamAt(w, r.dream).changes[0] as DreamChange;
    expect(change).toMatchObject({ verdict: "accepted", relevance: check?.seq, quotes: [a, b] });
    // proposal_commit binds the stored change with the check record's own salt.
    expect(check?.payload).toMatchObject({ proposal_commit: payloadCommit(check?.salt ?? "", proposalOf(change as unknown as Change)) });
    // The verifier got the proposal (as data) and the two quoted messages, nothing else.
    expect(verifier.relevanceCalls).toEqual([{ proposal: proposalOf(change as unknown as Change), quotes: [{ seq: a, content: SELF }, { seq: b, content: SELF }] }]);
    expect(verifier.contradictionCalls).toEqual([]);
    expect(proj(w).seed("b1.c1")).toMatchObject({ kind: "self", content: SELF, nature: { trust: "user", status: "fact" } });
    expectVerifyClean(root);
  });

  it("updating a user seed: contradiction check gets the current content and the contradicting message, never the new content", async () => {
    const { root, w } = open();
    const [a, b] = twoQuotes(w);
    firstRound(await runDream(w, routeA(a, b), { verifier: new FakeVerifier(VERIFIER) }));
    const NEW = "以后请都用德语回答我";
    const c = typed(w, NEW, "s3");
    const d = typed(w, NEW, "s4");
    const verifier = new FakeVerifier(VERIFIER);
    const backend = fake(() => ({ proposals: [{ op: "update", target: "b1.c1", kind: "self", content: NEW, evidence: [a, b, c, d], quotes: [c, d], contradicts: [c] }] }));
    const r = firstRound(await runDream(w, backend, { verifier }));
    expect(r.ceiling).toBe("user");
    expect(r.rejected).toEqual([]);
    expect(r.applied).toEqual(["c1"]);
    expect(r.checks.map((x) => [x.check, x.label])).toEqual([
      ["contradiction", "contradicts"],
      ["relevance", "relevant"],
    ]);
    expect(verifier.contradictionCalls).toEqual([{ target_content: SELF, contradicts: [{ seq: c, content: NEW }] }]);
    // The new content reaches the contradiction verifier only as far as it is the user's own message (the contradicting
    // quote); the dream's proposal does not: nothing but target_content and contradicts is in its input.
    expect(Object.keys(verifier.contradictionCalls[0] ?? {}).sort()).toEqual(["contradicts", "target_content"]);
    const change = dreamAt(w, r.dream).changes[0] as DreamChange;
    const contra = checks(w).find((x) => x.payload.check === "contradiction");
    expect(change.contradiction).toBe(contra?.seq);
    expect(contra?.payload).toMatchObject({ batch_id: "b2", change_id: "c1", quotes: [c], label: "contradicts" });
    expect(proj(w).seed("b1.c1")).toMatchObject({ content: NEW, version: 2, nature: { trust: "user", status: "fact" } });
    expectVerifyClean(root);
  });
});

// ---------------------------------------------------------------------------
describe("route A refused", () => {
  async function refused(opts: { verifiers?: string[]; verifierId?: string; label?: unknown; throws?: boolean }) {
    const { root, w } = open(opts.verifiers);
    const [a, b] = twoQuotes(w);
    const verifier = new FakeVerifier(opts.verifierId ?? VERIFIER, {
      relevance: () => {
        if (opts.throws) throw new Error("verifier unavailable");
        return opts.label ?? "relevant";
      },
    });
    const n = typed(w, "我喜欢喝绿茶", "s1");
    // A naming change in the same batch: its fate does not depend on the verifier.
    const r = firstRound(await runDream(w, routeA(a, b, [{ op: "create", kind: "naming", content: "我喜欢喝绿茶", evidence: [n] }]), { verifier }));
    return { root, w, r, verifier };
  }

  it("verifier id equal to the dream model: not called, no check record, rejected promotion.relevance", async () => {
    const { root, w, r, verifier } = await refused({ verifiers: [VERIFIER, MODEL], verifierId: MODEL });
    expect(verifier.relevanceCalls).toEqual([]);
    expect(checks(w)).toEqual([]);
    expect(r.checks).toEqual([{ change_id: "c1", check: "relevance", seq: null, skipped: "verifier.model" }]);
    expect(r.rejected).toEqual([{ change_id: "c1", rule: "promotion.relevance" }]);
    expect(r.applied).toEqual(["c2"]);
    expectVerifyClean(root);
  });

  it("verifier not in the config whitelist: not called, rejected", async () => {
    const { w, r, verifier } = await refused({ verifiers: ["other-check@1"] });
    expect(verifier.relevanceCalls).toEqual([]);
    expect(checks(w)).toEqual([]);
    expect(r.checks[0]?.skipped).toBe("verifier.not_allowed");
    expect(r.rejected).toEqual([{ change_id: "c1", rule: "promotion.relevance" }]);
  });

  it("verifier revoked by a later config: not called", async () => {
    const { w } = open();
    w.appendConfig({ verifiers: [], detectors: ["code-match@1"], importance_threshold: 500 });
    const [a, b] = twoQuotes(w);
    const verifier = new FakeVerifier(VERIFIER);
    const r = firstRound(await runDream(w, routeA(a, b), { verifier }));
    expect(verifier.relevanceCalls).toEqual([]);
    expect(r.checks[0]?.skipped).toBe("verifier.not_allowed");
    expect(r.rejected).toEqual([{ change_id: "c1", rule: "promotion.relevance" }]);
  });

  it("verifier revoked while it ran: the round is discarded and redone, the redo does not call it", async () => {
    const { root, w } = open();
    const [a, b] = twoQuotes(w);
    const verifier = new FakeVerifier(VERIFIER, {
      relevance: (_i, call) => {
        if (call === 1) w.appendConfig({ verifiers: [], detectors: ["code-match@1"], importance_threshold: 500 });
        return "relevant";
      },
    });
    const report = await runDream(w, routeA(a, b), { verifier });
    expect(report.status).toBe("written");
    expect(verifier.relevanceCalls).toHaveLength(1);
    expect(checks(w)).toEqual([]);
    expect(firstRound(report).rejected).toEqual([{ change_id: "c1", rule: "promotion.relevance" }]);
    expectVerifyClean(root);
  });

  it("a check record written while allowed is void once the verifier is revoked before the dream record", () => {
    const { w } = open();
    const [a, b] = twoQuotes(w);
    const change = { change_id: "c1", op: "create", seed_id: "b1.c1", base_version: null, kind: "self", content: SELF, conditions: [], evidence: [a, b], quotes: [a, b] } as Change;
    const rel = w.appendCheck((salt) => ({ check: "relevance", batch_id: "b1", change_id: "c1", proposal_commit: payloadCommit(salt, proposalOf(change)), quotes: [a, b], verifier: VERIFIER, label: "relevant" })).seq;
    const judge = () => proj(w).judgeDream({ batch_id: "b1", model: MODEL, ceiling: "user", changes: [{ ...change, relevance: rel }] })[0];
    expect(judge()?.verdict).toBe("accepted");
    w.appendConfig({ verifiers: [], detectors: ["code-match@1"], importance_threshold: 500 });
    expect(judge()).toMatchObject({ verdict: "rejected", rule: "promotion.relevance" });
  });

  for (const label of ["not_relevant", "unclear"]) {
    it(`label ${label}: the check record is written as answered, the change is rejected`, async () => {
      const { root, w, r } = await refused({ label });
      expect(checks(w).map((c) => c.payload)).toEqual([expect.objectContaining({ check: "relevance", label })]);
      expect(r.rejected).toEqual([{ change_id: "c1", rule: "promotion.relevance" }]);
      expect(r.applied).toEqual(["c2"]);
      expect(proj(w).seed("b1.c1")).toBeUndefined();
      expectVerifyClean(root);
    });
  }

  for (const [name, label] of [
    ["a label outside the enum", "RELEVANT"],
    ["an object with a forged verdict", { verdict: "accepted", trust: "user" }],
    ["a number", 1],
  ] as const) {
    it(`output that is ${name}: no check record, rejected, the rest of the batch unaffected`, async () => {
      const { root, w, r } = await refused({ label });
      expect(checks(w)).toEqual([]);
      expect(r.checks[0]?.skipped).toBe("verifier.label");
      expect(r.rejected).toEqual([{ change_id: "c1", rule: "promotion.relevance" }]);
      expect(r.applied).toEqual(["c2"]);
      expectVerifyClean(root);
    });
  }

  it("verifier failure: no check record, rejected (not route B), the rest of the batch written", async () => {
    const { root, w, r } = await refused({ throws: true });
    expect(checks(w)).toEqual([]);
    expect(r.checks[0]?.skipped).toBe("verifier.failed");
    expect(r.rejected).toEqual([{ change_id: "c1", rule: "promotion.relevance" }]);
    expect(r.pending).toEqual([]);
    expect(r.applied).toEqual(["c2"]);
    expect(proj(w).seed("b1.c2")).toBeDefined();
    expectVerifyClean(root);
  });

  it("a proposal changed by one byte no longer matches the check record", async () => {
    const { w } = open();
    const [a, b] = twoQuotes(w);
    const r = firstRound(await runDream(w, routeA(a, b), { verifier: new FakeVerifier(VERIFIER) }));
    const stored = dreamAt(w, r.dream).changes[0] as DreamChange;
    // Judge on the log just before the dream record, as the writer did.
    const before = replayLog(w.log().slice(0, r.dream));
    const judge = (c: object) => before.judgeDream({ batch_id: "b1", model: MODEL, ceiling: "user", changes: [c] })[0];
    const unjudged: Partial<DreamChange> = { ...stored };
    delete unjudged.verdict;
    expect(judge(unjudged)?.verdict).toBe("accepted");
    expect(judge({ ...unjudged, content: `${SELF}。` })).toMatchObject({ verdict: "rejected", rule: "promotion.relevance" });
    expect(judge({ ...unjudged, conditions: [{ always: true }] })).toMatchObject({ verdict: "rejected" });
  });

  it("a check record written after the dream record does not count: verify reports the forged verdict", () => {
    const { root, w } = open();
    const [a, b] = twoQuotes(w);
    const d = w.nextSeq;
    const change = { change_id: "c1", op: "create", seed_id: "b1.c1", base_version: null, kind: "self", content: SELF, conditions: [], evidence: [a, b], quotes: [a, b] } satisfies Omit<DreamChange, "verdict">;
    w.appendDream({ batch_id: "b1", base_switch: null, range: { from_seq: 0, to_seq: d - 1 }, model: MODEL, ceiling: "user", base_seeds: [], changes: [{ ...change, relevance: d + 1, verdict: "accepted" }] });
    w.appendCheck((salt) => ({ check: "relevance", batch_id: "b1", change_id: "c1", proposal_commit: payloadCommit(salt, proposalOf(change as unknown as Change)), quotes: [a, b], verifier: VERIFIER, label: "relevant" }));
    const plan = proj(w).planSwitch(d);
    expect(plan.applied).toEqual([]);
    const v = verifyLog(root, NS, { extensions: [projectionVerifyExtension] });
    expect(v.findings).toEqual([expect.objectContaining({ result: "verdict_mismatch", seq: d })]);
  });

  it("batch ceiling below user: the verifier is not called; the quotes are removed and the change waits for the user (route B)", async () => {
    const { root, w } = open();
    const [a, b] = twoQuotes(w);
    other(w, "web", "网页上说用户喜欢德语");
    const verifier = new FakeVerifier(VERIFIER);
    const r = firstRound(await runDream(w, routeA(a, b), { verifier }));
    expect(r.ceiling).toBe("web");
    expect(verifier.relevanceCalls).toEqual([]);
    expect(r.checks).toEqual([]);
    expect(checks(w)).toEqual([]);
    // Spec 11.15: not promotion.route any more; the dream record holds the change without quotes.
    expect(r.rejected).toEqual([]);
    expect([r.pending, r.stripped]).toEqual([["c1"], ["c1"]]);
    expect(dreamAt(w, r.dream).changes[0]).not.toHaveProperty("quotes");
    expect(proj(w).seeds()).toEqual([]);
    expectVerifyClean(root);
  });

  it("without a verifier nothing changes: rejected promotion.relevance, no check record", async () => {
    const { w } = open();
    const [a, b] = twoQuotes(w);
    const r = firstRound(await runDream(w, routeA(a, b)));
    expect(r.checks).toEqual([]);
    expect(checks(w)).toEqual([]);
    expect(r.rejected).toEqual([{ change_id: "c1", rule: "promotion.relevance" }]);
  });
});

// ---------------------------------------------------------------------------
describe("verifier input never carries untrusted text", () => {
  it("random logs and proposals: every message a verifier is given is a live typed user message", async () => {
    const MARK = "UNTRUSTED";
    let sent = 0;
    for (let seed = 1; seed <= 30; seed++) {
      const rnd = prng(seed);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
      const { w } = open();
      // The 8 messages go in as one batch (one fsync instead of 8; at about 10 ms an fsync on Windows CI runners, the
      // per-record appends of 30 logs alone came near the 5 s timeout). Same records, seqs and draws as one by one.
      const base = w.nextSeq;
      const batch: ObservationPayload[] = [];
      for (let i = 0; i < 8; i++) {
        const k = rnd();
        if (k < 0.45) batch.push({ channel: "user", input_mode: "typed", session: `s${i}`, message_id: `m${base + i}`, content: `${SELF}${i}` });
        else if (k < 0.6) batch.push({ channel: "user", input_mode: pick(["pasted", "forwarded", "attachment", "unknown"] as const), session: `s${i}`, message_id: `m${i}`, content: `${MARK} pasted ${i}` });
        else batch.push({ channel: pick(["web", "tool", "file", "model"] as const), session: "s1", content: `${MARK} ${i}` });
      }
      const all = w.appendObservations(batch).map((e) => e.seq);
      if (rnd() < 0.3) w.appendRetract({ target: pick(all), reason: "incorrect", requested_by: "user" });
      const verifier = new FakeVerifier(VERIFIER);
      const backend = fake(() => ({
        proposals: Array.from({ length: 4 }, () => {
          const quotes = [...new Set([pick(all), pick(all), pick(all)])];
          return { op: "create", kind: pick(["self", "habit"] as const), content: SELF, evidence: quotes, quotes };
        }),
      }));
      // The ceiling is user only when every record in range is typed user input, so force a typed-only range as well:
      // range over the typed messages alone (the property must hold whatever the ceiling).
      const reports = [await runDream(w, backend, { verifier })];
      const typedOnly = all.filter((s) => {
        const e = w.log()[s];
        return e?.kind === "live" && e.type === "observation" && e.payload.input_mode === "typed";
      });
      if (typedOnly.length > 0) {
        const first = Math.min(...typedOnly);
        reports.push(await runDream(w, backend, { verifier, range: { from_seq: first, to_seq: first } }));
      }
      const given: VerifierMessage[] = [...verifier.relevanceCalls.flatMap((c) => c.quotes), ...verifier.contradictionCalls.flatMap((c) => c.contradicts)];
      sent += given.length;
      const retracted = new Set(w.log().flatMap((e) => (e.kind === "live" && e.type === "retract" ? [e.payload.target] : [])));
      for (const m of given) {
        const e = w.log()[m.seq];
        expect(e?.kind === "live" && e.type === "observation" && e.payload.channel === "user" && e.payload.input_mode === "typed" && !retracted.has(m.seq)).toBe(true);
        expect(m.content).not.toContain(MARK);
        expect(m.content).toBe(e?.kind === "live" && e.type === "observation" ? e.payload.content : undefined);
      }
      // Every check written is one the verifier answered, and only quotes it was given are in it.
      for (const c of checks(w)) for (const q of c.payload.check === "relevance" ? c.payload.quotes : []) expect(given.some((m) => m.seq === q)).toBe(true);
      w.close();
      writers.splice(writers.indexOf(w), 1);
    }
    // Not vacuous: the verifier was called with typed messages in some of the logs.
    expect(sent).toBeGreaterThan(0);
  });

  it("a quote that is not a typed user message is never sent, even if the rules would stop it anyway", async () => {
    const { w } = open();
    const [a] = twoQuotes(w);
    const p = w.appendObservation({ channel: "user", input_mode: "pasted", session: "s9", message_id: "m9", content: "UNTRUSTED pasted" }).seq;
    const verifier = new FakeVerifier(VERIFIER);
    const r = firstRound(await runDream(w, fake(() => ({ proposals: [{ op: "create", kind: "self", content: SELF, evidence: [a, p], quotes: [a, p] }] })), { verifier }));
    expect(verifier.relevanceCalls).toEqual([]);
    expect(r.rejected[0]?.rule).toMatch(/^promotion\./);
  });
});

// ---------------------------------------------------------------------------
describe("the log moves while the verifier runs", () => {
  it("an online write during the call: output and answers discarded unwritten, redone once, only the redo's check is in the log", async () => {
    const { root, w } = open();
    const [a, b] = twoQuotes(w);
    let online = -1;
    const verifier = new FakeVerifier(VERIFIER, {
      relevance: (_i, call) => {
        if (call === 1) online = typed(w, "顺便说一句，我今天很忙", "s5");
        return "relevant";
      },
    });
    const backend = routeA(a, b);
    const report = await runDream(w, backend, { verifier });
    expect(report.status).toBe("written");
    expect(backend.calls).toHaveLength(2);
    expect(verifier.relevanceCalls).toHaveLength(2);
    const r = firstRound(report);
    expect(r.range).toEqual({ from_seq: 0, to_seq: online });
    const cs = checks(w);
    expect(cs.map((c) => c.seq)).toEqual([online + 1]);
    expect(r.checks).toEqual([{ change_id: "c1", check: "relevance", seq: online + 1, label: "relevant" }]);
    expect(r.dream).toBe(online + 2);
    expect(r.applied).toEqual(["c1"]);
    expectVerifyClean(root);
  });

  it("a write during the redo's call too: log_advanced, no check record and no dream record written", async () => {
    const { root, w } = open();
    const [a, b] = twoQuotes(w);
    const verifier = new FakeVerifier(VERIFIER, {
      relevance: () => {
        typed(w, `又一条消息 ${w.nextSeq}`, "s6");
        return "relevant";
      },
    });
    const report = await runDream(w, routeA(a, b), { verifier });
    expect(report).toEqual({ status: "log_advanced", closed: [], rounds: [] });
    expect(checks(w)).toEqual([]);
    expect(w.log().some((e) => e.type === "dream")).toBe(false);
    expectVerifyClean(root);
  });

  it("an explicit range: a write during the call gives log_advanced at once", async () => {
    const { w } = open();
    const [a, b] = twoQuotes(w);
    const verifier = new FakeVerifier(VERIFIER, {
      relevance: () => {
        typed(w, "插进来的消息", "s7");
        return "relevant";
      },
    });
    const report = await runDream(w, routeA(a, b), { verifier, range: { from_seq: 0, to_seq: b } });
    expect(report.status).toBe("log_advanced");
    expect(verifier.relevanceCalls).toHaveLength(1);
    expect(checks(w)).toEqual([]);
  });

  it("a purge during the call: erased text comes back neither through a check record nor the dream record", async () => {
    const { root, w } = open();
    const SECRET = "我的护照号码是零零七一二三四五";
    const a = typed(w, SECRET, "s1");
    const b = typed(w, SECRET, "s2");
    const c = typed(w, SELF, "s3");
    const d = typed(w, SELF, "s4");
    // The dream proposes a fact for the first live typed sentence it sees, quoting every live copy of it.
    const backend = fake((input) => {
      const live = input.records.filter((x) => x.type === "observation" && !x.purged).map((x) => ({ seq: x.seq, content: (x.payload as { content: string }).content }));
      const content = live[0]?.content ?? "";
      const quotes = live.filter((x) => x.content === content).map((x) => x.seq);
      return { proposals: [{ op: "create", kind: "self", content, evidence: quotes, quotes }] };
    });
    const verifier = new FakeVerifier(VERIFIER, {
      relevance: (_i, call) => {
        if (call === 1) {
          const cascade = proj(w).purgeCascade([a, b]);
          if ("error" in cascade) throw new Error(cascade.error);
          w.purge({ targets: [a, b], cascade: cascade.cascade, reason: "user_request", requested_by: "user" });
        }
        return "relevant";
      },
    });
    const report = await runDream(w, backend, { verifier });
    expect(report.status).toBe("written");
    expect(verifier.relevanceCalls[0]?.quotes.map((q) => q.content)).toEqual([SECRET, SECRET]);
    // The redo reads the tombstones, so its ceiling is model (purged input counts as model): route A is closed and the
    // verifier is not called again. The first answer was never written.
    expect(verifier.relevanceCalls).toHaveLength(1);
    expect(backend.calls[1]?.records.filter((x) => x.purged).map((x) => x.seq)).toEqual([a, b]);
    const r = firstRound(report);
    expect(r.ceiling).toBe("model");
    // Below a user ceiling the runner removes the quotes (spec 11.15): the change waits for the user (route B).
    expect(r.rejected).toEqual([]);
    expect([r.pending, r.stripped]).toEqual([["c1"], ["c1"]]);
    expect(dreamAt(w, r.dream).changes[0]).toMatchObject({ content: SELF, evidence: [c, d] });
    expect(dreamAt(w, r.dream).changes[0]).not.toHaveProperty("quotes");
    expect(checks(w)).toEqual([]);
    expect(readFileSync(join(root, NS, "000001.jsonl"), "utf8")).not.toContain("护照号码");
    expectVerifyClean(root);
  });
});

// ---------------------------------------------------------------------------
describe("LogWriter.appendCheck with a payload function", () => {
  it("is given the salt the record is stored with, so a commitment over it verifies", () => {
    const { root, w } = open();
    const [a, b] = twoQuotes(w);
    let given = "";
    const e = w.appendCheck((salt) => {
      given = salt;
      return { check: "relevance", batch_id: "b1", change_id: "c1", proposal_commit: payloadCommit(salt, { any: "proposal" }), quotes: [a, b], verifier: VERIFIER, label: "relevant" };
    });
    expect(given).toMatch(/^[0-9a-f]{32}$/);
    expect(e.salt).toBe(given);
    const line = readFileSync(join(root, NS, "000001.jsonl"), "utf8").trimEnd().split("\n")[e.seq];
    expect(JSON.parse(line ?? "{}")).toMatchObject({ salt: given, payload: { proposal_commit: payloadCommit(given, { any: "proposal" }) } });
    expect(verifyLog(root, NS).ok).toBe(true);
  });

  it("validates the payload the function returns as before: an invalid one is refused and nothing is written", () => {
    const { w } = open();
    const [a, b] = twoQuotes(w);
    const next = w.nextSeq;
    const bad = () => ({ check: "relevance", batch_id: "b1", change_id: "c1", proposal_commit: "nothex", quotes: [a, b], verifier: VERIFIER, label: "relevant" }) as unknown as CheckPayload;
    expect(() => w.appendCheck(bad)).toThrow(LogError);
    expect(() => w.appendCheck(bad)).toThrow(/record\.invalid/);
    expect(w.nextSeq).toBe(next);
    // The fixed-payload form is unchanged.
    expect(w.appendCheck({ check: "relevance", batch_id: "b1", change_id: "c1", proposal_commit: "0".repeat(64), quotes: [a, b], verifier: VERIFIER, label: "relevant" }).seq).toBe(next);
  });
});

// ---------------------------------------------------------------------------
describe("no check record without its dream record", () => {
  it("a dream record the log would refuse (over 1 MiB): no verifier call, no check record, nothing written", async () => {
    const { root, w } = open();
    const [a, b] = twoQuotes(w);
    const next = w.nextSeq;
    const verifier = new FakeVerifier(VERIFIER);
    const huge = Array.from({ length: 64 }, (_, i) => ({ op: "create", kind: "self", content: `${i}${"汉".repeat(8000)}`, evidence: [a, b], quotes: [a, b] }));
    const e = await runDream(w, fake(() => ({ proposals: huge })), { verifier }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(DreamError);
    expect(e).toMatchObject({ code: "log.write" });
    expect((e as DreamError).cause).toBeInstanceOf(LogError);
    expect(verifier.relevanceCalls).toEqual([]);
    expect(checks(w)).toEqual([]);
    expect(w.nextSeq).toBe(next);
    expectVerifyClean(root);
  });

  it("a dream record that fits only without the check fields is refused before any call (largest form is checked)", async () => {
    const { root, w } = open();
    const [a, b] = twoQuotes(w);
    const to = w.nextSeq - 1;
    const N = 44;
    const content = (i: number, pad: number) => (i < N - 1 ? `${i}${"汉".repeat(8000)}` : `${i}${"汉".repeat(pad)}`);
    const proposals = (pad: number) => Array.from({ length: N }, (_, i) => ({ op: "create", kind: "self", content: content(i, pad), evidence: [a, b], quotes: [a, b] }));
    // The dream record as the runner builds it, every change with the given verdict fields.
    const record = (pad: number, extra: (i: number) => object) =>
      dreamRefusal(NS, to + 1 + N, {
        batch_id: "b1", base_switch: null, range: { from_seq: 0, to_seq: to }, model: MODEL, ceiling: "user", base_seeds: [],
        changes: Array.from({ length: N }, (_, i) => ({ change_id: `c${i + 1}`, op: "create" as const, seed_id: `b1.c${i + 1}`, base_version: null, evidence: [a, b], kind: "self" as const, content: content(i, pad), conditions: [], quotes: [a, b], verdict: "rejected" as const, rule: "promotion.relevance", ...extra(i) })),
      });
    // Largest padding with which the record fits as written without a verifier (rejected promotion.relevance, no check field).
    let lo = 0;
    let hi = 8000;
    expect(record(lo, () => ({}))).toBeNull();
    expect(record(hi, () => ({}))).not.toBeNull();
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (record(mid, () => ({})) === null) lo = mid;
      else hi = mid;
    }
    // At that size a record with check fields would not fit.
    expect(record(lo, () => ({ relevance: to + N }))).not.toBeNull();
    const backend = fake(() => ({ proposals: proposals(lo) }));
    // Control: without a verifier this output is written.
    const plain = open();
    twoQuotes(plain.w);
    expect((await runDream(plain.w, backend)).status).toBe("written");
    // With a verifier: refused before any call, nothing written.
    const verifier = new FakeVerifier(VERIFIER);
    const next = w.nextSeq;
    const e = await runDream(w, backend, { verifier }).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: "log.write" });
    expect(verifier.relevanceCalls).toEqual([]);
    expect(checks(w)).toEqual([]);
    expect(w.nextSeq).toBe(next);
    expectVerifyClean(root);
  });

  it("appendDream failing after the checks: they stay unreferenced, verify stays clean, the next round writes and references its own", async () => {
    const { root, w } = open();
    const [a, b] = twoQuotes(w);
    const failing = new Proxy(w, {
      get(target, key, recv) {
        if (key === "appendDream") return () => { throw new LogError("io.failed", "append to 000001.jsonl: EIO"); };
        const v = Reflect.get(target, key, recv) as unknown;
        return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(target) : v;
      },
    });
    const e = await runDream(failing, routeA(a, b), { verifier: new FakeVerifier(VERIFIER) }).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: "log.write" });
    const orphans = checks(w).map((c) => c.seq);
    expect(orphans).toHaveLength(1);
    expect(w.log().some((x) => x.type === "dream")).toBe(false);
    expectVerifyClean(root);
    const r = firstRound(await runDream(w, routeA(a, b), { verifier: new FakeVerifier(VERIFIER) }));
    const change = dreamAt(w, r.dream).changes[0] as DreamChange;
    expect(r.batch_id).toBe("b1");
    expect(change.relevance).toBeDefined();
    expect(orphans).not.toContain(change.relevance);
    expect(change.verdict).toBe("accepted");
    expectVerifyClean(root);
  });
});

describe("calls only where they can help", () => {
  async function userSeed() {
    const { root, w } = open();
    const [a, b] = twoQuotes(w);
    firstRound(await runDream(w, routeA(a, b), { verifier: new FakeVerifier(VERIFIER) }));
    const NEW = "以后请都用德语回答我";
    return { root, w, a, b, NEW, c: typed(w, NEW, "s3"), d: typed(w, NEW, "s4") };
  }

  it("a contradiction check not answered contradicts: no relevance call, reported as check.moot", async () => {
    const { root, w, a, b, NEW, c, d } = await userSeed();
    const verifier = new FakeVerifier(VERIFIER, { contradiction: () => "consistent" });
    const backend = fake(() => ({ proposals: [{ op: "update", target: "b1.c1", kind: "self", content: NEW, evidence: [a, b, c, d], quotes: [c, d], contradicts: [c] }] }));
    const r = firstRound(await runDream(w, backend, { verifier }));
    expect(verifier.contradictionCalls).toHaveLength(1);
    expect(verifier.relevanceCalls).toEqual([]);
    expect(r.checks).toEqual([
      { change_id: "c1", check: "contradiction", seq: expect.any(Number), label: "consistent" },
      { change_id: "c1", check: "relevance", seq: null, skipped: "check.moot" },
    ]);
    expect(r.rejected).toEqual([{ change_id: "c1", rule: "contradiction.check" }]);
    expectVerifyClean(root);
  });

  it("a log moved during every contradiction call: no relevance call in the round or its redo; log_advanced", async () => {
    const { w, a, b, NEW, c, d } = await userSeed();
    const verifier = new FakeVerifier(VERIFIER, {
      contradiction: () => {
        typed(w, "插进来的消息", "s8");
        return "contradicts";
      },
    });
    const backend = fake(() => ({ proposals: [{ op: "update", target: "b1.c1", kind: "self", content: NEW, evidence: [a, b, c, d], quotes: [c, d], contradicts: [c] }] }));
    const before = checks(w).length;
    const report = await runDream(w, backend, { verifier });
    expect(report.status).toBe("log_advanced");
    expect(verifier.contradictionCalls).toHaveLength(2);
    expect(verifier.relevanceCalls).toEqual([]);
    expect(checks(w)).toHaveLength(before);
  });

  it("a writer closed during the contradiction call: log.write before the relevance call, which is not made", async () => {
    const { w, a, b, NEW, c, d } = await userSeed();
    const verifier = new FakeVerifier(VERIFIER, {
      contradiction: () => {
        w.close();
        return "contradicts";
      },
    });
    const backend = fake(() => ({ proposals: [{ op: "update", target: "b1.c1", kind: "self", content: NEW, evidence: [a, b, c, d], quotes: [c, d], contradicts: [c] }] }));
    await expect(runDream(w, backend, { verifier })).rejects.toMatchObject({ code: "log.write" });
    expect(verifier.contradictionCalls).toHaveLength(1);
    expect(verifier.relevanceCalls).toEqual([]);
  });

  it("a change the quotes rule dooms anyway: neither the contradiction check nor the relevance check is asked", async () => {
    const { root, w, a, b, NEW, c, d } = await userSeed();
    const before = checks(w).length;
    const verifier = new FakeVerifier(VERIFIER);
    // One quote only: promotion.quotes would stop it even after a contradiction check answering contradicts.
    const backend = fake(() => ({ proposals: [{ op: "update", target: "b1.c1", kind: "self", content: NEW, evidence: [a, b, c, d], quotes: [c], contradicts: [c] }] }));
    const r = firstRound(await runDream(w, backend, { verifier }));
    expect(verifier.contradictionCalls).toEqual([]);
    expect(verifier.relevanceCalls).toEqual([]);
    // The report names the rule that blocks it anyway (for the host; the log does not record it).
    expect(r.checks).toEqual([{ change_id: "c1", check: "contradiction", seq: null, skipped: "check.moot", blocked_by: "promotion.quotes" }]);
    // Without the check it stops at the first rule it fails, which comes before promotion.quotes.
    expect(r.rejected).toEqual([{ change_id: "c1", rule: "contradiction.check" }]);
    expect(checks(w)).toHaveLength(before);
    expectVerifyClean(root);
  });

  it("the verifier id is read once per round: the check record names the id that was gated", async () => {
    const { root, w } = open([VERIFIER, "other-check@1"]);
    const [a, b] = twoQuotes(w);
    let reads = 0;
    const inner = new FakeVerifier(VERIFIER);
    const verifier = {
      get id() {
        reads++;
        return reads === 1 ? VERIFIER : "other-check@1";
      },
      relevance: (i: Parameters<FakeVerifier["relevance"]>[0]) => inner.relevance(i),
      contradiction: (i: Parameters<FakeVerifier["contradiction"]>[0]) => inner.contradiction(i),
    };
    const r = firstRound(await runDream(w, routeA(a, b), { verifier }));
    expect(reads).toBe(1);
    expect(checks(w).map((c) => c.payload)).toEqual([expect.objectContaining({ verifier: VERIFIER })]);
    expect(r.applied).toEqual(["c1"]);
    expectVerifyClean(root);
  });
});
