// recall evaluation order inside one tier (spec/README.md
// section 3): seeds are ordered by the seq of the record that last set their
// current conditions, derived by replay. A later dream that updates old seeds
// with adversarial conditions must not inherit their old creation seq and so
// starve a seed whose conditions were set before that update (the victim was a route-A habit
// until spec v1 moved habits out of the main results into the habits column, section 11.6, so it is now a
// dream-conditioned user seed in the same lowest tier). Also: a
// seed with very many producers must not break recall. All data
// is synthetic.
import { describe, expect, it } from "vitest";
import { Alaya } from "../src/alaya/index.js";
import type { ReplayRecord } from "../src/alaya/index.js";
import { MAX_QUERY_CODE_POINTS } from "../src/conditions/index.js";
import type { Json } from "../src/jcs.js";
import { recall } from "../src/index.js";
import { MemLog, NS } from "./fixtures/alaya/memlog.js";

const CTX = { ns: NS, now: "2026-11-21T00:00:00.000Z" };

/** 16 conditions, each not(any(4 x any(...))) over 58 failing substring keywords: true when evaluated in full. */
function adversarialConditions(): object[] {
  const keyword = (i: number) => ({ keyword: `丁丁${String.fromCodePoint(0x4e10 + i)}` }); // never in the query
  const leaves = Array.from({ length: 58 }, (_, i) => keyword(i));
  const cond = { any: [leaves.slice(0, 16), leaves.slice(16, 32), leaves.slice(32, 48), leaves.slice(48)].map((l) => ({ any: l })) };
  return Array.from({ length: 16 }, () => ({ not: cond }));
}

/** Old model-trust seeds, then a dream-conditioned user seed, then (optionally) a dream that rewrites the old seeds' conditions. */
function scenario(attack: "update" | "create" | "none") {
  const m = new MemLog();
  m.config();
  const a = m.typed("丁丁 notes", "s0");
  const old = Array.from({ length: 20 }, (_, i) => {
    const content = `丁丁 note ${String(i).padStart(2, "0")}`;
    return { id: `p${m.perfume(content, [a], { ceiling: "model" })}`, content };
  });
  // After them, a dream whose range starts after the model-ceiling perfumes writes a user seed with conditions.
  const q1 = m.typed("I only drink green tea.", "s1");
  const q2 = m.typed("I usually only drink green tea.", "s2");
  const batch = m.alaya.nextBatchId();
  const change = { op: "create" as const, seed_id: `${batch}.c1`, base_version: null, kind: "naming" as const, content: "I only drink green tea.", conditions: [{ keyword: "drinks" }], evidence: [q1, q2] };
  const victimSwitch = m.switch(m.dream([change], { from: q1, base_seeds: [] }));
  const victim = `${batch}.c1`;
  expect(m.alaya.seed(victim)).toMatchObject({ kind: "naming", nature: { trust: "user" }, state: "active", conditions: [{ keyword: "drinks" }] });

  let attackSwitch = -1;
  if (attack === "update") {
    const changes = old.map((s) => ({ op: "update", seed_id: s.id, base_version: 1, target_content: s.content, kind: "naming", content: s.content, conditions: adversarialConditions(), evidence: [a] }));
    attackSwitch = m.switch(m.dream(changes as never));
    for (const s of old) expect(m.alaya.seed(s.id)).toMatchObject({ version: 2, state: "active", conditions: adversarialConditions() });
  } else if (attack === "create") {
    const next = m.alaya.nextBatchId();
    const changes = old.map((s, i) => ({ op: "create", seed_id: `${next}.c${i + 1}`, base_version: null, kind: "naming", content: s.content, conditions: adversarialConditions(), evidence: [a] }));
    attackSwitch = m.switch(m.dream(changes as never));
  }
  return { m, victim, victimSwitch, attackSwitch, old: old.map((s) => s.id) };
}

const QUERY = { text: ("drinks green tea " + "丁".repeat(MAX_QUERY_CODE_POINTS)).slice(0, MAX_QUERY_CODE_POINTS) };
// These tests are about evaluation order under a costly query: retrieval must see the whole query so that every
// seed is a candidate (query sanitizing would retrieve by its last 250 code points). Conditions see it either way.
const WHOLE = { sanitize: false };

describe("recall: order inside the lowest tier", () => {
  it("regression: a later dream that updates old seeds with adversarial conditions no longer starves an earlier dream-conditioned seed", async () => {
    const { m, victim, victimSwitch, attackSwitch, old } = scenario("update");
    // The order key is the record that set the current conditions: the switches, not the old perfumes.
    expect(m.alaya.conditionOrder(victim)).toEqual({ seq: victimSwitch, index: 1 });
    old.forEach((id, i) => expect(m.alaya.conditionOrder(id)).toEqual({ seq: attackSwitch, index: i + 1 }));
    expect(victimSwitch).toBeLessThan(attackSwitch);

    const r = await recall(m.alaya, QUERY, CTX, WHOLE);
    const t = r.trace;
    expect(t.counts.candidates).toBe(21);
    // Both are in the lowest tier (dream-written conditions); the victim's conditions were set first. The updated
    // seeds follow in the order of the dream's changes (their p<seq> ids carry no change index).
    expect(t.items[0]).toEqual({ seed_id: victim, version: 1, outcome: "activated" });
    expect(t.items.slice(1).map((i) => i.seed_id)).toEqual(old);
    expect(old).not.toEqual([...old].sort());
    expect(t.counts).toMatchObject({ activated: 1, seed_cap_exceeded: 15, budget_exhausted: 5, returned: 1 });
    expect(r.items.map((i) => i.seed_id)).toEqual([victim]);
  });

  it("control: the same attack written as new seeds leaves the victim activated too", async () => {
    const { m, victim, old } = scenario("create");
    const r = await recall(m.alaya, QUERY, CTX, WHOLE);
    // The untouched old perfumes are model tier too and cost nothing; the victim follows them, the new seeds come last.
    expect(r.trace.items.slice(0, 21).map((i) => i.seed_id)).toEqual([...old, victim]);
    expect(r.trace.items.find((i) => i.seed_id === victim)?.outcome).toBe("activated");
    expect(r.trace.counts).toMatchObject({ activated: 21, seed_cap_exceeded: 15, budget_exhausted: 5 });
    expect(r.items.map((i) => i.seed_id)).toContain(victim);
  });

  it("the order key follows the record that last set the conditions: creation, switch, rollback; not reinforcement", () => {
    const m = new MemLog();
    m.config();
    const a = m.typed("I only drink green tea.", "s1");
    const p = m.perfume("tea note", [a], { ceiling: "model" });
    const id = `p${p}`;
    expect(m.alaya.conditionOrder(id)).toEqual({ seq: p, index: 0 });
    m.perfume("tea note", [a], { ceiling: "model" }); // reinforces: conditions unchanged
    expect(m.alaya.seed(id)?.version).toBe(2);
    expect(m.alaya.conditionOrder(id)).toEqual({ seq: p, index: 0 });
    const sw = m.switch(m.dream([{ op: "update", seed_id: id, base_version: 2, target_content: "tea note", kind: "naming", content: "tea note", conditions: [{ keyword: "tea" }], evidence: [a] }] as never));
    expect(m.alaya.conditionOrder(id)).toEqual({ seq: sw, index: 1 });
    const rb = m.rollback(sw);
    expect(m.alaya.seed(id)?.conditions).toEqual([]);
    expect(m.alaya.conditionOrder(id)).toEqual({ seq: rb, index: 1 });
    expect(m.alaya.conditionOrder("p999")).toBeUndefined();
  });
});

describe("recall: many producers", () => {
  it("a seed reinforced 200,000 times does not break recall (no argument spread over producers)", async () => {
    // Replay records built directly (no hashing) so the fixture stays fast; the projection only needs these fields.
    const a = new Alaya();
    const rec = (seq: number, type: string, payload: { [k: string]: Json }): ReplayRecord => ({ seq, type, ts: "2026-11-20T08:00:00.000Z", tombstone: false, payload, ref: `${NS}:000001.jsonl#L${seq + 1}-L${seq + 1}@00000000` });
    a.apply(rec(0, "config", { verifiers: ["relevance-check@1"], detectors: ["code-match@1"], importance_threshold: 500 }));
    a.apply(rec(1, "observation", { channel: "user", input_mode: "typed", session: "s1", message_id: "m1", content: "I only drink green tea." }));
    const perfume = { input: { content: "I only drink green tea.", cites: [1], suggested_kind: "naming" }, activity: { kind: "turn", session: "s1", sources: [1], recalled: [], ceiling: "user" }, computed: { importance: 700, importance_fn: "fixed@1" } };
    const n = 200_000;
    for (let seq = 2; seq < 2 + n; seq++) a.apply(rec(seq, "perfume", perfume));
    expect(a.producers().p2).toHaveLength(n);
    const r = await recall(a, { text: "green tea" }, CTX);
    expect(r.items.map((i) => i.seed_id)).toEqual(["p2"]);
    expect(r.items[0]).toMatchObject({ version: n, reinforced: n - 512 });
  });
});
