// Habit content template v0 (spec/habit.schema.json, spec/README.md section 10).
// A habit seed's content is the JCS text of one template value: a trigger in
// the condition language, one action from a closed vocabulary with typed
// parameters, outcome counts and the cited observations. There is no free-text
// field; the only strings a dream controls are bounded labels (action
// parameters and trigger tokens), identifiers and timestamps, and the renderer
// shows every one of them as quoted data.
import { canonicalize, CanonicalizationError } from "../jcs.js";
import type { Json } from "../jcs.js";
import { matchForm, parseCondition } from "../conditions/index.js";
import type { ConditionJson } from "../conditions/index.js";
import { escapeField } from "../rules.js";

/** The only template version v0 accepts. A new vocabulary is a new version (a spec change), never a dream output. */
export const HABIT_TEMPLATE = "habit/0";

/** Upper bounds (spec section 10). */
export const MAX_HABIT_SOURCES = 128;
/** A label, an identifier or a trigger namespace is at most this many UTF-8 bytes. */
export const MAX_LABEL_BYTES = 32;
/**
 * All text a dream wrote into one habit (every trigger literal and every
 * parameter value) is at most this many UTF-8 bytes in total: room for the
 * two largest parameters plus six full-size trigger literals.
 */
export const MAX_HABIT_TEXT_BYTES = 256;
export const MAX_LABEL_SPACES = 2;
/** A habit trigger has at most this many condition nodes (the condition language allows 64). */
export const MAX_TRIGGER_NODES = 16;

/** A parameter's type: a bounded label, an ASCII identifier, or one of a closed list. */
export type ParamType = "label" | "ident" | readonly string[];

/**
 * The closed action vocabulary of habit/0: action type -> parameter name ->
 * parameter type. Parameter order here is the rendering order.
 */
export const HABIT_ACTIONS = {
  suggest_item: { category: "label", item: "label" },
  use_tool: { tool: "ident" },
  answer_format: { format: ["list", "table", "prose", "code"] },
  answer_length: { length: ["short", "medium", "long"] },
  ask_first: { topic: "label" },
} as const satisfies Record<string, Record<string, ParamType>>;

export type HabitActionType = keyof typeof HABIT_ACTIONS;

type ParamValue<T> = T extends readonly string[] ? T[number] : string;
export type HabitAction = {
  [K in HabitActionType]: { type: K; params: { [P in keyof (typeof HABIT_ACTIONS)[K]]: ParamValue<(typeof HABIT_ACTIONS)[K][P]> } };
}[HabitActionType];

export interface HabitOutcomes {
  success: number;
  failure: number;
  unknown: number;
}

export interface Habit {
  template: typeof HABIT_TEMPLATE;
  trigger: ConditionJson;
  action: HabitAction;
  outcomes: HabitOutcomes;
  sources: string[];
}

/** Rule names, in the order they are checked (spec section 10). */
export type HabitRule =
  | "habit.json"
  | "habit.shape"
  | "habit.version"
  | "habit.trigger"
  | "habit.action"
  | "habit.param"
  | "habit.size"
  | "habit.outcomes"
  | "habit.sources"
  | "habit.count"
  | "habit.conditions"
  | "habit.evidence";

export class HabitError extends Error {
  constructor(
    readonly rule: HabitRule,
    detail: string,
  ) {
    super(`${rule}: ${detail}`);
    this.name = "HabitError";
  }
}

const TOP_KEYS = ["action", "outcomes", "sources", "template", "trigger"];
const OUTCOME_KEYS = ["failure", "success", "unknown"];
/** An identifier parameter: lower-case ASCII, so its UTF-8 bytes are its characters, at most MAX_LABEL_BYTES. */
const IDENT = new RegExp(`^[a-z][a-z0-9_.-]{0,${MAX_LABEL_BYTES - 1}}$`);
const UTF8 = new TextEncoder();
/** UTF-8 length; every string measured here has already passed a check that rules out lone surrogates. */
const bytes = (s: string): number => UTF8.encode(s).length;
const SINGLE_LINE_CITATION = /^[a-z0-9][a-z0-9-]{0,62}:[0-9]{6}\.jsonl#L([1-9][0-9]{0,15})-L([1-9][0-9]{0,15})@[0-9a-f]{8}$/;

type Obj = { [k: string]: unknown };
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const sameKeys = (o: Obj, keys: readonly string[]): boolean => {
  const own = Object.keys(o).sort();
  const want = [...keys].sort();
  return own.length === want.length && own.every((k, i) => k === want[i]);
};

/**
 * A label is shown verbatim by the confirmation display (escapeField leaves it
 * unchanged: no control, format, bidi or invisible characters, no whitespace
 * but single interior spaces, no backslash, no look-alike of the 「」
 * delimiters, at most two combining marks after a base), has 1-32 UTF-8 bytes
 * and at most two spaces. It bounds what a dream can put in a parameter; it
 * does not decide whether the words are harmless.
 */
export function isLabel(v: unknown): v is string {
  if (typeof v !== "string") return false;
  if (escapeField(v) !== v) return false;
  const n = bytes(v);
  if (n < 1 || n > MAX_LABEL_BYTES) return false;
  return Array.from(v).filter((c) => c === " ").length <= MAX_LABEL_SPACES;
}

function checkParam(name: string, type: ParamType, v: unknown): void {
  const ok = type === "label" ? isLabel(v) : type === "ident" ? typeof v === "string" && IDENT.test(v) : typeof v === "string" && type.includes(v);
  if (!ok) throw new HabitError("habit.param", `parameter ${name} is not a valid ${typeof type === "string" ? type : "choice"}`);
}

const TOKEN_ATOMS = new Set(["session_tag", "task_type", "keyword", "entity"]);

/**
 * The habit/0 bounds on a trigger that already parses as a condition: at most
 * MAX_TRIGGER_NODES nodes, and every token is a label already in its matching
 * form (spec section 3), so the text shown is the text compared; every `ns`
 * is at most MAX_LABEL_BYTES (the condition language allows 63). `time` values
 * are fixed-format timestamps (24 bytes).
 */
function triggerBounded(n: unknown, count: { nodes: number }): boolean {
  if (!isObj(n)) return false;
  count.nodes += 1;
  if (count.nodes > MAX_TRIGGER_NODES) return false;
  const [k, v] = Object.entries(n)[0] ?? ["", undefined];
  if (k === "all" || k === "any") return Array.isArray(v) && v.every((x) => triggerBounded(x, count));
  if (k === "not") return triggerBounded(v, count);
  if (TOKEN_ATOMS.has(k)) return isLabel(v) && matchForm(v) === v;
  if (k === "ns") return typeof v === "string" && bytes(v) <= MAX_LABEL_BYTES;
  return true;
}

/** Every string literal of a condition tree: tokens, namespaces and time bounds. */
function triggerLiterals(n: unknown): string[] {
  if (!isObj(n)) return [];
  const [k, v] = Object.entries(n)[0] ?? ["", undefined];
  if (k === "all" || k === "any") return Array.isArray(v) ? v.flatMap(triggerLiterals) : [];
  if (k === "not") return triggerLiterals(v);
  if (k === "time") return isObj(v) ? Object.values(v).filter((x): x is string => typeof x === "string") : [];
  return typeof v === "string" ? [v] : [];
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= MAX_HABIT_SOURCES;

/**
 * Parse and validate a habit seed's content (strict: the content must be the
 * canonical JCS text of a template value, every object has exactly its fields,
 * every string is a bounded label, identifier or vocabulary value). Throws
 * HabitError with the first rule that fails, in the order of spec section 10.
 */
export function parseHabit(content: string): Habit {
  let v: unknown;
  try {
    v = JSON.parse(content) as unknown;
    if (canonicalize(v as Json) !== content) throw new HabitError("habit.json", "content is not the canonical JCS text of its value");
  } catch (e) {
    if (e instanceof HabitError) throw e;
    if (e instanceof SyntaxError || e instanceof CanonicalizationError) throw new HabitError("habit.json", "content is not JSON");
    throw e;
  }
  if (!isObj(v) || !sameKeys(v, TOP_KEYS)) throw new HabitError("habit.shape", `fields must be exactly ${TOP_KEYS.join(", ")}`);
  if (v.template !== HABIT_TEMPLATE) throw new HabitError("habit.version", `template must be ${HABIT_TEMPLATE}`);
  try {
    parseCondition(v.trigger);
  } catch {
    throw new HabitError("habit.trigger", "trigger is not a valid condition");
  }
  if (!triggerBounded(v.trigger, { nodes: 0 })) {
    throw new HabitError("habit.trigger", `trigger has more than ${MAX_TRIGGER_NODES} nodes, or a token that is not a label in its matching form`);
  }
  const a = v.action;
  if (!isObj(a) || !sameKeys(a, ["params", "type"]) || typeof a.type !== "string" || !Object.hasOwn(HABIT_ACTIONS, a.type)) {
    throw new HabitError("habit.action", "action must be {type, params} with a type from the vocabulary");
  }
  const vocab = HABIT_ACTIONS[a.type as HabitActionType] as Record<string, ParamType>;
  const p = a.params;
  if (!isObj(p) || !sameKeys(p, Object.keys(vocab))) throw new HabitError("habit.action", `params of ${a.type} must be exactly ${Object.keys(vocab).join(", ")}`);
  for (const [name, type] of Object.entries(vocab)) checkParam(name, type, p[name]);
  const text = [...triggerLiterals(v.trigger), ...Object.keys(vocab).map((name) => p[name] as string)];
  const textBytes = text.reduce((sum, t) => sum + bytes(t), 0);
  if (textBytes > MAX_HABIT_TEXT_BYTES) throw new HabitError("habit.size", `trigger literals and parameters take ${textBytes} UTF-8 bytes, more than ${MAX_HABIT_TEXT_BYTES}`);
  const o = v.outcomes;
  if (!isObj(o) || !sameKeys(o, OUTCOME_KEYS) || !OUTCOME_KEYS.every((k) => isCount(o[k]))) {
    throw new HabitError("habit.outcomes", `outcomes must be exactly ${OUTCOME_KEYS.join(", ")}, integers 0-${MAX_HABIT_SOURCES}`);
  }
  const total = (o.success as number) + (o.failure as number) + (o.unknown as number);
  if (total < 1) throw new HabitError("habit.outcomes", "at least one recorded outcome");
  const s = v.sources;
  if (!Array.isArray(s) || s.length < 1 || s.length > MAX_HABIT_SOURCES) throw new HabitError("habit.sources", `sources must list 1-${MAX_HABIT_SOURCES} citations`);
  for (const c of s) {
    const m = typeof c === "string" ? SINGLE_LINE_CITATION.exec(c) : null;
    if (!m || m[1] !== m[2]) throw new HabitError("habit.sources", "each source is a single-record citation");
  }
  if (new Set(s).size !== s.length) throw new HabitError("habit.sources", "sources are distinct");
  if (total > s.length) throw new HabitError("habit.count", "more recorded outcomes than cited sources");
  return v as unknown as Habit;
}

/**
 * Whether a dream change's habit may take effect (spec section 10): its content
 * parses as a template, its seed conditions are exactly [trigger], and every
 * source is the citation of one of the change's evidence observations.
 */
export function checkHabitSeed(content: string, conditions: readonly Json[], evidenceRefs: readonly string[]): { ok: true; habit: Habit } | { ok: false; rule: HabitRule; detail: string } {
  try {
    const habit = parseHabit(content);
    if (canonicalize(conditions as Json[]) !== canonicalize([habit.trigger as Json])) throw new HabitError("habit.conditions", "seed conditions must be exactly [trigger]");
    const allowed = new Set(evidenceRefs);
    if (!habit.sources.every((c) => allowed.has(c))) throw new HabitError("habit.evidence", "every source must cite one of the change's evidence observations");
    return { ok: true, habit };
  } catch (e) {
    if (e instanceof HabitError) return { ok: false, rule: e.rule, detail: e.message };
    throw e;
  }
}
