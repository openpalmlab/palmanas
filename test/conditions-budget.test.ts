// Per-recall evaluation budget (spec/README.md section 3): once the work units
// spent on one recall's conditions pass the limit, the seed being evaluated and
// every later seed are treated as "conditions false" and reported as
// budget_exhausted. Small limits keep these tests fast; one test runs the
// default limit against adversarial seeds.
import { describe, expect, it } from "vitest";
import {
  createRecallBudget,
  evaluateConditions,
  evaluateSeed,
  MAX_QUERY_CODE_POINTS,
  MAX_RECALL_BUDGET,
  MIN_SEED_CAP,
  SEED_CAP_DIVISOR,
  type Meter,
  parseConditions,
  prepareContext,
  type RecallBudget,
  type SeedOutcome,
} from "../src/conditions/index.js";

const ctx = prepareContext({ ns: "demo", session_tags: ["work"], query: "green tea and \u7eff\u8336 please" });
const yes = parseConditions([{ keyword: "tea" }]);
const no = parseConditions([{ keyword: "coffee" }]);
const empty = parseConditions([]);

const state = (b: RecallBudget) => ({ limit: b.limit, spent: b.spent, exhausted: b.exhausted });

/** Exact work units of one seed, measured without a budget. */
function units(conds: ReturnType<typeof parseConditions>, c = ctx): number {
  const meter: Meter = { nodes: 0, steps: 0 };
  evaluateConditions(conds, c, meter);
  return meter.nodes + meter.steps;
}

describe("conditions: recall budget", () => {
  it("gives the unbudgeted result while the budget lasts, and charges exact work", () => {
    const b = createRecallBudget(1000);
    expect(evaluateSeed(yes, ctx, b)).toBe("active");
    expect(evaluateSeed(no, ctx, b)).toBe("inactive");
    expect(evaluateSeed(empty, ctx, b)).toBe("active");
    expect(b.spent).toBe(units(yes) + units(no) + units(empty));
    expect(b.exhausted).toBe(false);
  });

  it("a seed that fits exactly is evaluated; one more unit is not", () => {
    const sub = parseConditions([{ keyword: "\u8336\u8336" }]); // substring search: many steps, no match
    const cost = units(sub);
    expect(cost).toBeGreaterThan(10);

    const exact = createRecallBudget(cost);
    expect(evaluateSeed(sub, ctx, exact)).toBe("inactive");
    expect(state(exact)).toEqual({ limit: cost, spent: cost, exhausted: false });

    const short = createRecallBudget(cost - 1);
    expect(evaluateSeed(sub, ctx, short)).toBe("budget_exhausted");
    expect(state(short)).toEqual({ limit: cost - 1, spent: cost - 1, exhausted: true });
  });

  it("after exhaustion every later seed is budget_exhausted, even a cheap or empty one", () => {
    const b = createRecallBudget(units(yes) + 1);
    expect(evaluateSeed(yes, ctx, b)).toBe("active");
    expect(evaluateSeed(yes, ctx, b)).toBe("budget_exhausted");
    expect(evaluateSeed(empty, ctx, b)).toBe("budget_exhausted");
    expect(evaluateSeed(no, ctx, b)).toBe("budget_exhausted");
  });

  it("budget_exhausted is never an activation, also under not", () => {
    // `not keyword coffee` is true without a budget; when the budget runs out it is not activated.
    const negated = parseConditions([{ not: { keyword: "coffee" } }]);
    expect(evaluateConditions(negated, ctx)).toBe(true);
    const b = createRecallBudget(units(negated) - 1);
    expect(evaluateSeed(negated, ctx, b)).toBe("budget_exhausted");
  });

  it("is deterministic: the same seeds in the same order give the same outcomes", () => {
    const seeds = [yes, no, parseConditions([{ keyword: "\u8336" }, { session_tag: "work" }]), empty, no, yes];
    const run = (limit: number): SeedOutcome[] => {
      const b = createRecallBudget(limit);
      return seeds.map((s) => evaluateSeed(s, ctx, b));
    };
    for (const limit of [1, 5, 20, 40, 60, 100, 1000]) expect(run(limit)).toEqual(run(limit));
    const full = run(1000);
    expect(full).toEqual(seeds.map((s) => (evaluateConditions(s, ctx) ? "active" : "inactive")));
  });

  it("accepts only integer limits in 1..MAX_RECALL_BUDGET", () => {
    for (const bad of [0, -1, 1.5, MAX_RECALL_BUDGET + 1, Number.NaN, Infinity]) expect(() => createRecallBudget(bad)).toThrow(RangeError);
    expect(state(createRecallBudget())).toEqual({ limit: MAX_RECALL_BUDGET, spent: 0, exhausted: false });
  });

  it("rejects input that did not come from the parser or prepareContext", () => {
    const b = createRecallBudget(100);
    expect(() => evaluateSeed([{ kind: "ns", value: "demo" }] as never, ctx, b)).toThrow(TypeError);
    expect(() => evaluateSeed(yes, { query: "tea" } as never, b)).toThrow(TypeError);
  });

  it("budgets cannot be forged or raised", () => {
    // A look-alike object, an object with the class prototype, or a direct constructor call is refused.
    const forged = { limit: 1e15, spent: 0, exhausted: false };
    expect(() => evaluateSeed(yes, ctx, forged as never)).toThrow(TypeError);
    expect(() => evaluateSeed(yes, ctx, Object.create(Object.getPrototypeOf(createRecallBudget(1)) as object) as never)).toThrow(TypeError);
    const Ctor = createRecallBudget(1).constructor as new (token: symbol, limit: number) => unknown;
    expect(() => new Ctor(Symbol("createRecallBudget"), 1e15)).toThrow(TypeError);
    // The limit and the spent counter are read-only from outside.
    const b = createRecallBudget(10);
    expect(() => {
      (b as unknown as { limit: number }).limit = 1e15;
    }).toThrow(TypeError);
    expect(() => {
      (b as unknown as { spent: number }).spent = 0;
    }).toThrow(TypeError);
    expect(state(b)).toEqual({ limit: 10, spent: 0, exhausted: false });

    // Redefining the getters on the instance is refused (the instance is frozen), and even a swapped
    // prototype whose getters report a huge, fresh budget does not change what evaluateSeed uses.
    const cost = units(yes);
    const small = createRecallBudget(cost + 1);
    expect(evaluateSeed(yes, ctx, small)).toBe("active");
    for (const key of ["limit", "spent", "exhausted"]) {
      expect(() => Object.defineProperty(small, key, { get: () => (key === "limit" ? 1e15 : key === "spent" ? 0 : false) })).toThrow(TypeError);
    }
    expect(() => Object.setPrototypeOf(small, { limit: 1e15, spent: 0, exhausted: false })).toThrow(TypeError);
    expect(evaluateSeed(yes, ctx, small)).toBe("budget_exhausted");
    expect(state(small)).toEqual({ limit: cost + 1, spent: cost + 1, exhausted: true });

    // The class prototype is shared and not frozen: lying getters installed there change what the
    // public getters report, but evaluateSeed reads the private fields, so the budget stays exhausted.
    const spent = createRecallBudget(1);
    expect(evaluateSeed(yes, ctx, spent)).toBe("budget_exhausted");
    const proto = Object.getPrototypeOf(spent) as object;
    const saved = ["limit", "spent", "exhausted"].map((k) => [k, Object.getOwnPropertyDescriptor(proto, k)] as const);
    try {
      Object.defineProperty(proto, "limit", { get: () => 1e15, configurable: true });
      Object.defineProperty(proto, "spent", { get: () => 0, configurable: true });
      Object.defineProperty(proto, "exhausted", { get: () => false, configurable: true });
      expect(state(spent)).toEqual({ limit: 1e15, spent: 0, exhausted: false });
      expect(evaluateSeed(yes, ctx, spent)).toBe("budget_exhausted");
      const fresh = createRecallBudget(cost + 1);
      expect(evaluateSeed(yes, ctx, fresh)).toBe("active");
      expect(evaluateSeed(yes, ctx, fresh)).toBe("budget_exhausted");
    } finally {
      for (const [k, d] of saved) if (d) Object.defineProperty(proto, k, d);
    }
    // A look-alike whose prototype has lying getters is rejected outright.
    const liar = { get limit() { return 1e15; }, get spent() { return 0; }, get exhausted() { return false; } };
    expect(() => evaluateSeed(yes, ctx, Object.create(liar) as never)).toThrow(TypeError);
    expect(Reflect.setPrototypeOf(spent, liar)).toBe(false);
    expect(evaluateSeed(yes, ctx, spent)).toBe("budget_exhausted");
  });

  it("caps an adversarial recall at the default limit", () => {
    // Every seed: 16 conditions, each not(any(4 x any(...))) over 58 failing substring keywords (64 nodes), against a maximal CJK query.
    const keyword = (i: number) => ({ keyword: `\u4e01\u4e01${String.fromCodePoint(0x4e10 + i)}` }); // never the query character U+4E01
    const leaves = Array.from({ length: 58 }, (_, i) => keyword(i));
    const cond = { any: [leaves.slice(0, 16), leaves.slice(16, 32), leaves.slice(32, 48), leaves.slice(48)].map((l) => ({ any: l })) };
    const seed = parseConditions(Array.from({ length: 16 }, () => ({ not: cond })));
    const big = prepareContext({ query: "\u4e01".repeat(MAX_QUERY_CODE_POINTS) });
    const b = createRecallBudget();
    const outcomes: SeedOutcome[] = [];
    const started = performance.now();
    for (let i = 0; i < 1000; i++) outcomes.push(evaluateSeed(seed, big, b));
    const ms = performance.now() - started;
    const done = outcomes.filter((o) => o !== "budget_exhausted").length;
    expect(b.exhausted).toBe(true);
    expect(b.spent).toBe(MAX_RECALL_BUDGET);
    expect(done).toBeLessThan(100);
    expect(outcomes.slice(done).every((o) => o === "budget_exhausted")).toBe(true);
    console.info(`[conditions] default budget: ${done} adversarial seeds evaluated before exhaustion, ${ms.toFixed(0)} ms`);
  });

  describe("per-seed cap", () => {
    // 16 conditions of not(any(...)) over 58 failing substring keywords: far more work than any cap below.
    const keyword = (i: number) => ({ keyword: `丁丁${String.fromCodePoint(0x4e10 + i)}` });
    const leaves = Array.from({ length: 58 }, (_, i) => keyword(i));
    const heavy = parseConditions(Array.from({ length: 16 }, () => ({ not: { any: [leaves.slice(0, 16), leaves.slice(16, 32), leaves.slice(32, 48), leaves.slice(48)].map((l) => ({ any: l })) } })));
    const big = prepareContext({ query: "丁".repeat(MAX_QUERY_CODE_POINTS) });

    it("is max(floor(limit / 16), 65536)", () => {
      expect([SEED_CAP_DIVISOR, MIN_SEED_CAP]).toEqual([16, 65_536]);
      expect(createRecallBudget().seedCap).toBe(1_250_000);
      expect(createRecallBudget(2_000_000).seedCap).toBe(125_000);
      expect(createRecallBudget(1000).seedCap).toBe(65_536);
    });

    it("a seed over its cap is not activated, charges exactly the cap, and later seeds still run", () => {
      const b = createRecallBudget(2_000_000);
      expect(evaluateSeed(heavy, big, b)).toBe("seed_cap_exceeded");
      expect(state(b)).toEqual({ limit: 2_000_000, spent: 125_000, exhausted: false });
      expect(evaluateSeed(yes, ctx, b)).toBe("active");
      expect(b.spent).toBe(125_000 + units(yes));
      // Without a budget the same seed is active (`not` of failing keywords): the cap never activates anything.
      expect(evaluateConditions(heavy, big)).toBe(true);
    });

    it("fifteen capped seeds, then the sixteenth runs into the end of the default budget; the rest are budget_exhausted", () => {
      // After 15 caps exactly one cap is left: the cap no longer binds, so the 16th seed exhausts the budget.
      const b = createRecallBudget();
      const out = Array.from({ length: 20 }, () => evaluateSeed(heavy, big, b));
      expect(out.slice(0, 15).every((o) => o === "seed_cap_exceeded")).toBe(true);
      expect(out.slice(15).every((o) => o === "budget_exhausted")).toBe(true);
      expect(state(b)).toEqual({ limit: MAX_RECALL_BUDGET, spent: MAX_RECALL_BUDGET, exhausted: true });
    });

    it("when less than the cap is left, crossing it is budget_exhausted, as before", () => {
      const b = createRecallBudget(2_000_000);
      for (let i = 0; i < 15; i++) expect(evaluateSeed(heavy, big, b)).toBe("seed_cap_exceeded");
      expect(b.spent).toBe(1_875_000);
      expect(evaluateSeed(heavy, big, b)).toBe("budget_exhausted");
      expect(state(b)).toEqual({ limit: 2_000_000, spent: 2_000_000, exhausted: true });
    });

    it("is deterministic", () => {
      const run = () => {
        const b = createRecallBudget(2_000_000);
        return [heavy, yes, heavy, no, empty].map((c) => evaluateSeed(c, c === heavy ? big : ctx, b));
      };
      expect(run()).toEqual(run());
    });

    it("cannot be raised", () => {
      const b = createRecallBudget(2_000_000);
      expect(() => Object.defineProperty(b, "seedCap", { get: () => 1e15 })).toThrow(TypeError);
      expect(() => {
        (b as unknown as { seedCap: number }).seedCap = 1e15;
      }).toThrow(TypeError);
      expect(() => Object.setPrototypeOf(b, { seedCap: 1e15 })).toThrow(TypeError);
      const proto = Object.getPrototypeOf(b) as object;
      const saved = Object.getOwnPropertyDescriptor(proto, "seedCap");
      try {
        // A lying getter on the shared prototype changes what the getter reports, not what evaluateSeed enforces.
        Object.defineProperty(proto, "seedCap", { get: () => 1e15, configurable: true });
        expect(b.seedCap).toBe(1e15);
        expect(evaluateSeed(heavy, big, b)).toBe("seed_cap_exceeded");
        expect(b.spent).toBe(125_000);
      } finally {
        if (saved) Object.defineProperty(proto, "seedCap", saved);
      }
      // There is no parameter to set it: createRecallBudget takes only the limit, and the cap follows it down.
      expect(createRecallBudget.length).toBe(0);
    });
  });
});
