// Evaluator for activation conditions (spec/README.md section 3). Pure and
// deterministic: the result depends only on the parsed condition and the
// prepared context (and, for evaluateSeed, the budget already spent). No
// regular expressions built from input, no code execution, no model calls, no
// clock, network or file access.
import { isPreparedContext, prepareContext, type PreparedContext, type RecallContext } from "./context.js";
import { isParsedCondition, isParsedConditions, type Condition } from "./parse.js";
import { containsKmp, type Meter, WorkLimit } from "./text.js";

export type { Meter } from "./text.js";

/**
 * Most work units one recall may spend on condition evaluation (spec section 3).
 * A unit is one node visit or one substring-search step (Meter.nodes + Meter.steps).
 * Hosts may set a lower limit, never a higher one.
 */
export const MAX_RECALL_BUDGET = 20_000_000;

/**
 * Per-seed work cap (spec section 3): one seed may spend at most
 * max(floor(limit / SEED_CAP_DIVISOR), MIN_SEED_CAP) units of its recall's
 * budget, and never more than what is left. With the default limit that is
 * 1,250,000 units, so even when every candidate is adversarial a recall
 * spends work on 16 seeds (15 stopped at the cap, the 16th at the end of the
 * budget, since once no more than one cap is left the budget binds first). The floor keeps a low host limit from capping
 * ordinary seeds: 65,536 units cover four failing substring keywords against a
 * full 8192-code-point query (2 x 8192 steps each).
 */
export const SEED_CAP_DIVISOR = 16;
export const MIN_SEED_CAP = 65_536;

function ctxOf(ctx: PreparedContext | RecallContext): PreparedContext {
  return isPreparedContext(ctx) ? ctx : prepareContext(ctx);
}

function evalNode(c: Condition, ctx: PreparedContext, meter: Meter | undefined, limit: number): boolean {
  if (meter && ++meter.nodes + meter.steps > limit) throw new WorkLimit();
  switch (c.kind) {
    case "all":
      for (const child of c.children) if (!evalNode(child, ctx, meter, limit)) return false;
      return true;
    case "any":
      for (const child of c.children) if (evalNode(child, ctx, meter, limit)) return true;
      return false;
    case "not":
      return !evalNode(c.child, ctx, meter, limit);
    case "ns":
      return ctx.ns !== undefined && ctx.ns === c.value;
    case "session_tag":
      return ctx.sessionTags !== undefined && ctx.sessionTags.has(c.norm);
    case "task_type":
      return ctx.taskType !== undefined && ctx.taskType === c.norm;
    case "entity":
      return ctx.entities !== undefined && ctx.entities.has(c.norm);
    case "time":
      // Half-open [from, to). Fixed-width UTC timestamps compare as strings.
      if (ctx.now === undefined) return false;
      if (c.from !== undefined && ctx.now < c.from) return false;
      if (c.to !== undefined && !(ctx.now < c.to)) return false;
      return true;
    case "keyword":
      if (ctx.query === undefined || ctx.queryWords === undefined) return false;
      if (c.wholeWord) {
        if (meter && meter.nodes + ++meter.steps > limit) throw new WorkLimit();
        return ctx.queryWords.has(c.norm);
      }
      return containsKmp(ctx.query, c.norm, c.table, meter, limit);
  }
}

/**
 * Evaluate one parsed condition. `ctx` may be a PreparedContext (prepare once,
 * evaluate many seeds) or a raw RecallContext, which is validated first.
 * Throws if `condition` did not come from parseCondition / parseConditions or
 * the context is invalid; otherwise returns only true or false.
 */
export function evaluate(condition: Condition, ctx: PreparedContext | RecallContext, meter?: Meter): boolean {
  if (!isParsedCondition(condition)) throw new TypeError("condition must come from parseCondition");
  return evalNode(condition, ctxOf(ctx), meter, Infinity);
}

/** Evaluate a seed's parsed `conditions` list: AND over the entries; an empty list is true. */
export function evaluateConditions(
  conditions: readonly Condition[],
  ctx: PreparedContext | RecallContext,
  meter?: Meter,
): boolean {
  if (!isParsedConditions(conditions)) throw new TypeError("conditions must come from parseConditions");
  const p = ctxOf(ctx);
  for (const c of conditions) if (!evalNode(c, p, meter, Infinity)) return false;
  return true;
}

const FACTORY = Symbol("createRecallBudget");

/** Charge `units` of work, or exhaust the budget when `units` is null. */
let chargeBudget: (b: RecallBudget, units: number | null) => void;
/** True only for objects made by createRecallBudget (private-field brand check). */
let isBudget: (x: unknown) => x is RecallBudget;
/** The budget's private state; evaluateSeed reads only this, never the public getters. */
let readBudget: (b: RecallBudget) => { limit: number; seedCap: number; spent: number; exhausted: boolean };

/**
 * Work budget shared by every seed one recall evaluates. Only createRecallBudget
 * makes one; evaluateSeed accepts nothing else (checked through the private
 * field), and the limit cannot be changed after creation.
 */
export class RecallBudget {
  readonly #limit: number;
  readonly #seedCap: number;
  #spent = 0;
  #exhausted = false;

  constructor(token: symbol, limit: number) {
    if (token !== FACTORY) throw new TypeError("use createRecallBudget");
    this.#limit = limit;
    this.#seedCap = Math.max(Math.floor(limit / SEED_CAP_DIVISOR), MIN_SEED_CAP);
    // Own properties cannot be added or redefined; the private fields stay writable.
    Object.freeze(this);
  }

  get limit(): number {
    return this.#limit;
  }

  /** Most units one seed may spend; derived from the limit at creation, never settable. */
  get seedCap(): number {
    return this.#seedCap;
  }

  /** Units spent so far; equals `limit` once exhausted. */
  get spent(): number {
    return this.#spent;
  }

  get exhausted(): boolean {
    return this.#exhausted;
  }

  static {
    // Module-private: only evaluateSeed can charge a budget.
    chargeBudget = (b, units) => {
      if (units === null) {
        b.#spent = b.#limit;
        b.#exhausted = true;
      } else {
        b.#spent += units;
      }
    };
    isBudget = (x): x is RecallBudget => typeof x === "object" && x !== null && #limit in x;
    readBudget = (b) => ({ limit: b.#limit, seedCap: b.#seedCap, spent: b.#spent, exhausted: b.#exhausted });
  }
}

/** A fresh budget for one recall. `limit` is an integer in 1..MAX_RECALL_BUDGET. */
export function createRecallBudget(limit: number = MAX_RECALL_BUDGET): RecallBudget {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RECALL_BUDGET) {
    throw new RangeError(`recall budget must be an integer in 1..${MAX_RECALL_BUDGET}`);
  }
  return new RecallBudget(FACTORY, limit);
}

/**
 * `active` / `inactive`: the conditions were evaluated within the budget.
 * `budget_exhausted`: the budget ran out during or before this seed; the seed
 * is treated as "conditions false" (not activated) and the trace records it.
 * `seed_cap_exceeded`: this seed alone would spend more than the per-seed cap
 * (`budget.seedCap`) while the recall budget still has more than the cap left;
 * the seed is not activated, exactly the cap is charged, and later seeds are
 * evaluated as usual.
 */
export type SeedOutcome = "active" | "inactive" | "budget_exhausted" | "seed_cap_exceeded";

/**
 * Evaluate one seed's conditions against a recall budget. Seeds must be
 * evaluated in a fixed order chosen by the host (spec section 3), so the
 * outcome of every seed is deterministic. A seed is stopped at the per-seed
 * cap or at what is left of the budget, whichever is smaller: at the cap it gets
 * `seed_cap_exceeded` and the cap is charged; at the end of the budget it and
 * every later seed of the same recall get `budget_exhausted` without any
 * further work.
 */
export function evaluateSeed(conditions: readonly Condition[], ctx: PreparedContext, budget: RecallBudget): SeedOutcome {
  if (!isParsedConditions(conditions)) throw new TypeError("conditions must come from parseConditions");
  if (!isPreparedContext(ctx)) throw new TypeError("ctx must come from prepareContext");
  if (!isBudget(budget)) throw new TypeError("budget must come from createRecallBudget");
  // Read the private fields: getters, own properties or a swapped prototype cannot change the effective budget.
  const state = readBudget(budget);
  if (state.exhausted) return "budget_exhausted";
  const meter: Meter = { nodes: 0, steps: 0 };
  const left = state.limit - state.spent;
  const capped = state.seedCap < left;
  const bound = capped ? state.seedCap : left;
  try {
    let ok = true;
    for (const c of conditions) {
      if (!evalNode(c, ctx, meter, bound)) {
        ok = false;
        break;
      }
    }
    chargeBudget(budget, meter.nodes + meter.steps);
    return ok ? "active" : "inactive";
  } catch (e) {
    if (!(e instanceof WorkLimit)) throw e;
    if (capped) {
      chargeBudget(budget, state.seedCap);
      return "seed_cap_exceeded";
    }
    chargeBudget(budget, null);
    return "budget_exhausted";
  }
}
