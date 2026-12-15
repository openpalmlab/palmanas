// Work bounds of condition evaluation (src/conditions/README.md "Cost bound"):
// the per-code-point expansion of the matching form, measured over all of
// Unicode, and the worst-case seed. Kept apart from the property tests so the
// CPU-heavy worst case never shares a file (and its timeout) with them.
import { describe, expect, it } from "vitest";
import {
  evaluate,
  MAX_EXPANSION,
  MAX_QUERY_CODE_POINTS,
  matchForm,
  type Meter,
  parseConditions,
  prepareContext,
} from "../src/conditions/index.js";
import { isDefaultIgnorable, mapNfkcCasefold } from "../src/conditions/text.js";

function shape(c: unknown, depth = 1): { depth: number; nodes: number } {
  if (typeof c !== "object" || c === null) return { depth, nodes: 1 };
  const [key, v] = Object.entries(c)[0] ?? ["", undefined];
  const kids = key === "all" || key === "any" ? (v as unknown[]) : key === "not" ? [v] : [];
  let d = depth;
  let n = 1;
  for (const k of kids) {
    const s = shape(k, depth + 1);
    d = Math.max(d, s.depth);
    n += s.nodes;
  }
  return { depth: d, nodes: n };
}

describe("conditions: matching form over all of Unicode", () => {
  it("expands one code point to at most MAX_EXPANSION UTF-16 units and is idempotent", () => {
    // A code point with no canonical decomposition whose NFKC_CF mapping is
    // itself is its own matching form, so only the others need the full
    // computation; every code point is still classified. The bound is on
    // NFKC_CF(NFD(c)): lengths add up over a string and NFC never lengthens.
    let mapped = 0;
    let special = 0;
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const s = String.fromCodePoint(cp);
      const d = s.normalize("NFD");
      const m = mapNfkcCasefold(d);
      if (d === s && m === s && !isDefaultIgnorable(cp)) continue;
      special++;
      mapped = Math.max(mapped, m.length);
      const f = matchForm(s);
      if (f.length > m.length) throw new Error(`NFC lengthened U+${cp.toString(16)}`);
      if (matchForm(f) !== f) throw new Error(`matching form of U+${cp.toString(16)} is not stable`);
    }
    expect(special).toBeGreaterThan(5000);
    expect(mapped).toBeLessThanOrEqual(18);
    expect(mapped).toBeLessThanOrEqual(MAX_EXPANSION);
  });
});

describe("conditions: worst-case seed", () => {
  it("an adversarial seed (16 conditions x 64 nodes, failing substring keywords) stays within the stated bound", () => {
    // any(4 x any(...)) with 59 keyword leaves: 1 + 4 + 59 = 64 nodes; every leaf is false, so nothing short-circuits.
    const big = "\ufdfa"; // 18 units under the matching form: the largest expansion
    const expanded = matchForm(big);
    const keyword = (i: number) => ({ keyword: `${big.repeat(6)}${String.fromCodePoint(0x4e00 + i)}` });
    const leaves = Array.from({ length: 59 }, (_, i) => keyword(i));
    const cond = { any: [leaves.slice(0, 16), leaves.slice(16, 32), leaves.slice(32, 48), leaves.slice(48)].map((l) => ({ any: l })) };
    expect(shape(cond)).toEqual({ depth: 3, nodes: 64 });
    const list = parseConditions(Array.from({ length: 16 }, () => cond));
    const query = big.repeat(MAX_QUERY_CODE_POINTS) + "tail";
    const ctx = prepareContext({ query });
    expect(ctx.query?.length).toBe(expanded.length * MAX_QUERY_CODE_POINTS);

    const meter: Meter = { nodes: 0, steps: 0 };
    const started = performance.now();
    // AND over the list stops at the first false condition; evaluate each one to measure the full cost.
    for (const c of list) expect(evaluate(c, ctx, meter)).toBe(false);
    const ms = performance.now() - started;

    const perAtom = 2 * MAX_EXPANSION * MAX_QUERY_CODE_POINTS;
    expect(meter.nodes).toBe(16 * 64);
    expect(meter.steps).toBeLessThanOrEqual(16 * 59 * 2 * (ctx.query?.length ?? 0));
    expect(meter.steps).toBeLessThanOrEqual(16 * 64 * perAtom);
    console.info(`[conditions] worst-case seed: ${meter.nodes} nodes, ${meter.steps} search steps, ${ms.toFixed(0)} ms`);
  });
});
