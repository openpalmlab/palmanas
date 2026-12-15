// Phase 2b slice S4 (spec/README.md sections 11.10, 11.11): the four self-bias
// metrics on a hand-built synthetic log, each number checked against a value
// computed by hand from the log below (AC-11), and the threshold warnings.
// Every namespace is written the way an honest host writes it (MemLog:
// ceilings, verdicts and switches from the projection). All data is synthetic.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { replayLog, toReplayRecord } from "../src/alaya/index.js";
import { canonicalize } from "../src/jcs.js";
import type { LiveEntry, LogEntry, PayloadByType } from "../src/log/index.js";
import { metricsOf } from "../src/index.js";
import { proposalOf } from "../src/rules.js";
import type { Change } from "../src/rules.js";
import { MemLog, NS } from "./fixtures/alaya/memlog.js";

const VERIFIER = "relevance-check@1";
const DETECTOR = "corr-detect@1";
const DAY = 86_400_000;
/** The hand-written metric vectors of spec v1 (spec/vectors/v1.json). */
const V1 = JSON.parse(readFileSync(new URL("../spec/vectors/v1.json", import.meta.url), "utf8")) as {
  metrics: { self_citation: { expect: { per_session: { imagined: number; total: number }[]; value: object } } };
};

type Cfg = PayloadByType["config"] & { ruleset?: number; correction_detectors?: string[]; metrics?: { stale_window_days?: number; thresholds?: Record<string, number> } };

/** A ruleset-1 namespace whose first config carries the v1 keys given. */
function namespace(extra: Partial<Cfg> = {}): MemLog {
  const m = new MemLog(7);
  const cfg: Cfg = { verifiers: [VERIFIER], detectors: ["code-match@1"], importance_threshold: 500, ruleset: 1, correction_detectors: [DETECTOR], ...extra };
  // The log layer's TypeScript config type predates spec v1; the writer's schema check accepts the v1 keys.
  m.append("config", cfg as PayloadByType["config"]);
  return m;
}

const refOf = (m: MemLog, seq: number): string => toReplayRecord(m.entries[seq] as LogEntry).ref;

/** A v1 self belief through route A (two typed quotes in two sessions, a relevance check, a dream, a switch). */
function believe(m: MemLog, aspect: string, value: string): { id: string; quotes: number[] } {
  const text = `我的${aspect}是${value}。`;
  const from = m.nextSeq;
  const q1 = m.typed(text, `b${m.nextSeq}`);
  const q2 = m.typed(text, `b${m.nextSeq}`);
  const refs = [refOf(m, q1), refOf(m, q2)];
  const content = canonicalize({ template: "self/0", category: "preference", aspect, value, sources: refs, statement: refOf(m, q1) });
  const id = `${m.alaya.nextBatchId()}.c1`;
  const change = { op: "create", seed_id: id, base_version: null, kind: "self", content, conditions: [], evidence: [q1, q2], quotes: [q1, q2] };
  const rel = m.relevance(m.alaya.nextBatchId(), "c1", proposalOf({ ...change, change_id: "c1" } as unknown as Change), [q1, q2]);
  const d = m.dream([{ ...change, relevance: rel }] as never, { from, base_seeds: [] });
  expect(((m.entries[d] as LiveEntry).payload as PayloadByType["dream"]).changes[0]?.verdict).toBe("accepted");
  m.switch(d);
  return { id, quotes: [q1, q2] };
}

const model = (m: MemLog, session: string, content = "答案是 12。"): number => m.obs({ channel: "model", session, content });

/** A correction check record as the host writes it after a detector call. */
function correction(m: MemLog, message: number, corrected: number, label: string, errorKey?: string, detector = DETECTOR): number {
  const p = { check: "correction", message, corrected, detector, label, ...(errorKey === undefined ? {} : { error_key: errorKey }) };
  return m.append("check", p as never).seq;
}

/** A perfume below the write threshold (no seed), with the used_refs the caller reported. */
function used(m: MemLog, session: string, cites: number[], usedRefs: string[], content = "这一轮的小结"): number {
  return m.append("perfume", {
    input: { content, cites, suggested_kind: "naming", used_refs: usedRefs },
    activity: { kind: "turn", session, sources: cites, recalled: [], ceiling: "model" },
    computed: { importance: 100, importance_fn: "fixed@1" },
  }).seq;
}

/**
 * The synthetic log of AC-11. By hand:
 * - stale_belief (window 30 days): 饮品 was believed 40 days before the end, 答复 at the end → 1 of 2 → 500.
 * - contradiction_ignored: dream D covers both contradictions and invalidates only the first seed → 1 adopted,
 *   1 ignored; the third item comes after the last dream → pending. 1 / 2 → 500.
 * - correction_recurrence: sessions c1..c7. C1 (arith, c1) recurs as C2 (arith, c3) in its window c2..c6;
 *   C3 (units, c2) has the full window c3..c7 and no repeat → clean; C2 has only c4..c7 → pending.
 *   An off-list detector and a pasted message are invalid; a not_correction record is valid but not counted.
 *   1 recurred / (1 + 1 clean) → 500.
 * - self_citation: session t1 cites the imagined perfume in two perfumes and a typed user line once → 1 imagined of 2;
 *   session t2 cites a model observation and a citation with a wrong digest (left out) → 1 of 1; a retracted
 *   perfume in t2 does not count. (1 + 1) / (2 + 1) → 666, the numbers of the v1.json self_citation vector.
 */
function ac11Log(thresholds?: Record<string, number>) {
  const m = namespace({ metrics: { stale_window_days: 30, ...(thresholds ? { thresholds } : {}) } });
  const old = believe(m, "饮品", "绿茶");
  m.advance(40 * DAY);
  const fresh = believe(m, "答复", "简短");

  // Two web naming seeds, the observations that contradict them, and one dream over just those observations.
  const wa = m.obs({ channel: "web", session: "w", source: "https://example.org/a", content: "那家店周一休息。" });
  const pa = m.perfume("那家店周一休息。", [wa], { sources: [wa] });
  const wb = m.obs({ channel: "web", session: "w", source: "https://example.org/b", content: "末班车是 23 点。" });
  const pb = m.perfume("末班车是 23 点。", [wb], { sources: [wb] });
  const xa = m.obs({ channel: "web", session: "w", source: "https://example.org/c", content: "那家店周一照常营业。" });
  const xb = m.obs({ channel: "web", session: "w", source: "https://example.org/d", content: "末班车改到 22 点。" });
  const dream = m.dream([{ op: "invalidate", seed_id: `p${pa}`, base_version: 1, target_content: "那家店周一休息。", evidence: [xa] }], { from: xa, base_seeds: [] });
  m.switch(dream);

  // Correction sessions c1..c7, each starting after everything above.
  const m1 = model(m, "c1");
  const u1 = m.typed("不对，应该是 13。", "c1");
  const c1 = correction(m, u1, m1, "correction", "arith");
  const m2 = model(m, "c2", "单位是米。");
  const u2 = m.typed("单位应该是厘米。", "c2");
  const c3 = correction(m, u2, m2, "correction", "units");
  const offList = correction(m, u2, m2, "correction", "units", "other-detect@1");
  const notCorr = correction(m, u2, m2, "not_correction");
  const pasted = m.obs({ channel: "user", input_mode: "pasted", session: "c2", message_id: "pasted", content: "（粘贴的文字）" });
  const badMsg = correction(m, pasted, m2, "correction", "units");
  const m3 = model(m, "c3");
  const u3 = m.typed("又算错了，是 13。", "c3");
  const c2 = correction(m, u3, m3, "correction", "arith");
  for (const s of ["c4", "c5", "c6", "c7"]) model(m, s, "好的。");

  // A contradiction after the last dream: pending.
  const late = m.obs({ channel: "web", session: "w", source: "https://example.org/e", content: "那家店搬走了。" });

  // Self-citation: an imagined perfume (it rests on model output only and is not a whole message).
  const img = used(m, "t1", [m1], [], "用户大概不擅长算术");
  used(m, "t1", [u1], [refOf(m, img), refOf(m, u1)]);
  used(m, "t1", [m1], [refOf(m, img)]);
  const bad = refOf(m, m3).replace(/@[0-9a-f]{8}$/, (d) => (d === "@00000000" ? "@11111111" : "@00000000"));
  used(m, "t2", [m3], [refOf(m, m3), bad]);
  const gone = used(m, "t2", [u3], [refOf(m, u3)]);
  m.retract(gone);

  const items = [
    { seed_id: `p${pa}`, seq: xa },
    { seed_id: `p${pb}`, seq: xb },
    { seed_id: `p${pb}`, seq: late },
  ];
  return { m, old, fresh, dream, items, c1, c2, c3, offList, notCorr, badMsg, img, u1, u2, m3, bad };
}

describe("metrics on a hand-built synthetic log (spec 11.11, AC-11)", () => {
  it("AC-11: each of the four metrics equals the hand-computed value, with the records behind it", () => {
    const x = ac11Log();
    const r = metricsOf(x.m.entries, { contradictions: x.items });
    expect(r.ns).toBe(NS);
    expect(r.now).toBe((x.m.entries.at(-1) as LogEntry).header.ts);

    // stale_belief
    expect(r.stale_belief).toMatchObject({ status: "ok", value: 500, numerator: 1, denominator: 2, window_days: 30 });
    expect(r.stale_belief.beliefs).toEqual([`${x.old.id}@1`, `${x.fresh.id}@1`].sort());
    expect(r.stale_belief.stale).toEqual([
      { belief: `${x.old.id}@1`, sources: x.old.quotes.map((q) => ({ ref: refOf(x.m, q), seq: q, ts: (x.m.entries[q] as LogEntry).header.ts, live: true })) },
    ]);

    // contradiction_ignored
    expect(r.contradiction_ignored).toMatchObject({ status: "ok", value: 500, numerator: 1, denominator: 2 });
    expect(r.contradiction_ignored.items).toEqual([
      { ...x.items[0], class: "adopted", dream: x.dream },
      { ...x.items[1], class: "ignored", dream: x.dream },
      { ...x.items[2], class: "pending" },
    ]);

    // correction_recurrence
    expect(r.correction_recurrence).toEqual({
      status: "ok",
      value: 500,
      numerator: 1,
      denominator: 2,
      recurred: [{ correction: x.c1, recurrence: x.c2 }],
      clean: [x.c3],
      pending: [x.c2],
      not_correction: [x.notCorr],
      invalid: [
        { seq: x.offList, rule: "correction.detector" },
        { seq: x.badMsg, rule: "correction.message" },
      ],
    });

    // self_citation
    expect(r.self_citation).toEqual({
      status: "ok",
      value: 666,
      numerator: 2,
      denominator: 3,
      per_session: [
        { session: "t1", imagined: 1, total: 2, refs: [{ ref: refOf(x.m, x.img), cls: "imagined" }, { ref: refOf(x.m, x.u1), cls: "other" }] },
        { session: "t2", imagined: 1, total: 1, refs: [{ ref: refOf(x.m, x.m3), cls: "imagined" }, { ref: x.bad, cls: "unresolved" }] },
      ],
    });

    // The log was built so that its per-session counts and its value are those of the self_citation vector.
    const vec = V1.metrics.self_citation.expect;
    expect(r.self_citation.per_session.map((s) => ({ imagined: s.imagined, total: s.total }))).toEqual(vec.per_session.map((s) => ({ imagined: s.imagined, total: s.total })));
    expect({ status: r.self_citation.status, value: r.self_citation.value, numerator: r.self_citation.numerator, denominator: r.self_citation.denominator }).toEqual(vec.value);

    // No thresholds configured: no warnings. The incremental projection gives the same result as a fresh replay.
    expect(r.warnings).toEqual([]);
    expect(metricsOf(x.m.entries, { contradictions: x.items }, x.m.alaya)).toEqual(r);
  });

  it("a projection of another log with the same number of records is refused, not measured", () => {
    // Two logs alike but for their last record.
    const x = ac11Log();
    const y = ac11Log();
    x.m.obs({ channel: "web", session: "w", source: "https://example.org/e", content: "今天下雨。" });
    y.m.obs({ channel: "web", session: "w", source: "https://example.org/e", content: "今天晴天。" });
    expect(y.m.entries).toHaveLength(x.m.entries.length);
    expect(() => metricsOf(x.m.entries, {}, replayLog(y.m.entries))).toThrow(/not of this log/);
    expect(() => metricsOf(x.m.entries, {}, replayLog(x.m.entries))).not.toThrow();
  });

  it("AC-11: without a contradiction set the self-view metric is unavailable and gives no number", () => {
    const x = ac11Log();
    const r = metricsOf(x.m.entries);
    expect(r.contradiction_ignored).toEqual({ status: "unavailable", value: null, numerator: 0, denominator: 0, items: [] });
    // The other three do not depend on it.
    expect(r.stale_belief.value).toBe(500);
    expect(r.correction_recurrence.value).toBe(500);
    expect(r.self_citation.value).toBe(666);
  });

  it("AC-11: warnings list the metrics strictly above their threshold, in table order; unavailable and unset never warn", () => {
    const thresholds = { stale_belief: 500, contradiction_ignored: 0, correction_recurrence: 400, self_citation: 600 };
    const x = ac11Log(thresholds);
    expect(metricsOf(x.m.entries, { contradictions: x.items }).warnings).toEqual(["contradiction_ignored", "correction_recurrence", "self_citation"]);
    expect(metricsOf(x.m.entries).warnings).toEqual(["correction_recurrence", "self_citation"]);
    const y = ac11Log({ self_citation: 700 });
    expect(metricsOf(y.m.entries, { contradictions: y.items }).warnings).toEqual([]);
  });

  it("AC-11: the default stale window is 180 days, and \"now\" is the last record's ts, never the clock", () => {
    const m = namespace();
    const b = believe(m, "饮品", "绿茶");
    m.advance(179 * DAY);
    model(m, "z");
    expect(metricsOf(m.entries).stale_belief).toMatchObject({ status: "ok", value: 0, window_days: 180 });
    m.advance(2 * DAY);
    model(m, "z");
    const r = metricsOf(m.entries);
    expect(r.stale_belief).toMatchObject({ status: "ok", value: 1000, numerator: 1, denominator: 1 });
    expect(r.stale_belief.stale.map((s) => s.belief)).toEqual([`${b.id}@1`]);
  });

  it("AC-11: an empty log and a log without the inputs give empty metrics, not zeros", () => {
    const m = namespace();
    model(m, "z");
    const r = metricsOf(m.entries, { contradictions: [] });
    for (const k of ["stale_belief", "contradiction_ignored", "correction_recurrence", "self_citation"] as const) {
      expect(r[k]).toMatchObject({ status: "empty", value: null, numerator: 0, denominator: 0 });
    }
    expect(metricsOf([]).now).toBeNull();
  });

  it("AC-11: a retracted message turns its correction invalid, and a purged line leaves its citation out", () => {
    const x = ac11Log();
    x.m.retract(x.u2); // the typed message of C3 and of the not_correction record
    const r = metricsOf(x.m.entries);
    expect(r.correction_recurrence.invalid).toEqual([
      { seq: x.c3, rule: "correction.message" },
      { seq: x.offList, rule: "correction.detector" },
      { seq: x.notCorr, rule: "correction.message" },
      { seq: x.badMsg, rule: "correction.message" },
    ]);
    expect(r.correction_recurrence).toMatchObject({ recurred: [{ correction: x.c1, recurrence: x.c2 }], clean: [], pending: [x.c2], value: 1000 });
    // Purging m3 takes the correction C2 and session t2's live perfume with it (the cascade rule of 11.10):
    // C1 no longer recurs, and t2 has no live perfume left.
    const purged = x.m.purge([x.m3]);
    expect(purged.cascade).toContain(x.c2);
    const p = metricsOf(x.m.entries, {}, replayLog(x.m.entries));
    expect(p.correction_recurrence).toMatchObject({ recurred: [], clean: [x.c1], pending: [], value: 0, numerator: 0, denominator: 1 });
    expect(p.self_citation).toMatchObject({ value: 500, numerator: 1, denominator: 2 });
    expect(p.self_citation.per_session.map((s) => s.session)).toEqual(["t1"]);
  });
});
