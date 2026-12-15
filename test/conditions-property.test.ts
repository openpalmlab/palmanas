// Property tests: random condition trees (seeded, reproducible) checked against
// the JSON Schema and an independent reference evaluator written straight from
// the spec text, plus determinism. Work-bound measurements live in
// test/conditions-bounds.test.ts, so this file has no CPU-heavy test competing
// with these loops.
//
// Speed (the 3000 x 4 loop once took 5.3 s on a loaded Windows runner, over the
// default 5 s timeout): each case does only the work its checks need. The
// reference evaluator normalizes the query once per context and memoizes token
// forms; per-case checks are plain comparisons that throw a descriptive Error
// instead of expect() calls; copies are JSON round trips, not structuredClone.
// The 3000 trees run as six independently seeded chunks of 500, so no single
// test holds a second of CPU while other test files compete for the runner.
// Every check is still made for every case.
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import {
  evaluate,
  evaluateConditions,
  MAX_DEPTH,
  MAX_NODES,
  MAX_QUERY_CODE_POINTS,
  type Meter,
  parseCondition,
  parseConditions,
  prepareContext,
  type RecallContext,
  toJson,
} from "../src/conditions/index.js";

const schema = JSON.parse(readFileSync(new URL("../spec/condition.schema.json", import.meta.url), "utf8")) as object;
const schemaAccepts = new Ajv2020({ strict: true }).compile(schema);

// mulberry32: small seeded PRNG so every run sees the same cases.
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)] as T;
  return { next, int, pick };
}
type Rng = ReturnType<typeof rng>;

// Spellings that differ before the matching form and agree after it (case, width,
// ligatures, NFC / NFD, sigma forms, sharp s, dotted I, default ignorables).
const WORDS = [
  "tea", "Tea", "\uff34\uff25\uff21", "teapot", "v2", "2", "\u8336", "\u7eff\u8336", "caf\u00e9", "cafe\u0301", "for tea",
  "\u00df", "SS", "\u1e9e", "\u0130", "i", "\u0131", "tea-pot", "\u{20000}", "\ufb01le", "file", "\u212a", "K", "x", "\u00e9",
  "\u03a3", "\u03c3", "\u03c2", "\u039f\u0394\u039f\u03a3", "t\u00adea", "\u7eff\u200b\u8336",
];
const NS = ["demo", "other", "a-1"];
const TAGS = ["work", "late", "Work", "t", "W\u00adORK", "\uff37ork"];
const TASKS = ["code-review", "chat", "Chat", "\uff23hat"];
const ENTS = ["repo:example", "user:demo", "Repo:Example", "caf\u00e9", "CAFE\u0301"];
const TIMES = ["2025-12-31T23:59:59.999Z", "2026-01-01T00:00:00.000Z", "2026-03-15T12:00:00.000Z", "2026-03-15T12:00:00.001Z", "2027-06-30T08:30:00.000Z"];
const SEPS = [" ", "", "-", "a", "é", "Ａ", "_", "1", "。"];

type J = Record<string, unknown>;

function atom(r: Rng): J {
  switch (r.int(6)) {
    case 0:
      return { ns: r.pick(NS) };
    case 1:
      return { session_tag: r.pick(TAGS) };
    case 2:
      return { task_type: r.pick(TASKS) };
    case 3: {
      const t: J = {};
      const k = r.int(3);
      if (k !== 1) t.from = r.pick(TIMES);
      if (k !== 0) t.to = r.pick(TIMES);
      return { time: t };
    }
    case 4:
      return { keyword: r.pick(WORDS) };
    default:
      return { entity: r.pick(ENTS) };
  }
}

/** Random tree; `maxDepth` / `budget` may exceed the spec limits to produce over-limit input. */
function tree(r: Rng, depth: number, maxDepth: number, budget: { left: number }): J {
  budget.left--;
  const roll = r.next();
  if (depth >= maxDepth || budget.left <= 0 || roll < 0.35) return atom(r);
  if (roll < 0.5) return { not: tree(r, depth + 1, maxDepth, budget) };
  const n = 1 + r.int(Math.min(6, Math.max(1, budget.left)));
  const kids: J[] = [];
  for (let i = 0; i < n && budget.left > 0; i++) kids.push(tree(r, depth + 1, maxDepth, budget));
  if (kids.length === 0) kids.push(atom(r));
  return { [r.next() < 0.5 ? "all" : "any"]: kids };
}

function context(r: Rng): RecallContext {
  const c: RecallContext = {};
  if (r.next() < 0.8) c.ns = r.pick(NS);
  if (r.next() < 0.8) c.session_tags = TAGS.filter(() => r.next() < 0.4);
  if (r.next() < 0.7) c.task_type = r.pick(TASKS);
  if (r.next() < 0.8) c.now = r.pick(TIMES);
  if (r.next() < 0.9) {
    const parts: string[] = [];
    for (let i = r.int(8); i > 0; i--) parts.push(r.pick(WORDS), r.pick(SEPS));
    c.query = parts.join("");
  }
  if (r.next() < 0.8) c.entities = ENTS.filter(() => r.next() < 0.4);
  return c;
}

// ---- reference evaluator, written independently from the spec text ----
// Matching form per spec section 3: toNFKC_Casefold (Unicode 15.0), i.e. map
// each code point of NFD(s) through the generated NFKC_CF table (default
// ignorables to nothing), then NFC. Fixed vectors written from the standard
// are in test/conditions-fold.test.ts.
const foldDoc = JSON.parse(readFileSync(new URL("../src/conditions/fold-15.0.json", import.meta.url), "utf8")) as {
  map: [number, number[]][];
  ignorable: [number, number][];
};
const refFold = new Map(foldDoc.map.map(([cp, to]) => [cp, String.fromCodePoint(...to)]));
const refIgnorable = new Set<number>();
for (const [lo, hi] of foldDoc.ignorable) for (let cp = lo; cp <= hi; cp++) refIgnorable.add(cp);
const refFoldString = (s: string) =>
  Array.from(s, (ch) => {
    const cp = ch.codePointAt(0) as number;
    return refIgnorable.has(cp) ? "" : (refFold.get(cp) ?? ch);
  }).join("");
// Memoized: the generators draw tokens from small vocabularies, so most calls repeat.
const refFormCache = new Map<string, string>();
const refForm = (s: string): string => {
  let f = refFormCache.get(s);
  if (f === undefined) {
    f = refFoldString(s.normalize("NFD")).normalize("NFC");
    refFormCache.set(s, f);
  }
  return f;
};

interface RefCtx {
  raw: RecallContext;
  /** Matching form of the first 8192 code points of the query. */
  q: string | undefined;
  tags: string[];
  task: string | undefined;
  ents: string[];
}

function refContext(ctx: RecallContext): RefCtx {
  return {
    raw: ctx,
    q: ctx.query === undefined ? undefined : refForm(Array.from(ctx.query).slice(0, MAX_QUERY_CODE_POINTS).join("")),
    tags: (ctx.session_tags ?? []).map(refForm),
    task: ctx.task_type === undefined ? undefined : refForm(ctx.task_type),
    ents: (ctx.entities ?? []).map(refForm),
  };
}

const ASCII_WORD = /^[A-Za-z0-9]+$/;
const ASCII_ALNUM = /[A-Za-z0-9]/;

function refKeyword(k: string, q: string): boolean {
  const kk = refForm(k);
  if (!ASCII_WORD.test(kk)) return q.includes(kk);
  for (let at = q.indexOf(kk); at >= 0; at = q.indexOf(kk, at + 1)) {
    const before = q.charAt(at - 1);
    const after = q.charAt(at + kk.length);
    if (!ASCII_ALNUM.test(before) && !ASCII_ALNUM.test(after)) return true;
  }
  return false;
}

function ref(c: J, ctx: RefCtx): boolean {
  const [key, v] = Object.entries(c)[0] as [string, unknown];
  switch (key) {
    case "all":
      return (v as J[]).map((x) => ref(x, ctx)).every(Boolean);
    case "any":
      return (v as J[]).map((x) => ref(x, ctx)).some(Boolean);
    case "not":
      return !ref(v as J, ctx);
    case "ns":
      return ctx.raw.ns === v;
    case "session_tag":
      return ctx.raw.session_tags !== undefined && ctx.tags.includes(refForm(v as string));
    case "task_type":
      return ctx.task !== undefined && ctx.task === refForm(v as string);
    case "entity":
      return ctx.raw.entities !== undefined && ctx.ents.includes(refForm(v as string));
    case "time": {
      if (ctx.raw.now === undefined) return false;
      const now = Date.parse(ctx.raw.now);
      const t = v as { from?: string; to?: string };
      return (t.from === undefined || Date.parse(t.from) <= now) && (t.to === undefined || now < Date.parse(t.to));
    }
    case "keyword":
      return ctx.q !== undefined && refKeyword(v as string, ctx.q);
  }
  throw new Error(`unknown ${key}`);
}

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

function sameInstant(s: string): boolean {
  const d = new Date(s);
  return !Number.isNaN(d.getTime()) && d.toISOString() === s;
}

function realDates(c: unknown): boolean {
  if (typeof c !== "object" || c === null) return true;
  if (Array.isArray(c)) return c.every(realDates);
  return Object.entries(c).every(([k, v]) =>
    (k === "from" || k === "to") && typeof v === "string" ? sameInstant(v) : realDates(v),
  );
}

/** Upper bound on meter.steps for one condition: 1 per whole-word keyword, 2 x |matching form of the query| per substring keyword. */
function stepBound(c: J, ctx: RefCtx): number {
  const q = ctx.q?.length ?? 0;
  let total = 0;
  const walk = (x: J): void => {
    const [key, v] = Object.entries(x)[0] as [string, unknown];
    if (key === "all" || key === "any") (v as J[]).forEach(walk);
    else if (key === "not") walk(v as J);
    else if (key === "keyword") total += /^[a-z0-9]+$/.test(refForm(v as string)) ? 1 : 2 * q;
  };
  walk(c);
  return total;
}

function check(ok: boolean, what: string, t: unknown, ctx?: RecallContext): void {
  if (!ok) throw new Error(`${what} on ${JSON.stringify(t)}${ctx ? ` with ${JSON.stringify(ctx)}` : ""}`);
}

const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const CHUNKS = 6;
const TREES_PER_CHUNK = 500; // 6 x 500 = 3000 trees, each against 4 contexts

describe("conditions: random trees within the limits", () => {
  it.each(Array.from({ length: CHUNKS }, (_, k) => k))("parse, schema, reference evaluator, determinism and work bound agree (chunk %i of 3000 trees x 4 contexts)", (chunk) => {
    const r = rng(20261120 + chunk);
    let trues = 0;
    let falses = 0;
    for (let i = 0; i < TREES_PER_CHUNK; i++) {
      const t = tree(r, 1, MAX_DEPTH, { left: MAX_NODES });
      const s = shape(t);
      check(s.depth <= MAX_DEPTH && s.nodes <= MAX_NODES, "generator exceeded the limits", t);
      check(schemaAccepts(t), "schema rejects", t);
      const parsed = parseCondition(t);
      check(JSON.stringify(toJson(parsed)) === JSON.stringify(t), "toJson does not round-trip", t);
      const again = parseCondition(copy(t));
      for (let j = 0; j < 4; j++) {
        const ctx = context(r);
        const rc = refContext(ctx);
        const meter: Meter = { nodes: 0, steps: 0 };
        const got = evaluate(parsed, ctx, meter);
        check(typeof got === "boolean", "non-boolean result", t, ctx);
        check(got === ref(t, rc), "mismatch with the reference evaluator", t, ctx);
        // Same inputs, same answer: fresh parse, prepared context, repeated call.
        const prepared = prepareContext(copy(ctx));
        check(evaluate(again, prepared) === got, "fresh parse differs", t, ctx);
        check(evaluate(parsed, prepared) === got, "prepared context differs", t, ctx);
        check(evaluate(parsed, ctx) === got, "repeated call differs", t, ctx);
        check(meter.nodes <= s.nodes, "more node visits than nodes", t, ctx);
        check(meter.steps <= stepBound(t, rc), "more search steps than the bound", t, ctx);
        if (got) trues++;
        else falses++;
      }
    }
    // Both outcomes are well represented, so the agreement is not vacuous: at
    // least 334 of each per chunk of 2000 cases, the same 1/6 share as the
    // original "more than 2000 of 12000" (6 x 334 = 2004).
    expect(Math.min(trues, falses)).toBeGreaterThanOrEqual(334);
  });

  it("conditions lists: AND of entries, empty list true", () => {
    const r = rng(7);
    for (let i = 0; i < 500; i++) {
      const list = Array.from({ length: r.int(17) }, () => tree(r, 1, MAX_DEPTH, { left: MAX_NODES }));
      const parsed = parseConditions(list);
      const ctx = context(r);
      const rc = refContext(ctx);
      check(evaluateConditions(parsed, ctx) === list.every((c) => ref(c, rc)), "list mismatch", list, ctx);
    }
  });
});

describe("conditions: random input beyond the limits", () => {
  const mutations: ((r: Rng, t: J) => unknown)[] = [
    (_r, t) => ({ ...t, extra: 1 }),
    (r, t) => ({ [r.pick(["code", "regex", "llm", "eval", "All", "keywords", "__proto__"])]: Object.values(t)[0] }),
    (_r, t) => ({ all: Array.from({ length: 17 }, () => t) }),
    () => ({ any: [] }),
    (r) => ({ keyword: "k".repeat(129 + r.int(3)) }),
    (r) => ({ [r.pick(["keyword", "entity", "session_tag", "task_type"])]: "" }),
    (r) => ({ time: { from: r.pick(["2026-02-29T00:00:00.000Z", "2026-13-01T00:00:00.000Z", "2026-01-01T24:00:00.000Z", "2026-01-01 00:00:00.000Z"]) } }),
    (r) => ({ time: r.pick([{}, { at: "2026-01-01T00:00:00.000Z" }, "2026-01-01T00:00:00.000Z"]) }),
    (r) => ({ ns: r.pick(["Demo", "-x", "", "a".repeat(64), "a b"]) }),
    (r) => ({ keyword: r.pick([1, null, true, ["x"], { x: 1 }]) }),
    (_r, t) => [t],
    (_r, t) => ({ not: { not: { not: { not: { not: { not: { not: { not: t } } } } } } } }),
  ];

  it("the parser accepts exactly: schema-valid, depth <= 8, nodes <= 64, real calendar dates", () => {
    const r = rng(99);
    let accepted = 0;
    let rejected = 0;
    for (let i = 0; i < 4000; i++) {
      // Trees up to depth 12 and 100 nodes, then sometimes one mutation somewhere inside.
      let t: unknown = tree(r, 1, 6 + r.int(7), { left: 20 + r.int(81) });
      if (r.next() < 0.5) {
        const m = r.pick(mutations);
        const inject = (x: unknown, d: number): unknown => {
          if (typeof x !== "object" || x === null || Array.isArray(x)) return x;
          const [k, v] = Object.entries(x)[0] as [string, unknown];
          if (d === 0 || !(k === "all" || k === "any" || k === "not")) return m(r, x as J);
          if (k === "not") return { not: inject(v, d - 1) };
          const kids = [...(v as unknown[])];
          const at = r.int(kids.length);
          kids[at] = inject(kids[at], d - 1);
          return { [k]: kids };
        };
        t = inject(t, r.int(4));
      }
      const s = shape(t);
      // No generated token is made only of default-ignorable code points, so the
      // empty-matching-form rule never applies here (it has its own fixtures).
      const expected = schemaAccepts(t) && s.depth <= MAX_DEPTH && s.nodes <= MAX_NODES && realDates(t);
      let ok = true;
      try {
        parseCondition(t);
      } catch {
        ok = false;
      }
      if (ok !== expected) throw new Error(`parser ${ok} vs expected ${expected}: ${JSON.stringify(t)}`);
      if (ok) accepted++;
      else rejected++;
    }
    expect(Math.min(accepted, rejected)).toBeGreaterThan(1000);
  });
});
