// AC-8 with manas and audited (spec/README.md section 11.6): the habits column is evaluated after every main candidate,
// after the manas / audited reordering, and never changes the main results in
// any mode; a trace lists main candidates, then habit candidates, then cited
// beliefs (`v1TraceItems`). One namespace under ruleset 1 with a route-A self
// belief, naming seeds agreeing with it or not, and a route-A habit. Built the
// way an honest host writes it (MemLog); synthetic data only.
import { describe, expect, it } from "vitest";
import { Alaya, replayLog, toReplayRecord } from "../src/alaya/index.js";
import { canonicalize } from "../src/jcs.js";
import { recall } from "../src/index.js";
import type { RecallResult } from "../src/index.js";
import type { LogEntry, PayloadByType } from "../src/log/index.js";
import { proposalOf } from "../src/rules.js";
import type { Change } from "../src/rules.js";
import { habitOf, MemLog, NS } from "./fixtures/alaya/memlog.js";

const CTX = { ns: NS, now: "2026-11-26T00:00:00.000Z" };
const QUERY = { text: "推荐 绿茶 饮品 北京 开会" };

const refOf = (m: MemLog, seq: number): string => toReplayRecord(m.entries[seq] as LogEntry).ref;

/** Route A: the same typed message in two sessions, quoted, with a relevance check bound to the proposal. */
function routeA(m: MemLog, change: { kind: "self" | "habit"; content: string; conditions: unknown[]; evidence: number[]; quotes: number[] }, from: number): string {
  const batch = m.alaya.nextBatchId();
  const c = { op: "create" as const, seed_id: `${batch}.c1`, base_version: null, ...change };
  const rel = m.relevance(batch, "c1", proposalOf({ ...c, change_id: "c1" } as unknown as Change), change.quotes);
  m.switch(m.dream([{ ...c, relevance: rel }] as never, { from, base_seeds: [] }));
  return c.seed_id;
}

function scene() {
  const m = new MemLog(3);
  m.append("config", { verifiers: ["relevance-check@1"], detectors: ["code-match@1"], importance_threshold: 500, ruleset: 1 } as PayloadByType["config"]);
  // Self belief 饮品 = 绿茶.
  let from = m.nextSeq;
  const q1 = m.typed("我的饮品是绿茶。", "q1");
  const q2 = m.typed("我的饮品是绿茶。", "q2");
  const refs = [refOf(m, q1), refOf(m, q2)];
  const belief = routeA(m, { kind: "self", content: canonicalize({ template: "self/0", category: "preference", aspect: "饮品", value: "绿茶", sources: refs, statement: refs[0] as string }), conditions: [], evidence: [q1, q2], quotes: [q1, q2] }, from);
  // Naming seeds: ranked ahead by BM25 or not, agreeing with the belief or not.
  const naming = (text: string, session: string) => `p${m.perfume(text, [m.typed(text, session)])}`;
  const seeds = [naming("北京 开会 北京 开会 推荐", "s5"), naming("明天在北京开会。", "s6"), naming("绿茶是我早上的饮品。", "s7")];
  // A route-A habit whose trigger the query meets.
  from = m.nextSeq;
  const h = [m.typed("推荐个饮品吧。", "s1"), m.typed("再推荐个饮品吧。", "s2")];
  const habit = routeA(m, { kind: "habit", ...habitOf(m, h, { keyword: "饮品" }, "绿茶"), evidence: h, quotes: h }, from);
  expect(m.alaya.seed(belief)).toMatchObject({ kind: "self", state: "active" });
  expect(m.alaya.seed(habit)).toMatchObject({ kind: "habit", state: "active" });
  return { m, belief, habit, seeds };
}

const roles = (r: RecallResult) => r.trace.items.map((i) => i.role ?? "main");

describe("AC-8: habits under manas and audited", () => {
  it.each(["raw", "manas", "audited"] as const)("%s: the habits switch changes neither the main results nor their order; trace is main, habits, beliefs", async (mode) => {
    const { m, belief, habit } = scene();
    const off = await recall(m.alaya, QUERY, CTX, { mode });
    const on = await recall(m.alaya, QUERY, CTX, { mode, habits: true });
    // The main results, with every manas field (manas_refs, contradicting), are identical.
    expect(on.items).toEqual(off.items);
    expect(on.trace.counts).toEqual(off.trace.counts);
    expect(on.trace.activated).toEqual(off.trace.activated);
    expect(on.habits?.map((x) => x.seed_id)).toEqual([habit]);
    // Trace order (spec 11.6, v1TraceItems): every main candidate, then the habit candidates, then cited beliefs.
    const r = roles(on);
    const firstHabit = r.indexOf("habit");
    expect(firstHabit).toBeGreaterThan(0);
    expect(r.slice(0, firstHabit).every((x) => x === "main")).toBe(true);
    expect(r.slice(firstHabit).every((x) => x !== "main")).toBe(true);
    expect(r.slice(r.lastIndexOf("habit") + 1).every((x) => x === "belief")).toBe(true);
    // Without the column, the same trace minus the habit items.
    expect(on.trace.items.filter((i) => i.role !== "habit")).toEqual(off.trace.items);
    // The habit is evaluated after every main candidate: it spends budget only on top of what they spent.
    expect(on.trace.budget.spent).toBeGreaterThanOrEqual(off.trace.budget.spent);
    if (mode === "raw") {
      expect(r).not.toContain("belief");
    } else {
      // Manas did adjust: the agreeing seed moved up and cites the belief, so the comparison above is not vacuous.
      expect(on.items.some((i) => i.manas_adjusted)).toBe(true);
      expect(on.trace.items.filter((i) => i.role === "belief").map((i) => i.seed_id)).toEqual([belief]);
    }
  });

  it("manas and audited reorder the main results only; the habits column is the same in every mode", async () => {
    const { m } = scene();
    const raw = await recall(m.alaya, QUERY, CTX, { habits: true });
    for (const mode of ["manas", "audited"] as const) {
      const r = await recall(m.alaya, QUERY, CTX, { mode, habits: true });
      expect(r.items.map((i) => i.seed_id)).not.toEqual(raw.items.map((i) => i.seed_id));
      expect([...r.items.map((i) => i.seed_id)].sort()).toEqual([...raw.items.map((i) => i.seed_id)].sort());
      expect(r.habits).toEqual(raw.habits);
      expect(r.trace.items.filter((i) => i.role === "habit")).toEqual(raw.trace.items.filter((i) => i.role === "habit"));
    }
  });
});

describe("checkpoint round trip of a ruleset-1 self belief and habit", () => {
  type State = ReturnType<Alaya["checkpointState"]>;
  const roundTrip = (m: MemLog, edit: (state: State) => void = () => undefined): { full: Alaya; restored: Alaya } => {
    const full = replayLog(m.entries);
    const state = JSON.parse(JSON.stringify(full.checkpointState())) as State;
    edit(state);
    return { full, restored: Alaya.restore(m.entries.map(toReplayRecord), state) };
  };

  it("restore gives the same self beliefs, habit strength and recall as a full replay", async () => {
    const { m, habit } = scene();
    const { full, restored } = roundTrip(m);
    expect(full.selfBeliefs().length).toBeGreaterThan(0);
    expect(restored.selfBeliefs()).toEqual(full.selfBeliefs());
    expect(restored.habitStrength(habit)).toEqual(full.habitStrength(habit));
    expect(restored.exportHash()).toBe(full.exportHash());
    for (const mode of ["raw", "manas", "audited"] as const) {
      expect(await recall(restored, QUERY, CTX, { mode, habits: true })).toEqual(await recall(full, QUERY, CTX, { mode, habits: true }));
    }
  });

  // The export hash leaves out a seed's ruleset, so comparing it alone would miss a checkpoint that lost it: restored
  // as 0 (fail closed), the self belief is gone from selfBeliefs() while the export hash is unchanged.
  it("a checkpoint without ruleset restores no v1 self belief, and the export hash does not show it", () => {
    const { m, belief } = scene();
    const { full, restored } = roundTrip(m, (state) => {
      for (const s of state.seeds) delete s.ruleset;
    });
    expect(full.selfBeliefs().map((b) => b.seed_id)).toContain(belief);
    expect(restored.selfBeliefs()).toEqual([]);
    expect(restored.exportHash()).toBe(full.exportHash());
  });
});
