// Parser and validator for activation conditions (spec/condition.schema.json,
// spec/README.md section 3). One recursive pass that checks depth and node count
// before descending, so over-limit input is rejected without walking it. Every
// value that is not exactly the v0 grammar is rejected (fail closed).
import { codePointLength, failureTable, hasLoneSurrogate, isAsciiAlnum, matchForm } from "./text.js";

export const MAX_DEPTH = 8;
export const MAX_NODES = 64;
export const MAX_CHILDREN = 16;
export const MAX_CONDITIONS = 16;
export const MAX_TOKEN_CODE_POINTS = 128;

/** Every ConditionError code: a closed list, so a code can be reported where no input text may go. */
export const CONDITION_ERROR_CODES = [
  "not_object", // a node, or the `time` value, is not a plain JSON object
  "not_array", // `all` / `any` value, or the conditions list, is not an array
  "not_string", // an atom value or time bound is not a string
  "arity", // a node has zero or more than one key
  "unknown_field", // a key outside the v0 grammar
  "children", // `all` / `any` with 0 or more than 16 children
  "too_deep", // depth > 8 (the root node is depth 1)
  "too_many_nodes", // more than 64 nodes in one condition
  "too_many_conditions", // a conditions list with more than 16 entries
  "token", // token length outside 1-128 code points, or empty matching form
  "invalid_unicode", // lone surrogate in a string
  "ns", // namespace not a lowercase slug
  "ts", // timestamp not fixed-width UTC milliseconds, or not a real calendar date
  "time_empty", // `time` with neither bound
] as const;
export type ConditionErrorCode = (typeof CONDITION_ERROR_CODES)[number];

export class ConditionError extends Error {
  constructor(
    readonly code: ConditionErrorCode,
    /** JSON Pointer to the offending value. */
    readonly path: string,
  ) {
    super(`${code} at ${path === "" ? "/" : path}`);
  }
}

export type TokenAtomKind = "session_tag" | "task_type" | "entity";

export type Condition =
  | { readonly kind: "all" | "any"; readonly children: readonly Condition[] }
  | { readonly kind: "not"; readonly child: Condition }
  | { readonly kind: "ns"; readonly value: string }
  | {
      readonly kind: TokenAtomKind;
      readonly value: string;
      /** Matching form of `value` (text.ts matchForm); compared with the context's matching forms. */
      readonly norm: string;
    }
  | { readonly kind: "time"; readonly from?: string; readonly to?: string }
  | {
      readonly kind: "keyword";
      readonly value: string;
      /** Matching form of `value` (text.ts matchForm). */
      readonly norm: string;
      /** `norm` is all ASCII letters/digits: match as a whole word, else as a substring. */
      readonly wholeWord: boolean;
      /** KMP failure table of `norm` (empty when `wholeWord`). */
      readonly table: readonly number[];
    };

const parsed = new WeakSet<object>();

/** True if `c` was returned by parseCondition / parseConditions (and so is valid). */
export function isParsedCondition(c: unknown): c is Condition {
  return typeof c === "object" && c !== null && parsed.has(c);
}

/** The keys of the v0 grammar (each node has exactly one): combinators, and atoms. Exported for descriptions of the grammar. */
export const CONDITION_COMBINATORS = ["all", "any", "not"] as const;
export const CONDITION_ATOMS = ["keyword", "entity", "session_tag", "task_type", "time", "ns"] as const;
const KEYS = new Set<string>([...CONDITION_COMBINATORS, ...CONDITION_ATOMS]);
const TS = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\.[0-9]{3}Z$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v) as unknown;
  return proto === Object.prototype || proto === null;
}

function ownKeys(o: Record<string, unknown>): string[] {
  // Symbol keys or non-enumerable keys are not JSON; reject them too.
  const names = Object.getOwnPropertyNames(o);
  if (Object.getOwnPropertySymbols(o).length > 0) return [...names, "<symbol>"];
  return names;
}

function ptr(path: string, key: string | number): string {
  return `${path}/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`;
}

function str(v: unknown, path: string): string {
  if (typeof v !== "string") throw new ConditionError("not_string", path);
  if (hasLoneSurrogate(v)) throw new ConditionError("invalid_unicode", path);
  return v;
}

/** A token and its matching form. A token made only of default-ignorable code points has an empty form and is rejected. */
function token(v: unknown, path: string): { value: string; norm: string } {
  const s = str(v, path);
  // Cheap pre-check on UTF-16 length before counting code points.
  if (s.length === 0 || s.length > 2 * MAX_TOKEN_CODE_POINTS || codePointLength(s) > MAX_TOKEN_CODE_POINTS) {
    throw new ConditionError("token", path);
  }
  const norm = matchForm(s);
  if (norm.length === 0) throw new ConditionError("token", path);
  return { value: s, norm };
}

/** Namespace slug `^[a-z0-9][a-z0-9-]{0,62}$`, checked without building a regex from input. */
export function isNamespace(s: string): boolean {
  if (s.length < 1 || s.length > 63) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const ok = (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) || (c === 0x2d && i > 0);
    if (!ok) return false;
  }
  return true;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/**
 * Fixed-width UTC timestamp `YYYY-MM-DDTHH:MM:SS.sssZ` (the schema pattern) that
 * also names a real proleptic-Gregorian date. Valid timestamps order
 * chronologically as plain strings, so evaluation compares strings and never
 * parses dates or reads a clock.
 */
export function isTimestamp(s: string): boolean {
  if (!TS.test(s)) return false;
  const year = Number(s.slice(0, 4));
  const month = Number(s.slice(5, 7));
  const day = Number(s.slice(8, 10));
  return day <= daysInMonth(year, month);
}

function ts(v: unknown, path: string): string {
  const s = str(v, path);
  if (!isTimestamp(s)) throw new ConditionError("ts", path);
  return s;
}

function freeze<T extends object>(o: T): T {
  parsed.add(o);
  return Object.freeze(o);
}

interface Budget {
  nodes: number;
}

function node(v: unknown, path: string, depth: number, budget: Budget): Condition {
  if (depth > MAX_DEPTH) throw new ConditionError("too_deep", path);
  if (++budget.nodes > MAX_NODES) throw new ConditionError("too_many_nodes", path);
  if (!isPlainObject(v)) throw new ConditionError("not_object", path);
  const keys = ownKeys(v);
  if (keys.length !== 1) throw new ConditionError("arity", path);
  const key = keys[0] as string;
  if (!KEYS.has(key)) throw new ConditionError("unknown_field", ptr(path, key));
  const at = ptr(path, key);
  const value = v[key];

  switch (key) {
    case "all":
    case "any": {
      if (!Array.isArray(value)) throw new ConditionError("not_array", at);
      if (value.length < 1 || value.length > MAX_CHILDREN) throw new ConditionError("children", at);
      const children: Condition[] = [];
      for (let i = 0; i < value.length; i++) {
        if (!(i in value)) throw new ConditionError("not_object", ptr(at, i));
        children.push(node(value[i], ptr(at, i), depth + 1, budget));
      }
      return freeze({ kind: key, children: Object.freeze(children) });
    }
    case "not":
      return freeze({ kind: "not", child: node(value, at, depth + 1, budget) });
    case "ns": {
      const s = str(value, at);
      if (!isNamespace(s)) throw new ConditionError("ns", at);
      return freeze({ kind: "ns", value: s });
    }
    case "session_tag":
    case "task_type":
    case "entity":
      return freeze({ kind: key, ...token(value, at) });
    case "keyword": {
      const { value: s, norm } = token(value, at);
      const wholeWord = isAsciiAlnum(norm);
      return freeze({ kind: "keyword", value: s, norm, wholeWord, table: wholeWord ? Object.freeze([]) : failureTable(norm) });
    }
    case "time": {
      if (!isPlainObject(value)) throw new ConditionError("not_object", at);
      const tkeys = ownKeys(value);
      for (const k of tkeys) if (k !== "from" && k !== "to") throw new ConditionError("unknown_field", ptr(at, k));
      if (tkeys.length === 0) throw new ConditionError("time_empty", at);
      const out: { kind: "time"; from?: string; to?: string } = { kind: "time" };
      if (tkeys.includes("from")) out.from = ts(value.from, ptr(at, "from"));
      if (tkeys.includes("to")) out.to = ts(value.to, ptr(at, "to"));
      return freeze(out);
    }
  }
  // Unreachable: KEYS was checked above.
  throw new ConditionError("unknown_field", at);
}

/** Parse one condition tree. Throws ConditionError on anything outside the v0 grammar or limits. */
export function parseCondition(value: unknown): Condition {
  return node(value, "", 1, { nodes: 0 });
}

/**
 * Parse a seed's `conditions` list: at most 16 conditions, implicitly ANDed,
 * each with its own depth and node limits. An empty list is unconditional.
 */
export function parseConditions(value: unknown): readonly Condition[] {
  if (!Array.isArray(value)) throw new ConditionError("not_array", "");
  if (value.length > MAX_CONDITIONS) throw new ConditionError("too_many_conditions", "");
  const out: Condition[] = [];
  for (let i = 0; i < value.length; i++) {
    if (!(i in value)) throw new ConditionError("not_object", ptr("", i));
    out.push(node(value[i], ptr("", i), 1, { nodes: 0 }));
  }
  parsedLists.add(out);
  return Object.freeze(out);
}

const parsedLists = new WeakSet<object>();

/** True if `l` was returned by parseConditions. */
export function isParsedConditions(l: unknown): l is readonly Condition[] {
  return typeof l === "object" && l !== null && parsedLists.has(l);
}

export type ConditionJson =
  | { all: ConditionJson[] }
  | { any: ConditionJson[] }
  | { not: ConditionJson }
  | { ns: string }
  | { session_tag: string }
  | { task_type: string }
  | { time: { from?: string; to?: string } }
  | { keyword: string }
  | { entity: string };

/** The JSON form of a parsed condition; parseCondition(toJson(c)) is equivalent to c. */
export function toJson(c: Condition): ConditionJson {
  switch (c.kind) {
    case "all":
      return { all: c.children.map(toJson) };
    case "any":
      return { any: c.children.map(toJson) };
    case "not":
      return { not: toJson(c.child) };
    case "time": {
      const t: { from?: string; to?: string } = {};
      if (c.from !== undefined) t.from = c.from;
      if (c.to !== undefined) t.to = c.to;
      return { time: t };
    }
    case "ns":
      return { ns: c.value };
    case "session_tag":
      return { session_tag: c.value };
    case "task_type":
      return { task_type: c.value };
    case "entity":
      return { entity: c.value };
    case "keyword":
      return { keyword: c.value };
  }
}
