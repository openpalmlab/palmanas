// Spec section 5, step 4 (the user's decision of 2026-11-30): in a dream batch
// whose trust ceiling is below user, a change to a seed of trust user that
// passes the contradiction checks waits for the user's confirmation (route B)
// instead of taking effect, under an effective ruleset of 1 or more (section
// 11.1). Checked through the host's dream runner and route B flow, on the
// projection replayed from the log and by verify; plus the replay of records
// a writer before the rule stored (section 11.1). Synthetic data only.
import { afterEach, describe, expect, it } from "vitest";
import { projectionVerifyExtension, replayLog } from "../src/alaya/index.js";
import { ConfirmError, FakeDreamBackend, FakeVerifier, requestConfirmation, runDream, submitConfirmation } from "../src/dream/index.js";
import type { ConfirmErrorCode } from "../src/dream/index.js";
import { payloadCommit } from "../src/jcs.js";
import { LogWriter, verifyLog } from "../src/log/index.js";
import type { DreamChange, LiveEntry } from "../src/log/index.js";
import { confirmCodeHash, contradictionSubjectOf, proposalOf, renderConfirmText } from "../src/rules.js";
import type { Change } from "../src/rules.js";
import { tempRoot } from "./fixtures/log/helpers.js";

const NS = "demo";
const MODEL = "fake-dream@1";
const CONTRA = "contra-check@1";
const FACT = "我住在北京。";
const NEWER = "我其实不住在北京。";
const writers: LogWriter[] = [];
afterEach(() => {
  for (const w of writers.splice(0)) w.close();
});

function open(ruleset: 0 | 1): { root: string; w: LogWriter } {
  const root = tempRoot();
  const w = LogWriter.open(root, NS);
  writers.push(w);
  w.appendConfig({ verifiers: [CONTRA], detectors: ["code-match@1"], importance_threshold: 500, ...(ruleset === 1 ? { ruleset: 1 } : {}) });
  return { root, w };
}

const typed = (w: LogWriter, content: string, session = "s1", replyTo?: number) =>
  w.appendObservation({ channel: "user", input_mode: "typed", session, message_id: `m${w.nextSeq}`, content, ...(replyTo === undefined ? {} : { reply_to: replyTo }) }).seq;
/** A web page in the next batch's range: its ceiling is then web, below user. */
const webPage = (w: LogWriter) => w.appendObservation({ channel: "web", session: "s1", source: "https://example.org/moved", content: "据说这位用户已经搬到上海。" }).seq;
const proj = (w: LogWriter) => replayLog(w.log());
const fake = (proposals: unknown[]) => new FakeDreamBackend(MODEL, () => ({ proposals }));

/** Round 1, ceiling user: a naming fact from an entire typed user message (trust user). */
async function userFact(w: LogWriter): Promise<{ u1: number; seed: string; switchSeq: number }> {
  const u1 = typed(w, FACT);
  const r = await runDream(w, fake([{ op: "create", kind: "naming", content: FACT, evidence: [u1] }]));
  const round = r.rounds[0];
  expect(round).toMatchObject({ ceiling: "user", applied: ["c1"] });
  const seed = `${round?.batch_id}.c1`;
  expect(proj(w).seed(seed)).toMatchObject({ kind: "naming", content: FACT, state: "active", version: 1, nature: { trust: "user", status: "fact" } });
  return { u1, seed, switchSeq: round?.switch ?? -1 };
}

/** Round 2: optionally a web page, then a newer typed message that contradicts the fact; the dream proposes a change of it. */
async function changeRound(w: LogWriter, opts: { page: boolean; verifier?: boolean; propose: (u1: number, u2: number, seed: string) => unknown }) {
  const { u1, seed } = await userFact(w);
  if (opts.page) webPage(w);
  const u2 = typed(w, NEWER, "s2");
  const r = await runDream(w, fake([opts.propose(u1, u2, seed)]), opts.verifier === false ? {} : { verifier: new FakeVerifier(CONTRA) });
  const round = r.rounds[0];
  if (!round) throw new Error("no round");
  return { u1, u2, seed, round };
}

const invalidate = (_u1: number, u2: number, seed: string) => ({ op: "invalidate", target: seed, evidence: [u2], contradicts: [u2] });
const updateNaming = (u1: number, u2: number, seed: string) => ({ op: "update", target: seed, kind: "naming", content: NEWER, evidence: [u1, u2], contradicts: [u2] });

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

// ---------------------------------------------------------------------------
describe("ruleset 1, a batch ceiling below user: a change to a user seed waits for the user", () => {
  it("an invalidation is pending; the request shows what it would invalidate; the code typed under it invalidates the fact", async () => {
    const { root, w } = open(1);
    const { seed, round } = await changeRound(w, { page: true, propose: invalidate });
    expect(round.ceiling).toBe("web");
    expect(round.checks).toEqual([expect.objectContaining({ check: "contradiction", label: "contradicts" })]);
    expect(round).toMatchObject({ pending: ["c1"], applied: [], rejected: [] });
    // Nothing changed yet: the dream's word, even on the user's own contradicting message, is not enough.
    expect(proj(w).seed(seed)).toMatchObject({ content: FACT, state: "active", version: 1 });
    expectVerifyClean(root);

    const issued = requestConfirmation(w, round.dream, "c1");
    // No kind, new content or conditions: an invalidate proposal has none; the user sees the content it would invalidate,
    // and (template v2) the counter-evidence it rests on, the user's own contradicting message.
    expect(issued.request.display).toEqual([`确认 ${round.batch_id}/c1`, "操作：失效", `原内容：「${FACT}」`, `反证：「${NEWER}」`]);
    expect(issued.request.text.split("\n").at(-1)).toMatch(/^确认码摘要：[0-9a-f]{64}$/);
    const reply = typed(w, issued.code, "s1", issued.request.request);
    const res = submitConfirmation(w, issued.request.request, reply);
    expect(res).toMatchObject({ status: "accepted", request: issued.request.request, reply });
    expect(proj(w).seed(seed)).toMatchObject({ content: FACT, state: "invalidated", version: 2 });
    // The user's confirmation produced the change as much as the dream did (spec section 6).
    expect(proj(w).producers()[seed]).toEqual(expect.arrayContaining([round.dream, issued.request.request, reply, res.verdict]));
    expectVerifyClean(root);
  });

  it("a reply that is not the code keeps the fact as it is", async () => {
    const { root, w } = open(1);
    const { seed, round } = await changeRound(w, { page: true, propose: invalidate });
    const issued = requestConfirmation(w, round.dream, "c1");
    const reply = typed(w, "不对，我还住在北京。", "s1", issued.request.request);
    expect(submitConfirmation(w, issued.request.request, reply)).toMatchObject({ status: "denied", switch: null });
    expect(proj(w).seed(seed)).toMatchObject({ content: FACT, state: "active", version: 1, nature: { trust: "user", status: "fact" } });
    expectVerifyClean(root);
  });

  it("a naming update is pending too; once confirmed its new content stays at the batch ceiling (a hypothesis)", async () => {
    const { root, w } = open(1);
    const { seed, round } = await changeRound(w, { page: true, propose: updateNaming });
    expect(round).toMatchObject({ ceiling: "web", pending: ["c1"], applied: [] });
    expect(proj(w).seed(seed)).toMatchObject({ content: FACT, state: "active", version: 1 });
    const issued = requestConfirmation(w, round.dream, "c1");
    // Template v2: the kind line says what the confirmed content will be, a hypothesis, not a fact.
    expect(issued.request.display).toEqual([`确认 ${round.batch_id}/c1`, "种类：事实（确认后为假设）", `原内容：「${FACT}」`, `新内容：「${NEWER}」`, "条件：[]"]);
    const reply = typed(w, issued.code, "s1", issued.request.request);
    expect(submitConfirmation(w, issued.request.request, reply).status).toBe("accepted");
    // The confirmation lets the change replace the fact; it does not raise the new content above the batch ceiling.
    expect(proj(w).seed(seed)).toMatchObject({ content: NEWER, state: "active", version: 2, realm: "observed", nature: { trust: "web", status: "hypothesis" } });
    expectVerifyClean(root);
  });

  it("the contradiction check is still needed first: without a verifier the change is rejected, not pending", async () => {
    const { w } = open(1);
    const { seed, round } = await changeRound(w, { page: true, verifier: false, propose: invalidate });
    expect(round).toMatchObject({ pending: [], applied: [], rejected: [{ change_id: "c1", rule: "contradiction.check" }] });
    expect(proj(w).seed(seed)?.state).toBe("active");
  });
});

// ---------------------------------------------------------------------------
describe("controls: the same change takes effect on the contradiction check alone", () => {
  it("ruleset 1 with a user-level ceiling: invalidated at once", async () => {
    const { root, w } = open(1);
    const { seed, round } = await changeRound(w, { page: false, propose: invalidate });
    expect(round).toMatchObject({ ceiling: "user", applied: ["c1"], pending: [] });
    expect(proj(w).seed(seed)).toMatchObject({ state: "invalidated", version: 2 });
    expectVerifyClean(root);
  });

  it("ruleset 0 below a user ceiling: invalidated at once, as before (section 11.1)", async () => {
    const { root, w } = open(0);
    const { seed, round } = await changeRound(w, { page: true, propose: invalidate });
    expect(round).toMatchObject({ ceiling: "web", applied: ["c1"], pending: [] });
    expect(proj(w).seed(seed)).toMatchObject({ state: "invalidated", version: 2 });
    expectVerifyClean(root);
  });
});

// ---------------------------------------------------------------------------
/**
 * Records as a writer before the rule wrote them: round 2 (ceiling web) stores `accepted` for the invalidation
 * of the user fact, with its contradiction check, and its switch applies it.
 */
async function olderWriterRecords(w: LogWriter): Promise<{ seed: string; dream: number }> {
  const { seed, switchSeq } = await userFact(w);
  const page = webPage(w);
  const u2 = typed(w, NEWER, "s2");
  const change = { change_id: "c1", op: "invalidate" as const, seed_id: seed, base_version: 1, target_content: FACT, evidence: [u2], contradicts: [u2] };
  const check = w.appendCheck((salt) => ({
    check: "contradiction",
    batch_id: "b2",
    change_id: "c1",
    subject_commit: payloadCommit(salt, contradictionSubjectOf(change as unknown as Change)),
    quotes: [u2],
    verifier: CONTRA,
    label: "contradicts",
  })).seq;
  const ceiling = proj(w).dreamCeiling(page, check, [seed]);
  expect(ceiling).toBe("web");
  const stored: DreamChange = { ...change, contradiction: check, verdict: "accepted" };
  const dream = w.appendDream({ batch_id: "b2", base_switch: switchSeq, range: { from_seq: page, to_seq: check }, model: MODEL, ceiling, base_seeds: [seed], changes: [stored] }).seq;
  w.appendSwitch({ op: "switch", target: dream, applied: ["c1"], voided: [] });
  return { seed, dream };
}

describe("records written before the rule (section 11.1)", () => {
  it("ruleset 1: re-judged pending; verify reports verdict_mismatch, the switch no longer applies it, and it cannot be confirmed", async () => {
    const { root, w } = open(1);
    const { seed, dream } = await olderWriterRecords(w);
    const r = verifyLog(root, NS, { extensions: [projectionVerifyExtension] });
    expect(r.findings.map((f) => [f.result, f.seq])).toEqual([["verdict_mismatch", dream]]);
    expect(r.findings[0]?.detail).toContain("change c1: stored accepted, recomputed pending");
    // The switch listed it, but stored and recomputed verdicts disagree: on replay the fact is not invalidated.
    const a = proj(w);
    expect(a.seed(seed)).toMatchObject({ content: FACT, state: "active", version: 1 });
    expect(a.anomalies).toEqual(expect.arrayContaining([expect.objectContaining({ rule: "verdict" })]));
    // Route B starts only from a change stored as pending.
    refused(() => requestConfirmation(w, dream, "c1"), "change.not_pending");
  });

  it("ruleset 0: the same records replay as written; verify is clean", async () => {
    const { root, w } = open(0);
    const { seed } = await olderWriterRecords(w);
    expect(proj(w).seed(seed)).toMatchObject({ state: "invalidated", version: 2 });
    expectVerifyClean(root);
  });
});

// ---------------------------------------------------------------------------
/** A confirm_request for change c1 of `dream` as a host before template v2 wrote it (spec section 5: v0 text). */
function v0Request(w: LogWriter, dream: number, code: string): number {
  const p = (w.log()[dream] as LiveEntry).payload as { batch_id: string; changes: DreamChange[] };
  const change = p.changes[0] as unknown as Change;
  return w.appendCheck((salt) => ({
    check: "confirm_request",
    batch_id: p.batch_id,
    change_id: "c1",
    dream,
    proposal_commit: payloadCommit(salt, proposalOf(change)),
    text: renderConfirmText(p.batch_id, change, confirmCodeHash(salt, code), [], 0),
  })).seq;
}

describe("requests in the v0 template, written before v2, still confirm and verify", () => {
  it.each([
    ["an invalidation", invalidate, `原内容：「${FACT}」`, { state: "invalidated", version: 2 }],
    ["a naming update", updateNaming, "种类：事实", { content: NEWER, state: "active", version: 2 }],
  ] as const)("%s", async (_name, propose, v0Line, after) => {
    const { root, w } = open(1);
    const { seed, round } = await changeRound(w, { page: true, propose });
    const code = "K7M2QX";
    const req = v0Request(w, round.dream, code);
    const text = String(((w.log()[req] as LiveEntry).payload as { text: string }).text);
    expect(text).not.toContain("反证");
    expect(text).not.toContain("确认后为假设");
    expect(text.split("\n")).toContain(v0Line);
    const reply = typed(w, code, "s1", req);
    expect(submitConfirmation(w, req, reply).status).toBe("accepted");
    expect(proj(w).seed(seed)).toMatchObject(after);
    expectVerifyClean(root);
  });
});

// ---------------------------------------------------------------------------
describe("a counter-evidence too long for the v2 request falls back to v0 (spec section 5)", () => {
  // 900 lines: 4500 code points, but every escaped line break costs 10, so the v2 request would be over 8192.
  const LONG = "不住北京\n".repeat(900);

  it("the request is sent in the v0 form, the code typed under it invalidates the fact, and verify is clean", async () => {
    const { root, w } = open(1);
    const { seed } = await userFact(w);
    webPage(w);
    const u2 = typed(w, LONG, "s2");
    const r = await runDream(w, fake([invalidate(0, u2, seed)]), { verifier: new FakeVerifier(CONTRA) });
    const round = r.rounds[0];
    if (!round) throw new Error("no round");
    expect(round).toMatchObject({ ceiling: "web", pending: ["c1"] });
    const issued = requestConfirmation(w, round.dream, "c1");
    expect(issued.request.display).toEqual([`确认 ${round.batch_id}/c1`, "操作：失效", `原内容：「${FACT}」`]);
    const reply = typed(w, issued.code, "s1", issued.request.request);
    expect(submitConfirmation(w, issued.request.request, reply).status).toBe("accepted");
    expect(proj(w).seed(seed)).toMatchObject({ content: FACT, state: "invalidated", version: 2 });
    expectVerifyClean(root);
  });
});

// ---------------------------------------------------------------------------
describe("purging the counter-evidence purges the request that quotes it (spec section 6)", () => {
  // Short and with a backslash: under the content scan's minimum length, and escaped differently in the request,
  // so only the request's links (its dream record, which cites the message) can carry the purge to it.
  const SHORT = "搬了\\家。";

  it("the v2 request quoting the message is in the cascade; afterwards no live record holds its text", async () => {
    const { root, w } = open(1);
    const { seed } = await userFact(w);
    webPage(w);
    const u2 = typed(w, SHORT, "s2");
    const r = await runDream(w, fake([invalidate(0, u2, seed)]), { verifier: new FakeVerifier(CONTRA) });
    const round = r.rounds[0];
    if (!round) throw new Error("no round");
    expect(round).toMatchObject({ pending: ["c1"] });
    const issued = requestConfirmation(w, round.dream, "c1");
    expect(issued.request.display).toContain("反证：「搬了\\\\家。」");

    const c = proj(w).purgeCascade([u2]);
    if ("error" in c) throw new Error(c.error);
    expect(c.cascade).toEqual(expect.arrayContaining([round.dream, issued.request.request]));
    w.purge({ targets: [u2], cascade: c.cascade, reason: "user_request", requested_by: "user" });

    const left = w.log().filter((e) => e.kind === "live").map((e) => JSON.stringify(e.payload));
    expect(left.filter((s) => s.includes("搬了"))).toEqual([]);
    expect(w.log()[issued.request.request]?.kind).toBe("tombstone");
    // The fact is untouched and the pending change is gone with its dream record.
    expect(proj(w).seed(seed)).toMatchObject({ content: FACT, state: "active", version: 1 });
    expectVerifyClean(root);
  });
});
