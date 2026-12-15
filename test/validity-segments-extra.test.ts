// Validity segments (spec/README.md 12.2-12.4) in cases test/time-vectors.test.ts and test/validity-asof.test.ts do
// not reach: a dream create with several sources, a cut of a non-user seed, a route-B change confirmed by the user,
// and the habits column and the manas / audited belief set under as_of. All data is synthetic.
import { describe, expect, it } from "vitest";
import { replayLog, toReplayRecord } from "../src/alaya/index.js";
import { canonicalize, payloadCommit } from "../src/jcs.js";
import type { LogEntry, PayloadByType } from "../src/log/index.js";
import { recall } from "../src/recall/index.js";
import type { RecallResult } from "../src/recall/index.js";
import { confirmCodeHash, proposalOf, renderConfirmText } from "../src/rules.js";
import type { Change } from "../src/rules.js";
import { habitOf, MemLog, NS } from "./fixtures/alaya/memlog.js";

const CTX = { ns: NS, now: "2026-12-08T00:00:00.000Z" };
const JAN = "2025-01-05T08:00:00.000Z";
const MAR = "2025-03-01T08:00:00.000Z";
const JUN = "2025-06-01T08:00:00.000Z";
const CODE = "K7M2QX";
const verdictOf = (m: MemLog, d: number) => (m.entries[d] as { payload: PayloadByType["dream"] }).payload.changes[0]?.verdict;
const both = (m: MemLog) => [m.alaya, replayLog(m.entries)];

describe("12.2 item 1: a dream create", () => {
  it("opens its segment at the earliest et among its evidence, not at the lowest seq or the dream's ts", () => {
    const m = new MemLog();
    m.config();
    const jun = m.typed("我住在北京。", "s1", { occurred_at: JUN });
    const late = m.typed("我住在北京。", "s2");
    const jan = m.typed("我住在北京。", "s3", { occurred_at: JAN });
    const id = `${m.alaya.nextBatchId()}.c1`;
    const d = m.dream([{ op: "create", seed_id: id, base_version: null, kind: "naming", content: "我住在北京。", conditions: [], evidence: [jun, late, jan] }], { from: jun, base_seeds: [] });
    expect(verdictOf(m, d)).toBe("accepted");
    expect(m.alaya.timeline(id)).toBeUndefined();
    m.switch(d);
    for (const a of both(m)) expect(a.timeline(id)).toEqual({ withdrawn: false, segments: [{ version: 1, from: JAN, from_ref: jan, basis: "occurred" }], erased: [] });
  });
});

describe("12.3: a non-user seed", () => {
  it("is cut at the earliest qualifying new evidence: the old version closes there and the new one opens", () => {
    const m = new MemLog();
    m.config();
    const page = (content: string, occurred_at: string, s: string) => m.obs({ channel: "web", session: s, source: `https://example.org/${s}`, content, occurred_at });
    const p1 = page("示例镇的图书馆周一闭馆。", JAN, "p1");
    const p2 = page("示例镇的图书馆改为周二闭馆。", JUN, "p2");
    const p3 = page("示例镇的图书馆改为周二闭馆。", MAR, "p3");
    const id = `p${m.perfume("示例镇的图书馆周一闭馆。", [p1])}`;
    const seed = m.alaya.seed(id);
    expect(seed?.nature.trust).toBe("web");
    const change = { op: "update" as const, seed_id: id, base_version: 1, target_content: seed?.content ?? "", kind: "naming" as const, content: "示例镇的图书馆改为周二闭馆。", conditions: [], evidence: [p1, p2, p3] };
    const d = m.dream([change], { from: p1, base_seeds: [id] });
    expect(verdictOf(m, d)).toBe("accepted");
    m.switch(d);
    const want = { withdrawn: false, segments: [{ version: 1, from: JAN, from_ref: p1, to: MAR, to_ref: p3, basis: "occurred" }, { version: 2, from: MAR, from_ref: p3, basis: "occurred" }], erased: [] };
    for (const a of both(m)) {
      expect(a.timeline(id)).toEqual(want);
      expect(a.validAt("2025-02-01T00:00:00.000Z").map((v) => [v.seed.id, v.seed.version])).toEqual([[id, 1]]);
      expect(a.validAt(MAR).map((v) => [v.seed.id, v.seed.version])).toEqual([[id, 2]]);
    }
  });
});

describe("12.2: a route-B change sets segments only when the user's confirmation takes effect", () => {
  function pending(answer: string) {
    const m = new MemLog();
    m.config(500, ["relevance-check@1"]);
    const a = m.typed("我只喝绿茶。", "s1", { occurred_at: JUN });
    const b = m.typed("我平时只喝绿茶。", "s2", { occurred_at: JAN });
    const id = `${m.alaya.nextBatchId()}.c1`;
    const d = m.dream([{ op: "create", seed_id: id, base_version: null, kind: "habit", ...habitOf(m, [a, b]), evidence: [a, b] }] as never);
    expect(verdictOf(m, d)).toBe("pending");
    const stored = (m.entries[d] as { payload: PayloadByType["dream"] }).payload.changes[0] as unknown as Change;
    const batch_id = id.split(".")[0] as string;
    const req = m.append("check", (salt) => ({ check: "confirm_request", batch_id, change_id: "c1", dream: d, proposal_commit: payloadCommit(salt, proposalOf(stored)), text: renderConfirmText(batch_id, stored, confirmCodeHash(salt, CODE), []) })).seq;
    const reply = m.typed(answer, "s3", { reply_to: req });
    const verdict = m.append("check", { check: "confirm_verdict", request: req, reply, detector: "code-match@1", label: answer === CODE ? "confirm" : "deny" }).seq;
    m.switch(d, [{ change_id: "c1", verdict }]);
    return { m, id, b };
  }

  it("confirmed: the switch opens the segment at the earliest evidence et", () => {
    const { m, id, b } = pending(CODE);
    for (const a of both(m)) {
      expect(a.seed(id)?.state).toBe("active");
      expect(a.timeline(id)).toEqual({ withdrawn: false, segments: [{ version: 1, from: JAN, from_ref: b, basis: "occurred" }], erased: [] });
    }
  });

  it("denied: nothing takes effect and no segment exists", () => {
    const { m, id } = pending("不同意");
    for (const a of both(m)) {
      expect(a.seed(id)).toBeUndefined();
      expect(a.timeline(id)).toBeUndefined();
      expect(a.validAt(MAR)).toEqual([]);
    }
  });
});

describe("12.4 D10: as_of leaves the habits column and the manas / audited belief set on the current state", () => {
  function scene() {
    const m = new MemLog(3);
    m.append("config", { verifiers: ["relevance-check@1"], detectors: ["code-match@1"], importance_threshold: 500, ruleset: 1 } as PayloadByType["config"]);
    const ref = (seq: number) => toReplayRecord(m.entries[seq] as LogEntry).ref;
    const routeA = (kind: "self" | "habit", body: { content: string; conditions: unknown[] }, ev: number[]): string => {
      const batch = m.alaya.nextBatchId();
      const c = { op: "create" as const, seed_id: `${batch}.c1`, base_version: null, kind, ...body, evidence: ev, quotes: ev };
      const rel = m.relevance(batch, "c1", proposalOf({ ...c, change_id: "c1" } as unknown as Change), ev);
      m.switch(m.dream([{ ...c, relevance: rel }] as never, { from: ev[0] ?? 0, base_seeds: [] }));
      return c.seed_id;
    };
    // Naming seeds whose sources say they held from January 2025; the belief and the habit only from their 2026 ts.
    const naming = (text: string, s: string) => `p${m.perfume(text, [m.typed(text, s, { occurred_at: JAN })])}`;
    naming("北京 开会 北京 开会 推荐", "s5");
    naming("绿茶是我早上的饮品。", "s7");
    const q = [m.typed("我的饮品是绿茶。", "q1"), m.typed("我的饮品是绿茶。", "q2")];
    const refs = q.map(ref);
    const belief = routeA("self", { content: canonicalize({ template: "self/0", category: "preference", aspect: "饮品", value: "绿茶", sources: refs, statement: refs[0] as string }), conditions: [] }, q);
    const h = [m.typed("推荐个饮品吧。", "s1"), m.typed("再推荐个饮品吧。", "s2")];
    const habit = routeA("habit", habitOf(m, h, { keyword: "饮品" }, "绿茶"), h);
    expect(m.alaya.validAt(MAR).map((v) => v.seed.id)).not.toContain(belief);
    expect(m.alaya.validAt(MAR).map((v) => v.seed.id)).not.toContain(habit);
    return { m, belief, habit };
  }
  const QUERY = { text: "推荐 绿茶 饮品 北京 开会" };
  const strip = (r: RecallResult) => r.items.map((i) => Object.fromEntries(Object.entries(i).filter(([k]) => k !== "validity")));
  const notMain = (r: RecallResult) => r.trace.items.filter((i) => i.role === "habit" || i.role === "belief");

  it.each(["raw", "manas", "audited"] as const)("%s", async (mode) => {
    const { m, belief, habit } = scene();
    const plain = await recall(m.alaya, QUERY, CTX, { mode, habits: true });
    const past = await recall(m.alaya, { ...QUERY, as_of: MAR }, CTX, { mode, habits: true });
    expect(plain.habits?.map((x) => x.seed_id)).toEqual([habit]);
    expect(past.habits).toEqual(plain.habits);
    // Every main item held at MAR at its current version, so as_of adds validity and changes nothing else.
    expect(past.items.length).toBeGreaterThan(0);
    expect(strip(past)).toEqual(strip(plain));
    expect(notMain(past)).toEqual(notMain(plain));
    if (mode !== "raw") {
      expect(past.items.some((i) => i.manas_adjusted)).toBe(true);
      expect(past.trace.items.filter((i) => i.role === "belief").map((i) => i.seed_id)).toEqual([belief]);
    }
    // Before anything held: no main results, the same habits column.
    const none = await recall(m.alaya, { ...QUERY, as_of: "2000-01-01T00:00:00.000Z" }, CTX, { mode, habits: true });
    expect(none.items).toEqual([]);
    expect(none.habits).toEqual(plain.habits);
  });
});
