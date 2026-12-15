// Route B host flow (src/dream/confirm.ts): request, typed reply, verdict and
// switch, checked on the projection replayed from the log and by verify.
// Synthetic data only.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { projectionVerifyExtension, replayLog } from "../src/alaya/index.js";
import { payloadCommit } from "../src/jcs.js";
import {
  CONFIRM_CODE_ALPHABET,
  ConfirmError,
  FakeDreamBackend,
  generateConfirmCode,
  requestConfirmation,
  runDream,
  submitConfirmation,
} from "../src/dream/index.js";
import type { ConfirmErrorCode, DreamInput } from "../src/dream/index.js";
import { LogWriter, verifyLog } from "../src/log/index.js";
import { setAppendFsyncForTests } from "../src/log/testing.js";
import type { DreamChange, LiveEntry } from "../src/log/index.js";
import { contradictionSubjectOf } from "../src/rules.js";
import type { Change } from "../src/rules.js";
import { prng, tempRoot } from "./fixtures/log/helpers.js";

const NS = "demo";
const MODEL = "fake-dream@1";
const CONTRA = "contra-check@1";
// Online record-by-record writes are what is tested here and an fsync per append is slow on Windows runners; durability is covered by log-io-bounds and log-fsync-hook.
let restoreFsync: () => void = () => {};
beforeAll(() => {
  restoreFsync = setAppendFsyncForTests(false);
});
afterAll(() => restoreFsync());
const writers: LogWriter[] = [];
afterEach(() => {
  for (const w of writers.splice(0)) w.close();
});

function open(): { root: string; w: LogWriter } {
  const root = tempRoot();
  const w = LogWriter.open(root, NS);
  writers.push(w);
  w.appendConfig({ verifiers: [CONTRA], detectors: ["code-match@1"], importance_threshold: 500 });
  return { root, w };
}

const typed = (w: LogWriter, content: string, session = "s1", replyTo?: number) =>
  w.appendObservation({ channel: "user", input_mode: "typed", session, message_id: `m${w.nextSeq}`, content, ...(replyTo === undefined ? {} : { reply_to: replyTo }) }).seq;
const proj = (w: LogWriter) => replayLog(w.log());
const fake = (script: (input: DreamInput, call: number) => unknown) => new FakeDreamBackend(MODEL, script);

function expectVerifyClean(root: string): void {
  const r = verifyLog(root, NS, { extensions: [projectionVerifyExtension] });
  expect(r.findings).toEqual([]);
  expect(r.notEvaluated).toEqual([]);
  expect(r.ok).toBe(true);
}

function refused(f: () => unknown, code: ConfirmErrorCode): ConfirmError {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(ConfirmError);
    expect((e as ConfirmError).code).toBe(code);
    return e as ConfirmError;
  }
  throw new Error(`expected ConfirmError ${code}`);
}

/** Nothing written. */
function unchangedBy(w: LogWriter, f: () => unknown, code: ConfirmErrorCode): ConfirmError {
  const before = w.nextSeq;
  const e = refused(f, code);
  expect(w.nextSeq).toBe(before);
  return e;
}

/** A dream round proposing one self belief from typed user message u: pending (route B). */
async function pendingSelf(w: LogWriter, content = "我喜欢喝绿茶。"): Promise<{ u: number; dream: number; seed: string }> {
  const u = typed(w, content);
  const r = await runDream(w, fake(() => ({ proposals: [{ op: "create", kind: "self", content, evidence: [u] }] })));
  const round = r.rounds[0];
  expect(round?.pending).toEqual(["c1"]);
  return { u, dream: round?.dream ?? -1, seed: `${round?.batch_id}.c1` };
}

/** requestConfirmation flattened for the tests: the written request plus the code the host routes to the user. */
function issue(w: LogWriter, dream: number, cid: string) {
  const r = requestConfirmation(w, dream, cid);
  return { ...r.request, code: r.code };
}

/** Request, typed reply in the UI under it, submit. */
function confirm(w: LogWriter, dream: number, cid = "c1", answer?: (code: string) => string) {
  const req = issue(w, dream, cid);
  const reply = typed(w, answer ? answer(req.code) : req.code, "s1", req.request);
  return { req, reply, res: submitConfirmation(w, req.request, reply) };
}

// ---------------------------------------------------------------------------
describe("end to end", () => {
  it("pending -> request -> the code typed under it -> accepted; the seed is a user fact", async () => {
    const { root, w } = open();
    const { u, dream, seed } = await pendingSelf(w);
    expect(proj(w).seed(seed)).toBeUndefined();

    const issued = requestConfirmation(w, dream, "c1");
    // The request (safe to log or keep) carries no code; the code comes apart from it.
    expect(JSON.stringify(issued.request)).not.toContain(issued.code);
    const req = { ...issued.request, code: issued.code };
    expect(req.code).toMatch(new RegExp(`^[${CONFIRM_CODE_ALPHABET}]{6}$`));
    expect(req.display).toEqual(["确认 b1/c1", "种类：自我信念", "新内容：「我喜欢喝绿茶。」", "条件：[]"]);
    expect(req.text.split("\n").at(-1)).toMatch(/^确认码摘要：[0-9a-f]{64}$/);
    // The log holds the code's salted hash only, never the code.
    const logged = readdirSync(join(root, NS)).filter((f) => f.endsWith(".jsonl")).map((f) => readFileSync(join(root, NS, f), "utf8")).join("");
    expect(logged).not.toContain(req.code);

    const reply = typed(w, `  ${req.code}\n`, "s1", req.request); // trimmed before comparing
    const res = submitConfirmation(w, req.request, reply);
    console.log("e2e:", JSON.stringify(res));
    expect(res).toEqual({ status: "accepted", request: req.request, reply, verdict: reply + 1, switch: reply + 2 });
    const v = w.log()[res.verdict] as LiveEntry;
    expect(v.payload).toEqual({ check: "confirm_verdict", request: req.request, reply, detector: "code-match@1", label: "confirm" });
    const sw = w.log()[res.switch ?? -1] as LiveEntry;
    expect(sw.payload).toEqual({ op: "switch", target: dream, applied: ["c1"], voided: [], confirmations: [{ change_id: "c1", verdict: res.verdict }] });

    const s = proj(w).seed(seed);
    expect(s).toMatchObject({ kind: "self", content: "我喜欢喝绿茶。", state: "active", version: 1, realm: "observed", nature: { trust: "user", status: "fact" } });
    expect(proj(w).producers()[seed]).toEqual(expect.arrayContaining([dream, req.request, reply, res.verdict]));
    expect(u).toBeLessThan(dream);
    expectVerifyClean(root);
  });

  it("each code is 6 symbols of the alphabet from the CSPRNG", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const c = generateConfirmCode();
      expect(c).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
      seen.add(c);
    }
    expect(seen.size).toBeGreaterThan(190);
  });
});

// ---------------------------------------------------------------------------
describe("fails closed", () => {
  it("a reply that is not the code: deny verdict, no switch, the request is spent", async () => {
    const { root, w } = open();
    const { dream, seed } = await pendingSelf(w);
    const { req, reply, res } = confirm(w, dream, "c1", (code) => `不同意，不要用 ${code}`);
    console.log("mismatch:", JSON.stringify(res));
    expect(res).toEqual({ status: "denied", request: req.request, reply, verdict: reply + 1, switch: null });
    expect((w.log()[res.verdict] as LiveEntry).payload).toMatchObject({ label: "deny" });
    expect(proj(w).seed(seed)).toBeUndefined();
    // A one-time code: the request takes no second answer, even the right one.
    const again = typed(w, req.code, "s1", req.request);
    console.log("spent:", unchangedBy(w, () => submitConfirmation(w, req.request, again), "request.answered").message);
    // The change is still pending: a new request works.
    expect(confirm(w, dream).res.status).toBe("accepted");
    expect(proj(w).seed(seed)?.state).toBe("active");
    expectVerifyClean(root);
  });

  it("a code in the wrong case is not the code", async () => {
    const { w } = open();
    const { dream } = await pendingSelf(w);
    expect(confirm(w, dream, "c1", (c) => c.toLowerCase()).res.status).toBe("denied");
  });

  it("a reply that is not a typed user message, or not under this request, changes nothing", async () => {
    const { w } = open();
    const { dream } = await pendingSelf(w);
    const req = issue(w, dream, "c1");
    const pasted = w.appendObservation({ channel: "user", input_mode: "pasted", session: "s1", message_id: "mp", content: req.code, reply_to: req.request }).seq;
    console.log("not typed:", unchangedBy(w, () => submitConfirmation(w, req.request, pasted), "reply.invalid").message);
    const elsewhere = typed(w, req.code, "s1"); // no reply_to: not an answer under the request
    console.log("not a reply:", unchangedBy(w, () => submitConfirmation(w, req.request, elsewhere), "reply.invalid").message);
    const tool = w.appendObservation({ channel: "tool", session: "s1", content: req.code }).seq;
    unchangedBy(w, () => submitConfirmation(w, req.request, tool), "reply.invalid");
    unchangedBy(w, () => submitConfirmation(w, req.request, req.request - 1), "reply.invalid"); // before the request
    // The request is still open for the real answer.
    const ok = typed(w, req.code, "s1", req.request);
    expect(submitConfirmation(w, req.request, ok).status).toBe("accepted");
  });

  it("a retracted reply does not count", async () => {
    const { w } = open();
    const { dream } = await pendingSelf(w);
    const req = issue(w, dream, "c1");
    const reply = typed(w, req.code, "s1", req.request);
    w.appendRetract({ target: reply, reason: "incorrect", requested_by: "user" });
    console.log("retracted:", unchangedBy(w, () => submitConfirmation(w, req.request, reply), "reply.invalid").message);
  });

  it("a purged request or reply: nothing is written", async () => {
    const { w } = open();
    const { dream } = await pendingSelf(w);
    const a = issue(w, dream, "c1");
    const ra = typed(w, a.code, "s1", a.request);
    w.purge({ targets: [a.request], cascade: (proj(w).purgeCascade([a.request]) as { cascade: number[] }).cascade, reason: "user_request", requested_by: "user" });
    console.log("request purged:", unchangedBy(w, () => submitConfirmation(w, a.request, ra), "request.invalid").message);

    const b = issue(w, dream, "c1");
    const rb = typed(w, b.code, "s1", b.request);
    w.purge({ targets: [rb], cascade: (proj(w).purgeCascade([rb]) as { cascade: number[] }).cascade, reason: "user_request", requested_by: "user" });
    console.log("reply purged:", unchangedBy(w, () => submitConfirmation(w, b.request, rb), "reply.invalid").message);
  });

  it("the same change confirmed twice: the second is refused", async () => {
    const { root, w } = open();
    const { dream } = await pendingSelf(w);
    const a = issue(w, dream, "c1");
    const b = issue(w, dream, "c1"); // two outstanding requests, answered independently
    const ra = typed(w, a.code, "s1", a.request);
    const rb = typed(w, b.code, "s1", b.request);
    expect(submitConfirmation(w, a.request, ra).status).toBe("accepted");
    console.log("duplicate:", unchangedBy(w, () => submitConfirmation(w, b.request, rb), "change.settled").message);
    unchangedBy(w, () => submitConfirmation(w, a.request, ra), "change.settled");
    unchangedBy(w, () => requestConfirmation(w, dream, "c1"), "change.settled");
    expectVerifyClean(root);
  });

  it("evidence retracted after the request: the confirmed change is voided for good", async () => {
    const { w } = open();
    const { u, dream } = await pendingSelf(w);
    const req = issue(w, dream, "c1");
    w.appendRetract({ target: u, reason: "incorrect", requested_by: "user" });
    const reply = typed(w, req.code, "s1", req.request);
    // The reply is the code, so the verdict is confirm and the switch voids the change for good.
    const res = submitConfirmation(w, req.request, reply);
    console.log("evidence retracted:", JSON.stringify(res));
    expect(res).toMatchObject({ status: "voided", rule: "evidence.invalid" });
    expect(proj(w).seeds()).toEqual([]);
    unchangedBy(w, () => requestConfirmation(w, dream, "c1"), "change.settled");
  });

  it("a change that is not pending, or a dream record that is not one", async () => {
    const { w } = open();
    const u = typed(w, "今天下雨。");
    const r = await runDream(w, fake(() => ({ proposals: [{ op: "create", kind: "naming", content: "今天下雨。", evidence: [u] }] })));
    const dream = r.rounds[0]?.dream ?? -1;
    unchangedBy(w, () => requestConfirmation(w, dream, "c1"), "change.not_pending");
    unchangedBy(w, () => requestConfirmation(w, dream, "c9"), "change.not_pending");
    unchangedBy(w, () => requestConfirmation(w, u, "c1"), "dream.invalid");
    unchangedBy(w, () => submitConfirmation(w, u, u), "request.invalid");
  });

  it("request text over the limit: no request, the change stays pending", async () => {
    const { w } = open();
    const u = typed(w, "我喜欢安静。");
    const content = `${String.fromCodePoint(0x3000).repeat(1100)}安静`; // each U+3000 escapes to 8 characters, \u{3000}
    const r = await runDream(w, fake(() => ({ proposals: [{ op: "create", kind: "self", content, evidence: [u] }] })));
    expect(r.rounds[0]?.pending).toEqual(["c1"]);
    console.log("too long:", unchangedBy(w, () => requestConfirmation(w, r.rounds[0]?.dream ?? -1, "c1"), "text.too_long").message);
  });

  it("a purged dream record (batch voided) cannot be confirmed", async () => {
    const { w } = open();
    const { dream } = await pendingSelf(w);
    const req = issue(w, dream, "c1");
    const reply = typed(w, req.code, "s1", req.request);
    w.purge({ targets: [dream], cascade: (proj(w).purgeCascade([dream]) as { cascade: number[] }).cascade, reason: "user_request", requested_by: "user" });
    unchangedBy(w, () => requestConfirmation(w, dream, "c1"), "dream.invalid");
    // The purge cascade reaches the request too (it names the dream record).
    console.log("dream purged:", unchangedBy(w, () => submitConfirmation(w, req.request, reply), "request.invalid").message);
  });

  it("a batch whose round failed: dangling until a dream run closes it, then closed", async () => {
    const { w } = open();
    const u1 = typed(w, "今天下雨。");
    const u2 = typed(w, "我喜欢下雨天。");
    // A round that wrote its dream record (one accepted, one pending change) but not its switch.
    const changes = [
      { change_id: "c1", op: "create" as const, seed_id: "b1.c1", base_version: null, kind: "naming" as const, content: "今天下雨。", conditions: [], evidence: [u1] },
      { change_id: "c2", op: "create" as const, seed_id: "b1.c2", base_version: null, kind: "self" as const, content: "我喜欢下雨天。", conditions: [], evidence: [u2] },
    ];
    const body = { batch_id: "b1", model: MODEL, ceiling: "user" as const, changes };
    const verdicts = proj(w).judgeDream(body);
    expect(verdicts.map((v) => v.verdict)).toEqual(["accepted", "pending"]);
    const dream = w.appendDream({ ...body, base_switch: null, range: { from_seq: 0, to_seq: u2 }, base_seeds: [], changes: changes.map((c, i): DreamChange => ({ ...c, verdict: verdicts[i]?.verdict ?? "rejected" })) }).seq;
    console.log("dangling:", unchangedBy(w, () => requestConfirmation(w, dream, "c2"), "batch.dangling").message);
    const r = await runDream(w, fake(() => ({ proposals: [] })));
    expect(r.closed).toEqual([dream]);
    console.log("closed:", unchangedBy(w, () => requestConfirmation(w, dream, "c2"), "batch.closed").message);
  });

  it("the target seed changed version after the request: refused, or voided once confirmed", async () => {
    const { root, w } = open();
    // S: a confirmed self belief (user trust).
    const { u, dream: d1, seed } = await pendingSelf(w, "我喜欢喝绿茶。");
    const first = confirm(w, d1).res;
    expect(proj(w).seed(seed)?.version).toBe(1);
    // A newer typed message contradicts it; the host's contradiction verifier judged it (check record).
    const u2 = typed(w, "我现在更喜欢喝红茶。", "s2");
    const change: Omit<DreamChange, "verdict"> = {
      change_id: "c1",
      op: "update",
      seed_id: seed,
      base_version: 1,
      target_content: "我喜欢喝绿茶。",
      kind: "self",
      content: "我现在更喜欢喝红茶。",
      conditions: [],
      evidence: [u, u2],
      contradicts: [u2],
    };
    const check = w.appendCheck((salt) => ({ check: "contradiction", batch_id: "b2", change_id: "c1", subject_commit: payloadCommit(salt, contradictionSubjectOf(change as unknown as Change)), quotes: [u2], verifier: CONTRA, label: "contradicts" })).seq;
    const body = { batch_id: "b2", model: MODEL, ceiling: "user" as const, changes: [{ ...change, contradiction: check }] };
    const [v] = proj(w).judgeDream(body);
    expect(v?.verdict).toBe("pending");
    const d2 = w.appendDream({ ...body, base_switch: first.switch, range: { from_seq: u2, to_seq: check }, base_seeds: [seed], changes: [{ ...body.changes[0], verdict: "pending" } as DreamChange] }).seq;

    const req = issue(w, d2, "c1");
    // The seed moves on: the switch that created it is rolled back (S invalidated, version 2).
    const plan = proj(w).planRollback(first.switch ?? -1);
    w.appendSwitch({ op: "rollback", target: first.switch ?? -1, applied: plan.applied, voided: plan.voided });
    expect(proj(w).seed(seed)).toMatchObject({ version: 2, state: "invalidated" });
    const e = unchangedBy(w, () => requestConfirmation(w, d2, "c1"), "change.blocked");
    console.log("target moved (request):", e.message);
    expect(e.rule).toBe("base_version");
    const reply = typed(w, req.code, "s1", req.request);
    const res = submitConfirmation(w, req.request, reply);
    console.log("target moved (submit):", JSON.stringify(res));
    expect(res).toMatchObject({ status: "voided", rule: "base_version" });
    expect(proj(w).seed(seed)).toMatchObject({ version: 2, state: "invalidated", content: "我喜欢喝绿茶。" });
    expectVerifyClean(root);
  });

  it("a confirm verdict whose switch is missing is resumed with only the switch", async () => {
    const { root, w } = open();
    const { dream, seed } = await pendingSelf(w);
    const req = issue(w, dream, "c1");
    const reply = typed(w, req.code, "s1", req.request);
    const v = w.appendCheck({ check: "confirm_verdict", request: req.request, reply, detector: "code-match@1", label: "confirm" }).seq; // then the switch write failed
    const res = submitConfirmation(w, req.request, reply);
    expect(res).toEqual({ status: "accepted", request: req.request, reply, verdict: v, switch: v + 1 });
    expect(w.nextSeq).toBe(v + 2);
    expect(proj(w).seed(seed)?.state).toBe("active");
    expectVerifyClean(root);
  });
});

// ---------------------------------------------------------------------------
describe("accepted cost and purge", () => {
  it("after route B the next batch's ceiling is model: no facts", async () => {
    const { root, w } = open();
    const { dream } = await pendingSelf(w);
    expect(confirm(w, dream).res.status).toBe("accepted");
    const u = typed(w, "今天下雨。");
    const r = await runDream(w, fake(() => ({ proposals: [{ op: "create", kind: "naming", content: "今天下雨。", evidence: [u] }] })));
    const round = r.rounds[0];
    console.log("next batch ceiling:", round?.ceiling, "range:", JSON.stringify(round?.range));
    expect(round?.ceiling).toBe("model");
    expect(proj(w).seed(`${round?.batch_id}.c1`)?.nature).toMatchObject({ trust: "model", status: "hypothesis" });
    expectVerifyClean(root);
  });

  it("purging the request or the reply after acceptance clears the seed on replay", async () => {
    for (const which of ["request", "reply", "verdict"] as const) {
      const { w } = open();
      const { dream, seed } = await pendingSelf(w);
      const { req, reply, res } = confirm(w, dream);
      expect(proj(w).seed(seed)?.state).toBe("active");
      const target = which === "request" ? req.request : which === "reply" ? reply : res.verdict;
      const c = proj(w).purgePreview([target]) as { cascade: number[]; seeds: string[] };
      expect(c.seeds).toContain(seed);
      w.purge({ targets: [target], cascade: c.cascade, reason: "user_request", requested_by: "user" });
      const after = proj(w).seed(seed);
      console.log(`purge ${which}:`, JSON.stringify(after ?? null));
      expect(after === undefined || after.state === "invalidated").toBe(true);
      expect(after?.content ?? "").not.toContain("绿茶");
    }
  });
});

// ---------------------------------------------------------------------------
describe("concurrency", () => {
  it("a confirmation written while a dream backend runs makes the round redo; both land consistently", async () => {
    const { root, w } = open();
    const { dream, seed } = await pendingSelf(w);
    const req = issue(w, dream, "c1");
    const reply = typed(w, req.code, "s1", req.request);
    const u = typed(w, "今天下雨。");
    let calls = 0;
    const r = await runDream(
      w,
      fake(() => {
        calls += 1;
        if (calls === 1) expect(submitConfirmation(w, req.request, reply).status).toBe("accepted"); // lands during the call
        return { proposals: [{ op: "create", kind: "naming", content: "今天下雨。", evidence: [u] }] };
      }),
    );
    expect(calls).toBe(2);
    expect(r.status).toBe("written");
    expect(proj(w).seed(seed)?.state).toBe("active");
    expectVerifyClean(root);
  });

  it("random interleavings of confirmations and online writes replay and verify clean", async () => {
    const seen = new Map<string, number>();
    const count = (k: string) => seen.set(k, (seen.get(k) ?? 0) + 1);
    for (let s = 1; s <= 4; s++) {
      const r = prng(s);
      const { root, w } = open();
      const open_: { request: number; code: string }[] = [];
      for (let step = 0; step < 40; step++) {
        const x = r();
        const a = proj(w);
        const pending = a.verdicts().filter((v) => v.stored === "pending");
        if (x < 0.2) {
          await pendingSelf(w, `我喜欢第${step}号茶。`);
        } else if (x < 0.4 && pending.length > 0) {
          const p = pending[Math.floor(r() * pending.length)];
          try {
            open_.push(issue(w, p?.seq ?? -1, p?.change_id ?? ""));
          } catch (e) {
            expect(e).toBeInstanceOf(ConfirmError);
          }
        } else if (x < 0.65 && open_.length > 0) {
          const q = open_.splice(Math.floor(r() * open_.length), 1)[0] as { request: number; code: string };
          const answer = r() < 0.7 ? q.code : "NOPE22";
          const mode = r() < 0.85 ? "typed" : "pasted";
          const reply = w.appendObservation({ channel: "user", input_mode: mode, session: "s1", message_id: `m${w.nextSeq}`, content: answer, reply_to: q.request }).seq;
          try {
            count(submitConfirmation(w, q.request, reply).status);
          } catch (e) {
            expect(e).toBeInstanceOf(ConfirmError);
            count((e as ConfirmError).code);
          }
        } else if (x < 0.72) {
          const obs = w.log().filter((e) => e.kind === "live" && e.type === "observation");
          const t = obs[Math.floor(r() * obs.length)];
          if (t) w.appendRetract({ target: t.seq, reason: "incorrect", requested_by: "user" });
        } else {
          typed(w, `随手记第${step}条。`);
        }
      }
      // Deterministic replay, and verify finds nothing (no verdict_mismatch, no bad switch).
      expect(proj(w).exportHash()).toBe(replayLog(w.log()).exportHash());
      expectVerifyClean(root);
    }
    console.log("interleavings:", JSON.stringify(Object.fromEntries(seen)));
    expect(seen.get("accepted")).toBeGreaterThan(0);
    expect(seen.get("denied")).toBeGreaterThan(0);
    expect([...seen.keys()].some((k) => k.includes("."))).toBe(true); // at least one refusal (a ConfirmError code)
    expect(seen.has("switch.mismatch")).toBe(false); // the simulated and the planned switch always agree
  });
});
