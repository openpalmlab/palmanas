// Ids and keys taken from the log are looked up in tables of own entries only. A recalled seed id, a change's
// seed_id or kind, or a condition key that happens to name a member of Object.prototype ("constructor",
// "toString", ...) is no seed, kind or condition: it must read as unknown, exactly like any other unknown id,
// instead of resolving to the inherited member. "constructor" and the like match the log schema's id pattern,
// so a log can carry them. All data is synthetic.
import { describe, expect, it } from "vitest";
import { replayLog } from "../src/alaya/index.js";
import { renderCondition } from "../src/habit/index.js";
import { evaluateChange, perfumeCeiling, renderConfirmText } from "../src/rules.js";
import type { Change, ObsSet, PromotionContext, SeedState, Trust } from "../src/rules.js";
import { MemLog } from "./fixtures/alaya/memlog.js";

const INHERITED = ["constructor", "toString", "valueOf", "hasOwnProperty", "isPrototypeOf", "__proto__"];
/** The ones the log schema's id pattern admits (it rejects a leading underscore). */
const SCHEMA_IDS = INHERITED.filter((id) => !id.startsWith("_"));

const set: ObsSet = {
  observations: { "1": { channel: "user", input_mode: "typed", session: "s1", message_id: "m1", content: "我喜欢喝茶。" } },
  retracted: [],
  purged: [],
};

describe("perfumeCeiling: a recalled id that names an inherited member is no seed", () => {
  it.each(INHERITED)("recalled %s counts as model, like any unknown seed", (id) => {
    expect(perfumeCeiling(set, 2, { session: "s1", sources: [1], recalled: [id] }, {})).toBe("model");
    expect(perfumeCeiling(set, 2, { session: "s1", sources: [1], recalled: [id] }, { w1: "web" })).toBe("model");
  });

  it("a real seed of that trust still counts as its trust", () => {
    expect(perfumeCeiling(set, 2, { session: "s1", sources: [1], recalled: ["w1"] }, { w1: "web" })).toBe("web");
    expect(perfumeCeiling(set, 2, { session: "s1", sources: [1], recalled: [] }, {})).toBe("user");
  });
});

describe("projection: recalled ids that name inherited members", () => {
  function log(): MemLog {
    const m = new MemLog(7);
    m.config(500, []);
    const o = m.typed("我喜欢喝茶。");
    m.perfume("我喜欢喝茶。", [o]);
    return m;
  }

  it.each(SCHEMA_IDS)("the host's perfume ceiling with recalled %s is model", (id) => {
    const m = log();
    expect(m.alaya.perfumeCeiling({ session: "s1", sources: [1], recalled: [id] })).toBe("model");
    expect(m.alaya.perfumeCeiling({ session: "s1", sources: [1], recalled: [] })).toBe("user");
  });

  it.each(SCHEMA_IDS)("the ceiling audit finds a user ceiling logged over recalled %s", (id) => {
    const m = log();
    const seq = m.append("perfume", {
      input: { content: "我喜欢喝茶。", cites: [1], suggested_kind: "naming" },
      activity: { kind: "turn", session: "s1", sources: [1], recalled: [id], ceiling: "user" },
      computed: { importance: 700, importance_fn: "fixed@1" },
    }).seq;
    expect(replayLog(m.entries, { audit: true }).ceilingExcess).toEqual([{ seq, logged: "user", bound: "model" }]);
  });
});

describe("evaluateChange: a target id that names an inherited member is missing", () => {
  const seed: SeedState = { kind: "naming", trust: "user", realm: "observed", content: "我喜欢喝茶。", sources: [1], state: "active", version: 1 };
  const ctx: PromotionContext = { ...set, seeds: { p2: seed }, checks: {}, configs: [{ seq: 0, payload: { verifiers: [], detectors: [], importance_threshold: 500 } }] };
  const batch = { batch_id: "b1", model: "fake-model@1", ceiling: "user" as Trust, seq: 3 };

  it.each(INHERITED)("an update of %s is rejected as target.missing", (id) => {
    const c: Change = { change_id: "c1", op: "update", seed_id: id, base_version: 1, target_content: "我喜欢喝茶。", kind: "naming", content: "我喜欢喝绿茶。", evidence: [1] };
    expect(evaluateChange(ctx, batch, c)).toEqual({ verdict: "rejected", rule: "target.missing" });
  });

  it.each(INHERITED)("an invalidate of %s is rejected as target.missing", (id) => {
    const c: Change = { change_id: "c1", op: "invalidate", seed_id: id, base_version: 1, target_content: "我喜欢喝茶。", evidence: [1] };
    expect(evaluateChange(ctx, batch, c)).toEqual({ verdict: "rejected", rule: "target.missing" });
  });
});

describe("rendered names: an unknown key is shown escaped, never as an inherited member", () => {
  it.each(SCHEMA_IDS)("a confirmation request for kind %s shows the kind itself", (kind) => {
    const c = { change_id: "c1", op: "create", seed_id: "b1.c1", base_version: null, kind, content: "x", conditions: [], evidence: [1] } as unknown as Change;
    const text = renderConfirmText("b1", c, "0".repeat(64), []);
    expect(text.split("\n")[1]).toBe(`种类：${kind}`);
  });

  it.each(INHERITED)("a condition keyed %s renders as an unknown condition", (key) => {
    const node = JSON.parse(`{${JSON.stringify(key)}:["x"]}`) as unknown;
    expect(renderCondition(node)).toBe(`其他「${key}」`);
  });
});
