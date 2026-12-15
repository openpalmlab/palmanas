// What the runner accepts from a backend's raw output (spec/README.md section
// 5: ids and fields such as label, detector, verdict in the model's output are
// discarded before the dream record is built). The output is first copied
// through JSON, so getters, prototypes or later mutation cannot change what is
// judged. A value of the wrong type or out of the log schema's bounds fails the
// whole output (nothing is written); an unknown field is dropped and named in
// `discarded` (by name only when the name is host vocabulary, see NAMED).
//
// A self or other proposal may give `belief` fields instead of `content` (spec sections 11.3, 11.4 fix the
// content, not the model's output): category, aspect, value, subject (other only) and the statement as a seq.
// The host builds the self/0 or other/0 value, with `sources` the citations of the evidence seqs in order, and
// writes its JCS text as the content; the rules then judge that content like any other (the template checks
// included). A habit `create` may likewise give `habit` fields (spec sections 10, 11.8, 11.15): the trigger, the
// action and the episodes, each the seq of a situation, its outcome and optionally the seq of the record stating
// it. The host builds content, conditions and evidence as habitProposal does (habit.ts), so the model never writes
// JSON inside a string, copies a citation or writes an outcome count.
import { CONDITION_ERROR_CODES, ConditionError, parseCondition, parseConditions } from "../conditions/index.js";
import type { ConditionErrorCode, ConditionJson } from "../conditions/index.js";
import { OTHER_TEMPLATE, SELF_TEMPLATE } from "../belief/index.js";
import { MAX_HABIT_SOURCES } from "../habit/index.js";
import { canonicalize, CanonicalizationError } from "../jcs.js";
import type { Json } from "../jcs.js";
import { DreamError } from "./errors.js";
import type { SchemaReason } from "./errors.js";
import { habitParts } from "./habit.js";
import type { HabitEpisode } from "./habit.js";

/** One proposal as the runner keeps it. `target` names a base seed (update / invalidate). */
export interface Proposal {
  op: "create" | "update" | "invalidate";
  target?: string;
  kind?: "naming" | "self" | "habit" | "other";
  content?: string;
  conditions?: Json[];
  evidence: number[];
  quotes?: number[];
  contradicts?: number[];
  /**
   * Set when a seq whose citation the belief or habit assembly needs names no log record: the path of the first such
   * seq (built from fixed field names and indices, safe to log). The rest of the proposal was checked as usual; the
   * runner drops it (`seq.unknown`) and keeps the other proposals (spec section 11.15).
   */
  unknownSeq?: string;
}

/** A citation for a seq, recording the path of a seq with no log record (`Proposal.unknownSeq`). */
type Cite = (seq: number, path: string) => string;

/** The citation of the log record at a seq, undefined when there is none. Belief fields need it for `sources`. */
export type RefOf = (seq: number) => string | undefined;

export interface ParsedOutput {
  proposals: Proposal[];
  /** Paths of fields dropped from the output, e.g. `proposals[0].verdict`; a name outside the host vocabulary as `proposals[0].(other)`. */
  discarded: string[];
}

/** Log schema bounds (spec/log-record.schema.json). */
export const MAX_PROPOSALS = 256;
const MAX_TEXT = 8192;
const MAX_SEQS = 256;
const MAX_QUOTES = 16;
const MAX_SEQ = 9007199254740991;

const OPS = new Set(["create", "update", "invalidate"]);
// `other` (spec v1 section 11.4) is judged by the projection's other/0 step 7 (src/alaya/projection.ts).
const KINDS = new Set(["naming", "self", "habit", "other"]);
/** Fields a proposal may carry, by op; everything else is discarded. */
const FIELDS: Record<Proposal["op"], readonly string[]> = {
  create: ["op", "kind", "content", "belief", "habit", "conditions", "evidence", "quotes"],
  update: ["op", "target", "kind", "content", "belief", "conditions", "evidence", "quotes", "contradicts"],
  invalidate: ["op", "target", "evidence", "contradicts"],
};
/** Belief fields a proposal may give; everything else in `belief` is discarded. */
const BELIEF_FIELDS = ["category", "aspect", "value", "subject", "statement"];
/** Habit fields and the fields of one episode; everything else in them is discarded. The action goes in as given. */
const HABIT_FIELDS = ["trigger", "action", "episodes"];
const EPISODE_FIELDS = ["source", "outcome", "consequence"];
const OUTCOMES: readonly string[] = ["success", "failure", "unknown"] satisfies readonly HabitEpisode["outcome"][];
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/**
 * Field names `discarded` may name: the proposal fields and the host vocabulary a forged output would use
 * (ids, verdicts, labels, trust, nature, checks, confirmations). Any other name was chosen by the model, may carry
 * text it read (memory text) and is reported as `(other)`, once per occurrence.
 */
const NAMED = new Set([
  ...FIELDS.create,
  ...FIELDS.update,
  ...BELIEF_FIELDS,
  ...HABIT_FIELDS,
  ...EPISODE_FIELDS,
  "template",
  "proposals",
  "id",
  "ids",
  "batch_id",
  "change_id",
  "seed_id",
  "base_version",
  "base_switch",
  "base_seeds",
  "target_content",
  "verdict",
  "rule",
  "label",
  "detector",
  "verifier",
  "model",
  "ceiling",
  "range",
  "trust",
  "realm",
  "status",
  "valence",
  "nature",
  "relevance",
  "contradiction",
  "confirmed",
  "user_confirmed",
  "confirmation",
  "confirmations",
  "outcomes",
  "sources",
  "statement",
  "subject",
  "importance",
  "seq",
  "ts",
]);
/**
 * Optional fields, of a proposal, of `belief` and of a habit episode: null stands for absent (models often write it
 * so), and so does `evidence` beside `habit`. Required fields (op, target, evidence, category, aspect, value, trigger,
 * action, episodes, source, outcome; kind on create; content without belief or habit) keep a null, which fails their
 * type check as before.
 */
const OPTIONAL = ["kind", "content", "belief", "habit", "conditions", "quotes", "contradicts"];
const OPTIONAL_BELIEF = ["subject", "statement"];
const OPTIONAL_EPISODE = ["consequence"];
const withoutNulls = (o: Obj, keys: readonly string[]): Obj => Object.fromEntries(Object.entries(o).filter(([k, x]) => !(x === null && keys.includes(k))));
const OTHER = "(other)";
const named = (k: string): string => (NAMED.has(k) ? k : OTHER);

type Obj = { [k: string]: Json };
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Every path is built here from fixed field names and indices, never from a key the model chose. The check below
 * enforces that, so the diagnostic (and the message, which repeats it) can be logged and reported.
 */
const PATH =
  /^(output|proposals(\[[0-9]{1,3}\](\.((op|target|kind|content|conditions|evidence|quotes|contradicts|belief(\.(category|aspect|value|subject|statement))?)(\[[0-9]{1,3}\])?|habit(\.(trigger|action(\.(type|params))?|episodes(\[[0-9]{1,3}\](\.(source|outcome|consequence))?)?))?))?)?)$/;
const bad = (path: string, reason: SchemaReason, why: string, code?: ConditionErrorCode): never => {
  const p = PATH.test(path) ? path : "(other)";
  throw new DreamError("output.schema", `${p}: ${why}`, undefined, { path: p, reason, ...(code === undefined ? {} : { code }) });
};
/** Conditions the condition language refuses: its error code only, from the closed list (the error's JSON Pointer can name a key the model chose). */
const badConditions = (path: string, e: unknown): never => {
  const code = e instanceof ConditionError && (CONDITION_ERROR_CODES as readonly string[]).includes(e.code) ? e.code : undefined;
  return bad(path, "conditions", code === undefined ? "invalid conditions" : `invalid conditions (${code})`, code);
};

function seqs(v: Json | undefined, path: string, min: number, max: number): number[] {
  if (!Array.isArray(v)) return bad(path, "type", "not an array");
  if (v.length < min || v.length > max) bad(path, "count", `needs ${min}..${max} items`);
  const out = v.map((x, i) => (isSeq(x) ? x : bad(`${path}[${i}]`, "seq", "not a seq")));
  if (new Set(out).size !== out.length) bad(path, "duplicate", "duplicate seq");
  return out;
}
const isSeq = (x: Json | undefined): x is number => typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= MAX_SEQ;

function text(v: Json | undefined, path: string): string {
  if (typeof v !== "string") return bad(path, "type", "not a string");
  // The schema counts code points, as Array.from does.
  const n = Array.from(v).length;
  if (n < 1 || n > MAX_TEXT) bad(path, "length", `needs 1..${MAX_TEXT} code points, has ${n}`);
  return v;
}

/**
 * The content belief fields stand for: the JCS text of a self/0 or other/0 value whose `sources` are the
 * citations of the evidence seqs, in order. Only types are checked here; the template rules (category, labels,
 * subject, sources, statement) are the projection's, at step 7.
 */
function beliefContent(raw: Json | undefined, kind: "self" | "other", evidence: readonly number[], cite: Cite, path: string, discarded: string[]): string {
  const at = `${path}.belief`;
  if (!isObj(raw)) return bad(at, "type", "not an object");
  for (const k of Object.keys(raw)) if (!BELIEF_FIELDS.includes(k)) discarded.push(`${at}.${named(k)}`);
  const v = withoutNulls(raw, OPTIONAL_BELIEF);
  const value: Obj = { template: kind === "self" ? SELF_TEMPLATE : OTHER_TEMPLATE };
  for (const k of ["category", "aspect", "value", ...(v.subject === undefined ? [] : ["subject"])]) {
    const x = v[k];
    value[k] = typeof x === "string" ? x : bad(`${at}.${k}`, "type", "not a string");
  }
  value.sources = evidence.map((s, i) => cite(s, `${path}.evidence[${i}]`));
  if (v.statement !== undefined) value.statement = cite(isSeq(v.statement) ? v.statement : bad(`${at}.statement`, "seq", "not a seq"), `${at}.statement`);
  let content: string;
  try {
    content = canonicalize(value);
  } catch (e) {
    if (e instanceof CanonicalizationError) return bad(at, "json", "not representable as JCS");
    throw e;
  }
  return text(content, at);
}

/** One habit episode: its source cited from the log, its outcome, its consequence seq if any. */
function episode(raw: Json | undefined, at: string, cite: Cite, discarded: string[]): HabitEpisode {
  if (!isObj(raw)) return bad(at, "type", "not an object");
  for (const k of Object.keys(raw)) if (!EPISODE_FIELDS.includes(k)) discarded.push(`${at}.${named(k)}`);
  const v = withoutNulls(raw, OPTIONAL_EPISODE);
  const seq = isSeq(v.source) ? v.source : bad(`${at}.source`, "seq", "not a seq");
  const source = { seq, ref: cite(seq, `${at}.source`) };
  const outcome = typeof v.outcome === "string" && OUTCOMES.includes(v.outcome) ? (v.outcome as HabitEpisode["outcome"]) : bad(`${at}.outcome`, "enum", "not success, failure or unknown");
  if (v.consequence === undefined) return { source, outcome };
  return { source, outcome, consequence: isSeq(v.consequence) ? v.consequence : bad(`${at}.consequence`, "seq", "not a seq") };
}

/**
 * What habit fields stand for (spec section 11.15): content, conditions and evidence as habitProposal builds them
 * (habitParts), with each episode's source cited from the log. Only the shape is checked here, and the trigger
 * against the condition language (it becomes the change's conditions); the action goes into the value as given, and
 * the habit/0 rules (vocabulary, parameters, labels, the trigger's bounds, sizes, counts, sources, habit.repeat) are
 * the projection's, at step 7, as for any habit content.
 */
function habitFields(raw: Json | undefined, cite: Cite, path: string, discarded: string[]): Pick<Proposal, "content" | "conditions" | "evidence"> {
  const at = `${path}.habit`;
  if (!isObj(raw)) return bad(at, "type", "not an object");
  for (const k of Object.keys(raw)) if (!HABIT_FIELDS.includes(k)) discarded.push(`${at}.${named(k)}`);
  try {
    parseCondition(raw.trigger);
  } catch (e) {
    return badConditions(`${at}.trigger`, e);
  }
  const action = raw.action;
  if (!isObj(action)) return bad(`${at}.action`, "type", "not an object");
  if (typeof action.type !== "string") return bad(`${at}.action.type`, "type", "not a string");
  if (!isObj(action.params)) return bad(`${at}.action.params`, "type", "not an object");
  const list = raw.episodes;
  if (!Array.isArray(list)) return bad(`${at}.episodes`, "type", "not an array");
  if (list.length < 1 || list.length > MAX_HABIT_SOURCES) bad(`${at}.episodes`, "count", `needs 1..${MAX_HABIT_SOURCES} items`);
  const episodes = list.map((e, j) => episode(e, `${at}.episodes[${j}]`, cite, discarded));
  if (new Set(episodes.map((e) => e.source.seq)).size !== episodes.length) bad(`${at}.episodes`, "duplicate", "two episodes with the same source");
  try {
    const h = habitParts({ trigger: raw.trigger as unknown as ConditionJson, action, episodes });
    return { content: text(h.content, at), conditions: h.conditions, evidence: h.evidence };
  } catch (e) {
    if (e instanceof CanonicalizationError) return bad(at, "json", "not representable as JCS");
    if (e instanceof RangeError) return bad(`${at}.episodes`, "duplicate", "two episodes with the same source");
    throw e;
  }
}

function proposal(raw: Json, i: number, discarded: string[], refOf: RefOf | undefined): Proposal {
  const path = `proposals[${i}]`;
  if (!isObj(raw)) return bad(path, "type", "not an object");
  const op = raw.op;
  if (typeof op !== "string" || !OPS.has(op)) return bad(`${path}.op`, "enum", "not create, update or invalidate");
  const allowed = FIELDS[op as Proposal["op"]];
  for (const k of Object.keys(raw)) if (!allowed.includes(k)) discarded.push(`${path}.${named(k)}`);
  const v = withoutNulls(raw, OPTIONAL);
  // A seq with no log record does not stop the checks: it gets a stand-in citation, distinct per seq (two episodes on
  // unknown seqs are not a duplicate), and the first one's path marks the proposal to be dropped.
  let unknownSeq: string | undefined;
  const cite: Cite = (seq, where) => refOf?.(seq) ?? ((unknownSeq ??= where), `?${seq}`);
  // Habit fields (a create only) stand for the evidence too: the host builds it from the episodes.
  const habit = op === "create" ? v.habit : undefined;
  const p: Proposal = { op: op as Proposal["op"], evidence: habit === undefined ? seqs(v.evidence, `${path}.evidence`, 1, MAX_SEQS) : [] };
  if (op !== "create") {
    const t = v.target;
    if (typeof t !== "string" || !ID.test(t)) return bad(`${path}.target`, "id", "not a seed id");
    p.target = t;
  }
  if (op === "invalidate") {
    if (v.contradicts !== undefined) p.contradicts = seqs(v.contradicts, `${path}.contradicts`, 0, MAX_QUOTES);
    return p;
  }
  if (v.kind !== undefined || op === "create") {
    if (typeof v.kind !== "string" || !KINDS.has(v.kind)) return bad(`${path}.kind`, "enum", "not naming, self, habit or other");
    p.kind = v.kind as Proposal["kind"] & string;
  }
  if (habit !== undefined) {
    if (v.content !== undefined || v.belief !== undefined) return bad(`${path}.habit`, "exclusive", "habit with content or belief");
    // The host builds these from the episodes and the trigger; the model gives neither (null counts as absent).
    for (const k of ["evidence", "conditions"]) if (v[k] !== undefined && v[k] !== null) return bad(`${path}.${k}`, "exclusive", `${k} beside habit`);
    if (p.kind !== "habit") return bad(`${path}.habit`, "kind", "habit needs kind habit");
    Object.assign(p, habitFields(habit, cite, path, discarded));
  } else {
    if (v.belief === undefined) p.content = text(v.content, `${path}.content`);
    else if (v.content !== undefined) return bad(`${path}.belief`, "exclusive", "content and belief together");
    else if (p.kind !== "self" && p.kind !== "other") return bad(`${path}.belief`, "kind", "belief needs kind self or other");
    else p.content = beliefContent(v.belief, p.kind, p.evidence, cite, path, discarded);
    const conditions = v.conditions ?? [];
    try {
      parseConditions(conditions);
    } catch (e) {
      return badConditions(`${path}.conditions`, e);
    }
    p.conditions = conditions as Json[];
  }
  if (v.quotes !== undefined) p.quotes = seqs(v.quotes, `${path}.quotes`, 0, MAX_QUOTES);
  if (op === "update" && v.contradicts !== undefined) p.contradicts = seqs(v.contradicts, `${path}.contradicts`, 0, MAX_QUOTES);
  if (unknownSeq !== undefined) p.unknownSeq = PATH.test(unknownSeq) ? unknownSeq : OTHER;
  return p;
}

/**
 * Read a backend's raw output. Throws DreamError("output.schema"), with a `diagnostic`, when it does not fit.
 * `refOf` gives the citations that belief and habit fields need; a proposal citing a seq it does not know (or any
 * such seq without `refOf`) is still checked and comes back with `unknownSeq` set, for the runner to drop.
 */
export function parseOutput(raw: unknown, refOf?: RefOf): ParsedOutput {
  let copy: Json;
  try {
    copy = JSON.parse(JSON.stringify(raw) ?? "null") as Json;
  } catch {
    // Not the message: it can name a property of the output ("... property 'x' closes the circle").
    throw new DreamError("output.schema", "output is not JSON data", undefined, { path: "output", reason: "json" });
  }
  // A string is model text that was not exactly one JSON value (prose, a code fence): backends/http.ts passes it on.
  if (!isObj(copy)) return typeof copy === "string" ? bad("output", "text", "text, not a JSON object") : bad("output", "type", "not an object");
  const discarded = Object.keys(copy)
    .filter((k) => k !== "proposals")
    .map((k) => `output.${named(k)}`);
  const list = copy.proposals;
  if (!Array.isArray(list)) return bad("proposals", "type", "not an array");
  if (list.length > MAX_PROPOSALS) bad("proposals", "count", `more than ${MAX_PROPOSALS}`);
  const proposals = list.map((p, i) => proposal(p, i, discarded, refOf));
  return { proposals, discarded };
}
