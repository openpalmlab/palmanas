// Recall context for condition evaluation (spec/README.md section 3):
// ctx = {ns, session_tags[], task_type?, now, query, entities[]}, supplied by the
// host at recall time. `now` is the `ts` of the trace written for the recall,
// never the wall clock. A missing field makes the atoms that read it false.
import { ConditionError, isNamespace, isTimestamp } from "./parse.js";
import {
  asciiAlnumRuns,
  hasLoneSurrogate,
  MAX_EXPANSION,
  MAX_QUERY_CODE_POINTS,
  matchForm,
  replaceLoneSurrogates,
  truncateCodePoints,
} from "./text.js";

export interface RecallContext {
  ns?: string;
  session_tags?: readonly string[];
  task_type?: string;
  /** `ts` of the trace written for this recall (fixed-width UTC, ms). */
  now?: string;
  query?: string;
  entities?: readonly string[];
}

/** A validated context with every text value already in matching form (text.ts matchForm). */
export interface PreparedContext {
  readonly ns: string | undefined;
  /** Matching forms of the session tags. */
  readonly sessionTags: ReadonlySet<string> | undefined;
  /** Matching form of the task type. */
  readonly taskType: string | undefined;
  readonly now: string | undefined;
  /** Matching form of the first 8192 code points of the query, after lone surrogates became U+FFFD. */
  readonly query: string | undefined;
  /** Maximal ASCII-alphanumeric runs of `query`. */
  readonly queryWords: ReadonlySet<string> | undefined;
  /** Matching forms of the entities. */
  readonly entities: ReadonlySet<string> | undefined;
}

const prepared = new WeakSet<object>();

export function isPreparedContext(c: unknown): c is PreparedContext {
  return typeof c === "object" && c !== null && prepared.has(c);
}

const FIELDS = new Set(["ns", "session_tags", "task_type", "now", "query", "entities"]);

function str(v: unknown, path: string): string {
  if (typeof v !== "string") throw new ConditionError("not_string", path);
  if (hasLoneSurrogate(v)) throw new ConditionError("invalid_unicode", path);
  return v;
}

function formSet(v: unknown, path: string): ReadonlySet<string> {
  if (!Array.isArray(v)) throw new ConditionError("not_array", path);
  const out = new Set<string>();
  for (let i = 0; i < v.length; i++) out.add(matchForm(str(v[i], `${path}/${i}`)));
  return out;
}

/**
 * Validate a host-supplied context and precompute what evaluation needs.
 * Rejected: unknown fields, wrong types, a malformed `ns` or `now`, lone
 * surrogates in any string except `query`. Lone surrogates in `query` become
 * U+FFFD, so a cut-off emoji in pasted text cannot fail a whole recall. Cost is
 * linear in the context size; the query is cut to 8192 code points before
 * normalization.
 */
export function prepareContext(value: unknown): PreparedContext {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ConditionError("not_object", "");
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) throw new ConditionError("not_object", "");
  if (Object.getOwnPropertySymbols(value).length > 0) throw new ConditionError("unknown_field", "");
  const o = value as Record<string, unknown>;
  const keys = Object.getOwnPropertyNames(o);
  for (const k of keys) if (!FIELDS.has(k)) throw new ConditionError("unknown_field", `/${k}`);
  const has = (k: string) => keys.includes(k);

  let ns: string | undefined;
  if (has("ns")) {
    ns = str(o.ns, "/ns");
    if (!isNamespace(ns)) throw new ConditionError("ns", "/ns");
  }
  let now: string | undefined;
  if (has("now")) {
    now = str(o.now, "/now");
    if (!isTimestamp(now)) throw new ConditionError("ts", "/now");
  }
  let query: string | undefined;
  let queryWords: ReadonlySet<string> | undefined;
  if (has("query")) {
    if (typeof o.query !== "string") throw new ConditionError("not_string", "/query");
    query = matchForm(truncateCodePoints(replaceLoneSurrogates(o.query), MAX_QUERY_CODE_POINTS));
    // The cost bound in README.md rests on this; a runtime whose Unicode data broke it throws instead of evaluating.
    if (query.length > MAX_EXPANSION * MAX_QUERY_CODE_POINTS) throw new Error("normalized query exceeds the expansion bound");
    queryWords = asciiAlnumRuns(query);
  }
  const ctx: PreparedContext = Object.freeze({
    ns,
    sessionTags: has("session_tags") ? formSet(o.session_tags, "/session_tags") : undefined,
    taskType: has("task_type") ? matchForm(str(o.task_type, "/task_type")) : undefined,
    now,
    query,
    queryWords,
    entities: has("entities") ? formSet(o.entities, "/entities") : undefined,
  });
  prepared.add(ctx);
  return ctx;
}
