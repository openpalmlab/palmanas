// Spec section 5 steps 4 and 5 with section 11.1 (applied retroactively, user decision of 2026-11-30): a naming
// update of a user fact that an older writer stored as `accepted` in a batch whose ceiling is below user, under an
// effective ruleset of 1. End to end: what verify reports, what the stored switch still does on replay, that route B
// cannot confirm the stored change, and that the host's way forward (a new dream round, then the user's
// confirmation) works and keeps the new content at the batch ceiling. Ruleset 0 as the control. Synthetic data only.
import { afterEach, describe, expect, it } from "vitest";
import { projectionVerifyExtension, replayLog } from "../src/alaya/index.js";
import { ConfirmError, FakeDreamBackend, FakeVerifier, requestConfirmation, runDream, submitConfirmation } from "../src/dream/index.js";
import { payloadCommit } from "../src/jcs.js";
import { LogWriter, verifyLog } from "../src/log/index.js";
import type { DreamChange } from "../src/log/index.js";
import { contradictionSubjectOf } from "../src/rules.js";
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
const proj = (w: LogWriter) => replayLog(w.log());
const fake = (proposals: unknown[]) => new FakeDreamBackend(MODEL, () => ({ proposals }));
const verify = (root: string) => verifyLog(root, NS, { extensions: [projectionVerifyExtension] });

/**
 * Round 1 (runner, ceiling user) makes the user fact. Then, as a writer before the rule wrote them: a web page and the
 * user's newer message, a contradiction check, a dream record (ceiling web) storing the naming update as `accepted`,
 * and the switch applying it.
 */
async function olderNamingUpdate(w: LogWriter): Promise<{ seed: string; u1: number; u2: number; dream: number; switchSeq: number }> {
  const u1 = typed(w, FACT);
  const r1 = (await runDream(w, fake([{ op: "create", kind: "naming", content: FACT, evidence: [u1] }]))).rounds[0];
  expect(r1).toMatchObject({ ceiling: "user", applied: ["c1"] });
  const seed = `${r1?.batch_id}.c1`;
  const page = w.appendObservation({ channel: "web", session: "s1", source: "https://example.org/moved", content: "据说这位用户已经搬到上海。" }).seq;
  const u2 = typed(w, NEWER, "s2");
  const change = { change_id: "c1", op: "update" as const, seed_id: seed, base_version: 1, target_content: FACT, kind: "naming" as const, content: NEWER, conditions: [], evidence: [u1, u2], contradicts: [u2] };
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
  const dream = w.appendDream({ batch_id: "b2", base_switch: r1?.switch ?? null, range: { from_seq: page, to_seq: check }, model: MODEL, ceiling, base_seeds: [seed], changes: [stored] }).seq;
  const switchSeq = w.appendSwitch({ op: "switch", target: dream, applied: ["c1"], voided: [] }).seq;
  return { seed, u1, u2, dream, switchSeq };
}

describe("ruleset 1: an older accepted naming update below a user ceiling, end to end", () => {
  it("verify: the stored accepted is recomputed pending and reported as verdict_mismatch, nothing else", async () => {
    const { root, w } = open(1);
    const { dream } = await olderNamingUpdate(w);
    const r = verify(root);
    expect(r.ok).toBe(false);
    expect(r.findings.map((f) => [f.result, f.seq])).toEqual([["verdict_mismatch", dream]]);
    expect(r.findings[0]?.detail).toContain("change c1: stored accepted, recomputed pending");
  });

  it("switch: on replay the stored switch no longer replaces the fact; the projection notes why", async () => {
    const { w } = open(1);
    const { seed, dream, switchSeq } = await olderNamingUpdate(w);
    const a = proj(w);
    expect(a.seed(seed)).toMatchObject({ content: FACT, state: "active", version: 1, nature: { trust: "user", status: "fact" } });
    expect(a.anomalies).toEqual(expect.arrayContaining([expect.objectContaining({ seq: switchSeq, rule: "verdict" })]));
    expect(a.verdicts().find((v) => v.seq === dream && v.change_id === "c1")).toMatchObject({ stored: "accepted", recomputed: { verdict: "pending" } });
    // Nothing left for a later switch of that record to apply.
    expect(a.planSwitch(dream)).toEqual({ applied: [], voided: [] });
  });

  it("confirm: route B starts only from a change stored as pending, so the stored change cannot be confirmed", async () => {
    const { w } = open(1);
    const { dream } = await olderNamingUpdate(w);
    const n = w.log().length;
    let err: unknown;
    try {
      requestConfirmation(w, dream, "c1");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConfirmError);
    expect((err as ConfirmError).code).toBe("change.not_pending");
    expect(w.log()).toHaveLength(n);
  });

  it("the way forward: a new round proposes the update again, it waits, and the user's code makes it take effect as a hypothesis", async () => {
    const { root, w } = open(1);
    const { seed, u1, u2, dream } = await olderNamingUpdate(w);
    // The next round reads another web page, so its ceiling is below user again.
    w.appendObservation({ channel: "web", session: "s1", source: "https://example.org/moved-again", content: "又有人说这位用户搬走了。" });
    const u3 = typed(w, NEWER, "s3");
    const verifier = new FakeVerifier(CONTRA);
    const r = (await runDream(w, fake([{ op: "update", target: seed, kind: "naming", content: NEWER, evidence: [u1, u2, u3], contradicts: [u3] }]), { verifier })).rounds[0];
    if (r === undefined) throw new Error("no round");
    expect(r.ceiling).toBe("web");
    expect(verifier.contradictionCalls).toHaveLength(1);
    expect(r).toMatchObject({ pending: ["c1"], applied: [], rejected: [] });
    expect(proj(w).seed(seed)).toMatchObject({ content: FACT, version: 1 });

    const issued = requestConfirmation(w, r.dream, "c1");
    const reply = typed(w, issued.code, "s1", issued.request.request);
    expect(submitConfirmation(w, issued.request.request, reply).status).toBe("accepted");
    const after = proj(w).seed(seed);
    expect(after).toMatchObject({ content: NEWER, state: "active", version: 2, nature: { status: "hypothesis" } });
    expect(after?.nature.trust).not.toBe("user");
    // The older record is still reported; the new records add no finding.
    expect(verify(root).findings.map((f) => [f.result, f.seq])).toEqual([["verdict_mismatch", dream]]);
  });
});

describe("ruleset 0: the same records replay as written", () => {
  it("verify is clean and the stored switch replaces the fact", async () => {
    const { root, w } = open(0);
    const { seed } = await olderNamingUpdate(w);
    expect(proj(w).seed(seed)).toMatchObject({ content: NEWER, state: "active", version: 2 });
    const r = verify(root);
    expect(r.findings).toEqual([]);
    expect(r.ok).toBe(true);
  });
});
