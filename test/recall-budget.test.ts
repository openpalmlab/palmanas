// recall under adversarial activation conditions
// (spec/README.md section 3): dream-written seeds whose conditions take most of
// the recall budget each. One recall with the default budget must stop at the
// limit, mark every later seed budget_exhausted (never activated, also plain
// seeds without conditions), and finish in bounded time. All data is synthetic.
import { describe, expect, it } from "vitest";
import { MAX_QUERY_CODE_POINTS, MAX_RECALL_BUDGET } from "../src/conditions/index.js";
import type { Alaya, Seed } from "../src/alaya/index.js";
import { Bm25Retriever, recall } from "../src/index.js";
import { MAX_QUERY_TERMS, terms } from "../src/recall/index.js";
import { MemLog, NS } from "./fixtures/alaya/memlog.js";

const NOW = "2026-11-21T00:00:00.000Z";

/** 16 conditions, each not(any(4 x any(...))) over 58 failing substring keywords: 64 nodes, true when evaluated in full. */
function adversarialConditions(): object[] {
  const keyword = (i: number) => ({ keyword: `丁丁${String.fromCodePoint(0x4e10 + i)}` }); // never in the query
  const leaves = Array.from({ length: 58 }, (_, i) => keyword(i));
  const cond = { any: [leaves.slice(0, 16), leaves.slice(16, 32), leaves.slice(32, 48), leaves.slice(48)].map((l) => ({ any: l })) };
  return Array.from({ length: 16 }, () => ({ not: cond }));
}

describe("recall: evaluation budget", () => {
  it("stops an adversarial recall at the default limit, in bounded time, and activates nothing after it", async () => {
    const m = new MemLog();
    m.config();
    const a = m.typed("丁 notes", "s1");
    const b = m.typed("丁 more notes", "s2");
    const batch = m.alaya.nextBatchId();
    const hostile = 20;
    const changes = [
      // Short, query-dense content: ranked (and so evaluated) first.
      ...Array.from({ length: hostile }, (_, i) => ({ content: "丁".repeat(8) + String(i).padStart(2, "0"), conditions: adversarialConditions() })),
      // Plain seeds without conditions, ranked after them: active under an unbudgeted check.
      ...Array.from({ length: 3 }, (_, i) => ({ content: `plain seed ${i} that mentions 丁 once among many other words here`, conditions: [] })),
    ].map((c, i) => ({ op: "create", seed_id: `${batch}.c${i + 1}`, base_version: null, kind: "naming", evidence: [a, b], ...c }));
    m.switch(m.dream(changes as never));
    const plain = [hostile + 1, hostile + 2, hostile + 3].map((n) => `${batch}.c${n}`);
    expect(plain.every((id) => m.alaya.seed(id)?.state === "active")).toBe(true);

    const text = "丁".repeat(MAX_QUERY_CODE_POINTS);
    const started = performance.now();
    const r = await recall(m.alaya, { text, limit: 256 }, { ns: NS, now: NOW }, { candidates: 256 });
    const ms = performance.now() - started;

    const t = r.trace;
    expect(t.budget).toEqual({ limit: MAX_RECALL_BUDGET, spent: MAX_RECALL_BUDGET, exhausted: true });
    expect(t.counts.candidates).toBe(hostile + 3);
    expect(t.counts.evaluated).toBe(hostile + 3);
    // All are dream-written (lowest tier), so evaluation follows their change order in the dream.
    expect(t.items.slice(hostile).map((i) => i.seed_id)).toEqual(plain);
    // Each hostile seed is stopped at the per-seed cap (1/16 of the budget). After 15 caps only one cap is
    // left, so the 16th runs into the end of the budget, and every later seed is budget_exhausted.
    expect(t.items.slice(0, 15).every((i) => i.outcome === "seed_cap_exceeded")).toBe(true);
    expect(t.items.slice(15).every((i) => i.outcome === "budget_exhausted")).toBe(true);
    expect(r.items).toEqual([]);
    expect(t.counts).toMatchObject({ activated: 0, seed_cap_exceeded: 15, budget_exhausted: hostile + 3 - 15, hit_not_activated: 0, returned: 0 });
    // Bounded: the budget caps condition work at 2e7 units (about 0.13 s measured on Node 24 in conditions-budget).
    expect(ms).toBeLessThan(3000);
    console.info(`[recall] default budget: 15 of ${hostile} adversarial seeds stopped at the per-seed cap, ${ms.toFixed(0)} ms`);
  });

  it("adversarial dream seeds written first and ranked first cannot starve a user fact", async () => {
    const m = new MemLog();
    m.config();
    const a = m.typed("丁 notes", "s1");
    const b = m.typed("丁 more notes", "s2");
    const batch = m.alaya.nextBatchId();
    const hostile = 40;
    const changes = Array.from({ length: hostile }, (_, i) => ({
      op: "create",
      seed_id: `${batch}.c${i + 1}`,
      base_version: null,
      kind: "naming",
      evidence: [a, b],
      content: "丁".repeat(8) + String(i).padStart(2, "0"),
      conditions: adversarialConditions(),
    }));
    m.switch(m.dream(changes as never));
    // The user's own words, written after the dream (later seq) and ranked below every hostile seed.
    const o = m.typed("丁 is my family name, written with one stroke and a hook, as I said before.", "s1");
    const fact = `p${m.perfume("丁 is my family name, written with one stroke and a hook, as I said before.", [o])}`;
    expect(m.alaya.seed(fact)?.nature).toMatchObject({ trust: "user", status: "fact" });
    expect(m.alaya.seed(`${batch}.c1`)?.nature.trust).toBe("model");

    const text = "丁".repeat(MAX_QUERY_CODE_POINTS);
    const r = await recall(m.alaya, { text, limit: 256 }, { ns: NS, now: NOW }, { candidates: 256 });
    const t = r.trace;
    // Ranking puts the fact last; evaluation puts it first.
    expect(t.counts.candidates).toBe(hostile + 1);
    expect(t.items[0]).toEqual({ seed_id: fact, version: 1, outcome: "activated" });
    expect(r.items.map((i) => i.seed_id)).toEqual([fact]);
    expect(t.counts).toMatchObject({ activated: 1, seed_cap_exceeded: 15, budget_exhausted: hostile - 15, returned: 1 });
    expect(t.budget.exhausted).toBe(true);

    // Even with a budget smaller than one cap above the floor, the fact is evaluated before any hostile seed.
    const small = await recall(m.alaya, { text, limit: 256 }, { ns: NS, now: NOW }, { candidates: 256, budget: 1000 });
    expect(small.items.map((i) => i.seed_id)).toEqual([fact]);
    expect(small.trace.items.slice(1).every((i) => i.outcome === "budget_exhausted")).toBe(true);
  });

  it("dream seeds that copy user messages verbatim (user/fact) but carry dream-written conditions cannot starve a user fact", async () => {
    // Reproduction: a dream whose range holds only user messages (ceiling user) copies them verbatim,
    // so each copy is projected as user/fact; its conditions are the dream's own, adversarial ones.
    const m = new MemLog();
    m.config();
    const a = m.typed("丁 notes", "s1");
    const b = m.typed("丁 more notes", "s2");
    const c = m.typed("丁 is short", "s3");
    const batch = m.alaya.nextBatchId();
    const copies = 20;
    const changes = Array.from({ length: copies }, (_, i) => ({
      op: "create",
      seed_id: `${batch}.c${i + 1}`,
      base_version: null,
      kind: "naming",
      evidence: [a, b, c],
      content: i % 2 === 0 ? "丁 notes" : "丁 more notes",
      conditions: adversarialConditions(),
    }));
    m.switch(m.dream(changes as never, { from: a }));
    expect(m.alaya.seed(`${batch}.c1`)?.nature).toMatchObject({ trust: "user", status: "fact" });
    // The real user fact, written after the dream and ranked below the short copies.
    const fact = `p${m.perfume("丁 is short", [c])}`;
    expect(m.alaya.seed(fact)?.nature).toMatchObject({ trust: "user", status: "fact" });

    const text = "丁".repeat(MAX_QUERY_CODE_POINTS);
    const r = await recall(m.alaya, { text, limit: 256 }, { ns: NS, now: NOW }, { candidates: 256 });
    expect(r.trace.counts.candidates).toBe(copies + 1);
    expect(r.trace.items[0]).toEqual({ seed_id: fact, version: 1, outcome: "activated" });
    expect(r.items.map((i) => i.seed_id)).toEqual([fact]);
    expect(r.trace.counts).toMatchObject({ activated: 1, seed_cap_exceeded: 15, budget_exhausted: copies - 15 });
  });

  it("retrieval is linear: a query of 8192 distinct CJK characters over 20000 seeds stays fast", () => {
    // Before the fix, df and scoring looped over every query term for every seed: about 10 s here, budget spent 0.
    const n = 20_000;
    const seeds: Seed[] = Array.from({ length: n }, (_, i) => ({
      id: `s${String(i).padStart(5, "0")}`,
      kind: "naming",
      origin: "acquired",
      content: `seed ${i} ${String.fromCodePoint(0x4e00 + (i % MAX_QUERY_CODE_POINTS))}${String.fromCodePoint(0x4e00 + ((i * 7) % MAX_QUERY_CODE_POINTS))}`,
      conditions: [],
      nature: { valence: "neutral", trust: "user", status: "fact" },
      realm: "observed",
      edges: [],
      version: 1,
      state: "active",
      ingested_at: "2026-11-20T08:00:00.000Z",
    }));
    const text = Array.from({ length: MAX_QUERY_CODE_POINTS }, (_, i) => String.fromCodePoint(0x4e00 + i)).join("");
    expect(new Set(terms(text)).size).toBeGreaterThan(MAX_QUERY_TERMS);

    let started = performance.now();
    const found = new Bm25Retriever().retrieve({ query: text, seeds, limit: 64 });
    const retrieveMs = performance.now() - started;
    expect(found).toHaveLength(64);

    // The same through recall (a stand-in projection: recall reads only isStale, nextSeq, seeds() and conditionOrder()).
    const alaya = { isStale: false, nextSeq: 0, seeds: () => seeds, conditionOrder: () => undefined } as unknown as Alaya;
    started = performance.now();
    return recall(alaya, { text }, { ns: NS, now: NOW }, { budget: 1 }).then((r) => {
      const recallMs = performance.now() - started;
      expect(r.trace.counts.pool).toBe(n);
      expect(r.trace.budget.spent).toBe(0);
      expect(retrieveMs).toBeLessThan(2000);
      expect(recallMs).toBeLessThan(3000);
      console.info(`[recall] BM25 over ${n} seeds, 8192 distinct CJK query characters: retrieve ${retrieveMs.toFixed(0)} ms, recall ${recallMs.toFixed(0)} ms`);
    });
  });
});
