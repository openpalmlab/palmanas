import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import {
  ConditionError,
  evaluate,
  evaluateConditions,
  isParsedCondition,
  MAX_CHILDREN,
  MAX_CONDITIONS,
  MAX_DEPTH,
  MAX_NODES,
  MAX_TOKEN_CODE_POINTS,
  parseCondition,
  parseConditions,
  toJson,
} from "../src/conditions/index.js";
import { parseStrict } from "../src/strict-json.js";

interface Cases {
  valid: { name: string; condition: unknown }[];
  lists: { name: string; conditions: unknown }[];
  invalid: { name: string; condition: unknown; code: string; path: string; schema_valid?: boolean }[];
}
const cases = parseStrict(readFileSync(new URL("fixtures/conditions/cases.json", import.meta.url), "utf8")) as unknown as Cases;
const schema = JSON.parse(readFileSync(new URL("../spec/condition.schema.json", import.meta.url), "utf8")) as {
  examples: unknown[];
};
const ajv = new Ajv2020({ strict: true, allErrors: true });
const schemaAccepts = ajv.compile(schema);

function rejection(value: unknown, parse: (v: unknown) => unknown = parseCondition): { code: string; path: string } {
  try {
    parse(value);
  } catch (e) {
    if (e instanceof ConditionError) return { code: e.code, path: e.path };
    throw e;
  }
  throw new Error("expected a ConditionError");
}

const nestNot = (levels: number): unknown => {
  let c: unknown = { keyword: "x" };
  for (let i = 1; i < levels; i++) c = { not: c };
  return c;
};

describe("conditions: parse", () => {
  it("accepts the condition.schema.json examples", () => {
    expect(schema.examples.length).toBeGreaterThan(0);
    for (const e of schema.examples) expect(toJson(parseCondition(e))).toEqual(e);
  });

  it("accepts every condition in the spec vectors and the seed schema example", () => {
    const found: unknown[] = [];
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (typeof v === "object" && v !== null)
        for (const [k, x] of Object.entries(v)) {
          if (k === "conditions") found.push(x);
          walk(x);
        }
    };
    for (const f of ["vectors/records.json", "vectors/rules.json", "seed.schema.json", "log-record.schema.json"]) {
      walk(JSON.parse(readFileSync(new URL(`../spec/${f}`, import.meta.url), "utf8")));
    }
    const lists = found.filter((x) => Array.isArray(x));
    expect(lists.some((l) => (l as unknown[]).length > 0)).toBe(true);
    for (const l of lists) expect(parseConditions(l).map(toJson)).toEqual(l);
  });

  it.each(cases.valid)("valid: $name", (c) => {
    const parsed = parseCondition(c.condition);
    expect(isParsedCondition(parsed)).toBe(true);
    expect(toJson(parsed)).toEqual(c.condition);
    expect(schemaAccepts(c.condition)).toBe(true);
  });

  it.each(cases.invalid)("invalid: $name", (c) => {
    expect(rejection(c.condition)).toEqual({ code: c.code, path: c.path });
  });

  it("schema also rejects every invalid fixture, except impossible calendar dates and empty matching forms (stricter than the schema)", () => {
    for (const c of cases.invalid) expect([c.name, schemaAccepts(c.condition)]).toEqual([c.name, c.schema_valid === true]);
  });

  it("enforces depth <= 8 with the root at depth 1", () => {
    expect(() => parseCondition(nestNot(MAX_DEPTH))).not.toThrow();
    expect(rejection(nestNot(MAX_DEPTH + 1))).toEqual({ code: "too_deep", path: "/not".repeat(MAX_DEPTH) });
    // Far deeper input is rejected at the limit, without walking the rest.
    expect(rejection(nestNot(10_000)).code).toBe("too_deep");
  });

  it("enforces at most 64 nodes per condition", () => {
    // all (1) + 3 x all (3) + 3 x 16 leaves (48) + all (1) + 11 leaves = 64
    const leaves = (n: number) => Array.from({ length: n }, (_, i) => ({ entity: `e${i}` }));
    const at64 = { all: [...[0, 1, 2].map(() => ({ all: leaves(16) })), { all: leaves(11) }] };
    const at65 = { all: [...[0, 1, 2].map(() => ({ all: leaves(16) })), { all: leaves(12) }] };
    expect(() => parseCondition(at64)).not.toThrow();
    expect(rejection(at65)).toEqual({ code: "too_many_nodes", path: "/all/3/all/11" });
    expect(MAX_NODES).toBe(64);
  });

  it("enforces 1-16 children for all / any", () => {
    const kids = (n: number) => Array.from({ length: n }, () => ({ keyword: "x" }));
    expect(() => parseCondition({ any: kids(MAX_CHILDREN) })).not.toThrow();
    expect(rejection({ any: kids(MAX_CHILDREN + 1) })).toEqual({ code: "children", path: "/any" });
    expect(rejection({ all: kids(MAX_CHILDREN + 1) })).toEqual({ code: "children", path: "/all" });
    // Sparse arrays are not JSON.
    expect(rejection({ all: [{ keyword: "x" }, , { keyword: "y" }] })).toEqual({ code: "not_object", path: "/all/1" });
  });

  it("counts token length in code points (1-128)", () => {
    const astral = "\u{20000}"; // one code point, two UTF-16 units
    for (const atom of ["keyword", "entity", "session_tag", "task_type"]) {
      expect(() => parseCondition({ [atom]: "a".repeat(MAX_TOKEN_CODE_POINTS) })).not.toThrow();
      expect(() => parseCondition({ [atom]: astral.repeat(MAX_TOKEN_CODE_POINTS) })).not.toThrow();
      expect(rejection({ [atom]: "a".repeat(MAX_TOKEN_CODE_POINTS + 1) })).toEqual({ code: "token", path: `/${atom}` });
      expect(rejection({ [atom]: astral.repeat(MAX_TOKEN_CODE_POINTS + 1) })).toEqual({ code: "token", path: `/${atom}` });
      expect(schemaAccepts({ [atom]: astral.repeat(MAX_TOKEN_CODE_POINTS) })).toBe(true);
      expect(schemaAccepts({ [atom]: astral.repeat(MAX_TOKEN_CODE_POINTS + 1) })).toBe(false);
    }
  });

  it("rejects lone surrogates in every string", () => {
    for (const bad of ["\uD800", "a\uDC00", "\uDBFFx"]) {
      for (const atom of ["keyword", "entity", "session_tag", "task_type", "ns"]) {
        expect(rejection({ [atom]: bad })).toEqual({ code: "invalid_unicode", path: `/${atom}` });
      }
      expect(rejection({ time: { from: bad } }).code).toBe("invalid_unicode");
    }
  });

  it("rejects values that are not plain JSON objects", () => {
    class Node {
      keyword = "x";
    }
    expect(rejection(new Node()).code).toBe("not_object");
    expect(rejection(new Map([["keyword", "x"]])).code).toBe("not_object");
    expect(rejection({ [Symbol("k")]: 1, keyword: "x" }).code).toBe("arity");
    const hidden = { keyword: "x" };
    Object.defineProperty(hidden, "entity", { value: "y", enumerable: false });
    expect(rejection(hidden).code).toBe("arity");
    expect(rejection(JSON.parse('{"__proto__": {"keyword": "x"}}')).code).toBe("unknown_field");
    expect(() => parseCondition(Object.assign(Object.create(null) as object, { keyword: "x" }))).not.toThrow();
  });

  it.each(cases.lists)("list: $name", (l) => {
    expect(parseConditions(l.conditions).map(toJson)).toEqual(l.conditions);
  });

  it("enforces at most 16 conditions per seed, each with its own limits", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ entity: `e${i}` }));
    expect(parseConditions(many(MAX_CONDITIONS))).toHaveLength(MAX_CONDITIONS);
    expect(rejection(many(MAX_CONDITIONS + 1), parseConditions)).toEqual({ code: "too_many_conditions", path: "" });
    expect(rejection({ keyword: "x" }, parseConditions)).toEqual({ code: "not_array", path: "" });
    expect(rejection([{ keyword: "x" }, { what: 1 }], parseConditions)).toEqual({ code: "unknown_field", path: "/1/what" });
    expect(rejection([nestNot(MAX_DEPTH + 1)], parseConditions).code).toBe("too_deep");
  });

  it("returns deeply frozen trees, and evaluate refuses anything not from the parser", () => {
    const c = parseCondition({ all: [{ keyword: "x" }, { not: { ns: "demo" } }] });
    expect(Object.isFrozen(c)).toBe(true);
    if (c.kind !== "all") throw new Error("kind");
    expect(Object.isFrozen(c.children)).toBe(true);
    expect(() => evaluate({ kind: "ns", value: "demo" }, { ns: "demo" })).toThrow(TypeError);
    expect(() => evaluate({ ns: "demo" } as never, { ns: "demo" })).toThrow(TypeError);
    expect(() => evaluateConditions([c], {})).toThrow(TypeError);
    expect(() => evaluateConditions([] as never, {})).toThrow(TypeError);
  });
});
