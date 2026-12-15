import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ConditionError,
  evaluate,
  evaluateConditions,
  MAX_QUERY_CODE_POINTS,
  parseCondition,
  parseConditions,
  type PreparedContext,
  prepareContext,
  type RecallContext,
} from "../src/conditions/index.js";
import { parseStrict } from "../src/strict-json.js";

type Expect = Record<string, boolean>;
interface Cases {
  contexts: Record<string, RecallContext>;
  valid: { name: string; condition: unknown; expect: Expect }[];
  lists: { name: string; conditions: unknown; expect: Expect }[];
}
const cases = parseStrict(readFileSync(new URL("fixtures/conditions/cases.json", import.meta.url), "utf8")) as unknown as Cases;
const contextNames = Object.keys(cases.contexts).sort();

const T = { session_tag: "t" };
const F = { session_tag: "f" };
const ctxTF: RecallContext = { session_tags: ["t"] };
const ev = (c: unknown, ctx: PreparedContext | RecallContext = ctxTF) => evaluate(parseCondition(c), ctx);

function contextRejection(value: unknown): { code: string; path: string } {
  try {
    prepareContext(value);
  } catch (e) {
    if (e instanceof ConditionError) return { code: e.code, path: e.path };
    throw e;
  }
  throw new Error("expected a ConditionError");
}

describe("conditions: evaluate fixtures", () => {
  it.each(cases.valid)("$name", (c) => {
    expect(Object.keys(c.expect).sort()).toEqual(contextNames);
    const parsed = parseCondition(c.condition);
    for (const name of contextNames) {
      const raw = cases.contexts[name] as RecallContext;
      expect([name, evaluate(parsed, raw)]).toEqual([name, c.expect[name]]);
      expect([name, evaluate(parsed, prepareContext(raw))]).toEqual([name, c.expect[name]]);
    }
  });

  it.each(cases.lists)("list: $name", (l) => {
    expect(Object.keys(l.expect).sort()).toEqual(contextNames);
    const parsed = parseConditions(l.conditions);
    for (const name of contextNames) {
      expect([name, evaluateConditions(parsed, cases.contexts[name] as RecallContext)]).toEqual([name, l.expect[name]]);
    }
  });
});

describe("conditions: truth tables", () => {
  it("atoms used as true / false", () => {
    expect(ev(T)).toBe(true);
    expect(ev(F)).toBe(false);
  });

  it("NOT", () => {
    expect(ev({ not: T })).toBe(false);
    expect(ev({ not: F })).toBe(true);
  });

  it("AND and OR over every pair and triple", () => {
    const atoms = [F, T];
    for (const a of [0, 1])
      for (const b of [0, 1]) {
        const x = atoms[a] as object;
        const y = atoms[b] as object;
        expect(ev({ all: [x, y] })).toBe(a === 1 && b === 1);
        expect(ev({ any: [x, y] })).toBe(a === 1 || b === 1);
        for (const c of [0, 1]) {
          const z = atoms[c] as object;
          expect(ev({ all: [x, y, z] })).toBe(a + b + c === 3);
          expect(ev({ any: [x, y, z] })).toBe(a + b + c > 0);
          // De Morgan
          expect(ev({ not: { all: [x, y, z] } })).toBe(ev({ any: [{ not: x }, { not: y }, { not: z }] }));
        }
      }
  });

  it("single-child all / any are the child", () => {
    expect(ev({ all: [T] })).toBe(true);
    expect(ev({ all: [F] })).toBe(false);
    expect(ev({ any: [T] })).toBe(true);
    expect(ev({ any: [F] })).toBe(false);
  });

  it("a missing context value makes the atom false, and not negates it (two-valued)", () => {
    for (const atom of [
      { ns: "demo" },
      { session_tag: "t" },
      { task_type: "x" },
      { time: { from: "2026-01-01T00:00:00.000Z" } },
      { keyword: "x" },
      { keyword: "茶" },
      { entity: "e" },
    ]) {
      expect(ev(atom, {})).toBe(false);
      expect(ev({ not: atom }, {})).toBe(true);
    }
  });
});

describe("conditions: keyword matching", () => {
  const kw = (k: string, q: string) => ev({ keyword: k }, { query: q });

  it("whole words for ASCII alphanumeric keywords, judged on the matching form", () => {
    expect(kw("tea", "green tea, please")).toBe(true);
    expect(kw("tea", "teapot")).toBe(false);
    expect(kw("tea", "steam")).toBe(false);
    expect(kw("tea", "tea")).toBe(true);
    expect(kw("tea", "tea_time")).toBe(true); // "_" is not ASCII alphanumeric
    expect(kw("tea", "tea2")).toBe(false);
    expect(kw("tea", "ｔｅａ２")).toBe(false); // fullwidth digit folds to "2"
    expect(kw("tea", "teaé")).toBe(true); // é is not ASCII alphanumeric
    expect(kw("ﬁle", "open file now")).toBe(true); // ligature keyword folds to "file"
    expect(kw("K", "K")).toBe(true); // Kelvin sign folds to "k"
    expect(kw("x", "a x a x")).toBe(true);
  });

  it("substrings for any other keyword", () => {
    expect(kw("茶", "绿茶")).toBe(true);
    expect(kw("绿茶", "红茶")).toBe(false);
    expect(kw("tea-pot", "a tea-potty")).toBe(true);
    expect(kw("\u00df", "stra\u00dfe")).toBe(false); // the keyword folds to ASCII "ss": a whole word (see below)
    expect(kw("\u{20000}", "x\u{20000}y")).toBe(true);
    expect(kw("한", "한")).toBe(true); // conjoining jamo compose under NFKC
  });

  it("uses locale-independent full case folding", () => {
    expect(kw("İstanbul", "i̇stanbul")).toBe(true);
    expect(kw("ISTANBUL", "istanbul")).toBe(true);
    expect(kw("istanbul", "ISTANBUL")).toBe(true);
  });

  // Vectors for spec/README.md section 3 (matching form). Special characters are written as escapes.
  it("Greek sigma: capital, medial and final forms are one letter", () => {
    const odos = "\u039f\u0394\u039f\u03a3"; // capital OMICRON DELTA OMICRON SIGMA
    expect(kw("\u03a3", odos)).toBe(true); // capital sigma
    expect(kw("\u03c2", odos)).toBe(true); // final sigma
    expect(kw("\u03c3", odos)).toBe(true); // medial sigma
    expect(kw("\u03bf\u03b4\u03bf\u03c2", odos)).toBe(true); // lowercase word with final sigma
    expect(kw("\u03c3", "\u03bf\u03b4\u03bf\u03c2")).toBe(true);
  });

  it("sharp s: U+00DF, capital U+1E9E and ss are one form", () => {
    expect(kw("stra\u00dfe", "STRASSE")).toBe(true);
    expect(kw("strasse", "stra\u00dfe")).toBe(true);
    expect(kw("STRA\u1e9eE", "strasse")).toBe(true);
    // A lone sharp s folds to "ss", which is ASCII, so it is a whole-word keyword.
    expect(kw("\u00df", "SS")).toBe(true);
    expect(kw("\u1e9e", "ss")).toBe(true);
    expect(kw("ss", "\u00df")).toBe(true);
    expect(kw("\u00df", "STRASSE")).toBe(false);
    // Decided consequence (spec section 3): a keyword whose matching form is ASCII
    // matches whole words only, so "stra\u00dfe" ("strasse") misses a compound,
    // and `not keyword` is then true.
    expect(kw("stra\u00dfe", "Stra\u00dfenbahn")).toBe(false);
    expect(ev({ not: { keyword: "stra\u00dfe" } }, { query: "Stra\u00dfenbahn" })).toBe(true);
    expect(kw("stra\u00dfe", "die Stra\u00dfe")).toBe(true);
  });

  it("dotted and dotless i follow Unicode folding, without Turkic rules", () => {
    // U+0130 folds to "i" + U+0307; U+0131 does not fold to "i".
    expect(kw("\u0130", "i\u0307")).toBe(true);
    expect(kw("\u0131", "I")).toBe(false);
    expect(kw("\u0131", "\u0131")).toBe(true);
    expect(kw("I", "\u0131")).toBe(false);
    expect(kw("istanbul", "\u0130stanbul")).toBe(false); // the combining dot splits the ASCII run
  });

  it("fullwidth and compatibility forms fold to their plain letters", () => {
    expect(kw("tea", "\uff34\uff25\uff21")).toBe(true);
    expect(kw("\uff34\uff25\uff21", "TEA")).toBe(true);
    expect(kw("file", "\ufb01le")).toBe(true);
    expect(kw("k", "\u212a")).toBe(true);
  });

  it("NFD and NFC spellings match each other", () => {
    expect(kw("caf\u00e9", "Cafe\u0301 au lait")).toBe(true);
    expect(kw("cafe\u0301", "CAF\u00c9")).toBe(true);
    expect(kw("\u1100\u1161\u11a8", "\uac01")).toBe(true); // conjoining jamo vs precomposed syllable
  });

  it("default-ignorable code points are removed", () => {
    expect(kw("bomb", "bo\u00admb")).toBe(true); // soft hyphen
    expect(kw("\u7eff\u8336", "\u7eff\u200b\u8336")).toBe(true); // zero-width space
    expect(kw("\u2764", "\u2764\ufe0f")).toBe(true); // variation selector
  });

  it("under not, a differently spelled mention no longer activates the seed", () => {
    // Each pair used to be a miss, so `not keyword` was true: a false activation.
    const pairs: [string, string][] = [
      ["\u03a3", "\u039f\u0394\u039f\u03a3"],
      ["stra\u00dfe", "STRASSE"],
      ["tea", "\uff34\uff25\uff21"],
      ["caf\u00e9", "Cafe\u0301"],
      ["bomb", "bo\u00admb"],
    ];
    for (const [k, q] of pairs) expect([k, ev({ not: { keyword: k } }, { query: q })]).toEqual([k, false]);
    expect(ev({ not: { entity: "Caf\u00e9" } }, { entities: ["cafe\u0301"] })).toBe(false);
    expect(ev({ not: { session_tag: "WORK" } }, { session_tags: ["work"] })).toBe(false);
    expect(ev({ not: { task_type: "\uff32eview" } }, { task_type: "review" })).toBe(false);
  });

  it("ignores query text beyond 8192 code points", () => {
    const pad = "茶".repeat(MAX_QUERY_CODE_POINTS - 4); // pad + " nee" is exactly 8192 code points
    expect(kw("needle", `${pad} needle`)).toBe(false);
    expect(kw("nee", `${pad} needle`)).toBe(true);
    const astralPad = "\u{20000}".repeat(MAX_QUERY_CODE_POINTS - 1); // counted in code points, not UTF-16 units
    expect(kw("x", `${astralPad} x`)).toBe(false);
    expect(kw("\u{20000}", `${astralPad}`)).toBe(true);
    expect(kw("q", `${"\u{20000}".repeat(MAX_QUERY_CODE_POINTS - 2)} q`)).toBe(true);
  });
});

describe("conditions: context", () => {
  it("rejects unknown fields and wrong types (fail closed)", () => {
    expect(contextRejection({ wall_clock: true })).toEqual({ code: "unknown_field", path: "/wall_clock" });
    expect(contextRejection(null)).toEqual({ code: "not_object", path: "" });
    expect(contextRejection([])).toEqual({ code: "not_object", path: "" });
    expect(contextRejection({ ns: "Demo" })).toEqual({ code: "ns", path: "/ns" });
    expect(contextRejection({ now: "2026-01-01" })).toEqual({ code: "ts", path: "/now" });
    expect(contextRejection({ now: "2026-02-30T00:00:00.000Z" })).toEqual({ code: "ts", path: "/now" });
    expect(contextRejection({ now: 0 })).toEqual({ code: "not_string", path: "/now" });
    expect(contextRejection({ task_type: null })).toEqual({ code: "not_string", path: "/task_type" });
    expect(contextRejection({ session_tags: "work" })).toEqual({ code: "not_array", path: "/session_tags" });
    expect(contextRejection({ entities: ["a", 1] })).toEqual({ code: "not_string", path: "/entities/1" });
    expect(contextRejection({ query: 1 })).toEqual({ code: "not_string", path: "/query" });
    expect(contextRejection({ entities: ["\uD800"] })).toEqual({ code: "invalid_unicode", path: "/entities/0" });
    expect(contextRejection({ task_type: "\uDC00" })).toEqual({ code: "invalid_unicode", path: "/task_type" });
    expect(contextRejection({ [Symbol("x")]: 1 })).toEqual({ code: "unknown_field", path: "" });
    expect(() => evaluate(parseCondition({ ns: "demo" }), { clock: 1 } as never)).toThrow(ConditionError);
  });

  it("compares session tags, task type and entities by matching form, ns by exact code points", () => {
    expect(ev({ entity: "caf\u00e9" }, { entities: ["cafe\u0301"] })).toBe(true);
    expect(ev({ task_type: "Review" }, { task_type: "review" })).toBe(true);
    expect(ev({ session_tag: "work" }, { session_tags: ["work "] })).toBe(false); // spaces are not ignorable
    expect(ev({ entity: "user:demo" }, { entities: ["user:\u200bdemo"] })).toBe(true);
    expect(ev({ ns: "demo" }, { ns: "demo" })).toBe(true);
  });

  it("replaces lone surrogates in the query with U+FFFD instead of rejecting it", () => {
    for (const q of ["tea \uD800", "\uDC00tea", "a\uD83D tea \uDE00b"]) {
      const ctx = prepareContext({ query: q });
      expect(ev({ keyword: "tea" }, ctx)).toBe(true);
      expect(ev({ keyword: "\ufffd" }, ctx)).toBe(true);
    }
    // A well-formed pair stays one code point.
    expect(ev({ keyword: "\ufffd" }, { query: "\u{1f600}" })).toBe(false);
    // Past the 8192-code-point cut, a lone surrogate changes nothing and fails nothing.
    expect(ev({ keyword: "tea" }, { query: `tea ${"x".repeat(MAX_QUERY_CODE_POINTS)}\uD800` })).toBe(true);
    // Conditions are still rejected.
    expect(() => parseCondition({ keyword: "tea\uD800" })).toThrow(ConditionError);
  });

  it("reads `now` only from the context", () => {
    const c = parseCondition({ time: { from: "2000-01-01T00:00:00.000Z", to: "2000-01-02T00:00:00.000Z" } });
    expect(evaluate(c, { now: "2000-01-01T12:00:00.000Z" })).toBe(true);
    expect(evaluate(c, { now: "2026-11-20T00:00:00.000Z" })).toBe(false);
    expect(evaluate(c, {})).toBe(false);
  });
});
