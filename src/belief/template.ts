// Belief content templates self/0 and other/0 and the subjects config
// (spec/belief.schema.json, spec/README.md section 11). Reference
// implementation only as far as the vectors in spec/vectors/v1.json need; the
// projection, recall and dream slices build on it. Like habit/0 there is no
// free-text field: a dream controls only a closed category, two bounded labels
// (aspect and value), a host-registered subject id and citations, and the
// renderer shows every value it wrote as quoted data.
import { canonicalize, CanonicalizationError } from "../jcs.js";
import type { Json } from "../jcs.js";
import { matchForm, MAX_QUERY_CODE_POINTS } from "../conditions/index.js";
import { asciiAlnumRuns, isAsciiAlnum, truncateCodePoints } from "../conditions/text.js";
import { isLabel } from "../habit/index.js";
import { quotable } from "../messages.js";
import { escapeField } from "../rules.js";
import type { Nature, Trust } from "../rules.js";

export const SELF_TEMPLATE = "self/0";
export const OTHER_TEMPLATE = "other/0";
export const BELIEF_CATEGORIES = ["identity", "preference", "capability"] as const;
export type BeliefCategory = (typeof BELIEF_CATEGORIES)[number];
/** A belief cites at most this many single-record sources. */
export const MAX_BELIEF_SOURCES = 16;
/** The reserved subject id: the current user. Always known, whether or not the config lists it. */
export const USER_SUBJECT = "user";
export const MAX_SUBJECTS = 64;
export const MAX_SUBJECT_NAMES = 8;
const SUBJECT_ID = /^[a-z][a-z0-9-]{0,31}$/;
const SINGLE_LINE_CITATION = /^[a-z0-9][a-z0-9-]{0,62}:[0-9]{6}\.jsonl#L([1-9][0-9]{0,15})-L([1-9][0-9]{0,15})@[0-9a-f]{8}$/;

export interface Belief {
  template: typeof SELF_TEMPLATE | typeof OTHER_TEMPLATE;
  /** other/0 only. */
  subject?: string;
  category: BeliefCategory;
  aspect: string;
  value: string;
  sources: string[];
  /** One of sources: the whole typed user message this belief states (spec section 11.3). */
  statement?: string;
}
export type BeliefKind = "self" | "other";

/** Thrown with the first rule that fails, in the order of spec section 11.3 / 11.4. */
export class BeliefError extends Error {
  constructor(
    readonly rule: string,
    detail: string,
  ) {
    super(`${rule}: ${detail}`);
    this.name = "BeliefError";
  }
}

type Obj = { [k: string]: unknown };
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const sameKeys = (o: Obj, keys: readonly string[]): boolean => {
  const own = Object.keys(o).sort();
  const want = [...keys].sort();
  return own.length === want.length && own.every((k, i) => k === want[i]);
};

// ---------------------------------------------------------------------------
// subjects config (host-written; spec section 11.2)
// ---------------------------------------------------------------------------
export interface Subject { id: string; names: string[] }

/**
 * The subjects of a config record, or `config.subjects` when the list breaks
 * a rule a schema cannot state: ids distinct, every name a label with a
 * non-empty matching form, matching forms distinct across all subjects. The
 * writer refuses such a config; replay treats its subjects as empty.
 */
export function parseSubjects(v: unknown): { ok: true; subjects: Subject[] } | { ok: false; rule: "config.subjects" } {
  const bad = { ok: false, rule: "config.subjects" } as const;
  if (v === undefined) return { ok: true, subjects: [] };
  if (!Array.isArray(v) || v.length > MAX_SUBJECTS) return bad;
  const ids = new Set<string>();
  const forms = new Set<string>();
  for (const s of v as unknown[]) {
    if (!isObj(s) || !sameKeys(s, ["id", "names"]) || typeof s.id !== "string" || !SUBJECT_ID.test(s.id) || ids.has(s.id)) return bad;
    ids.add(s.id);
    if (!Array.isArray(s.names) || s.names.length < 1 || s.names.length > MAX_SUBJECT_NAMES) return bad;
    for (const n of s.names as unknown[]) {
      if (!isLabel(n)) return bad;
      const f = matchForm(n);
      if (f.length === 0 || forms.has(f)) return bad;
      forms.add(f);
    }
  }
  return { ok: true, subjects: v as Subject[] };
}

/** Section 3 keyword semantics: matching forms; whole word when the keyword is ASCII alphanumeric, else substring. */
export function keywordHolds(token: string, text: string): boolean {
  const k = matchForm(token);
  if (k.length === 0) return false;
  const q = matchForm(truncateCodePoints(text, MAX_QUERY_CODE_POINTS));
  return isAsciiAlnum(k) ? asciiAlnumRuns(q).has(k) : q.includes(k);
}

/**
 * Subjects named in a recall (spec section 11.6, others column): in config
 * order, those with a name whose matching form equals that of a context entity
 * or that holds as a keyword on the query.
 */
export function namedSubjects(subjects: readonly Subject[], query: string, entities: readonly string[]): string[] {
  const ents = new Set(entities.map(matchForm));
  return subjects.filter((s) => s.names.some((n) => ents.has(matchForm(n)) || keywordHolds(n, query))).map((s) => s.id);
}

// ---------------------------------------------------------------------------
// templates
// ---------------------------------------------------------------------------
function parseJson(content: string, prefix: string): unknown {
  try {
    const v = JSON.parse(content) as unknown;
    if (canonicalize(v as Json) !== content) throw new BeliefError(`${prefix}.json`, "content is not the canonical JCS text of its value");
    return v;
  } catch (e) {
    if (e instanceof BeliefError) throw e;
    if (e instanceof SyntaxError || e instanceof CanonicalizationError) throw new BeliefError(`${prefix}.json`, "content is not JSON");
    throw e;
  }
}

/**
 * A section 10 label whose matching form has at least two code points (spec section 11.3): a one-character
 * keyword holds in almost any message, so it would anchor facts (section 11.5) and draw manas@1 hits everywhere.
 */
export function isBeliefLabel(v: unknown): v is string {
  return isLabel(v) && matchFormLength(v) >= 2;
}

/** Code points in the section 3 matching form of a text. */
export const matchFormLength = (v: string): number => [...matchForm(v)].length;

/**
 * Parse a self or other seed's content. `known` decides `subject.unknown` for
 * other/0: the subject must be `user` or listed in the effective config.
 */
export function parseBelief(kind: BeliefKind, content: string, known: (subject: string) => boolean = () => false): Belief {
  const p = kind;
  const v = parseJson(content, p);
  const keys = ["aspect", "category", "sources", "template", "value", ...(kind === "other" ? ["subject"] : [])];
  if (!isObj(v) || !(sameKeys(v, keys) || sameKeys(v, [...keys, "statement"]))) throw new BeliefError(`${p}.shape`, `fields must be exactly ${keys.join(", ")} and optionally statement`);
  if (v.template !== (kind === "self" ? SELF_TEMPLATE : OTHER_TEMPLATE)) throw new BeliefError(`${p}.version`, "unknown template");
  if (kind === "other") {
    if (typeof v.subject !== "string" || !SUBJECT_ID.test(v.subject)) throw new BeliefError("other.subject", "subject is not a subject id");
    if (v.subject !== USER_SUBJECT && !known(v.subject)) throw new BeliefError("subject.unknown", "subject is not registered in the effective config");
  }
  if (!(BELIEF_CATEGORIES as readonly unknown[]).includes(v.category)) throw new BeliefError(`${p}.category`, "category is not identity, preference or capability");
  if (!isBeliefLabel(v.aspect) || !isBeliefLabel(v.value)) throw new BeliefError(`${p}.param`, "aspect and value must be labels of at least two characters");
  const s = v.sources;
  if (!Array.isArray(s) || s.length < 1 || s.length > MAX_BELIEF_SOURCES) throw new BeliefError(`${p}.sources`, `sources must list 1-${MAX_BELIEF_SOURCES} citations`);
  for (const c of s) {
    const m = typeof c === "string" ? SINGLE_LINE_CITATION.exec(c) : null;
    if (!m || m[1] !== m[2]) throw new BeliefError(`${p}.sources`, "each source is a single-record citation");
  }
  if (new Set(s).size !== s.length) throw new BeliefError(`${p}.sources`, "sources are distinct");
  if ("statement" in v && !s.includes(v.statement)) throw new BeliefError(`${p}.statement`, "statement must be one of the sources");
  return v as unknown as Belief;
}

/**
 * The dream-change checks (spec section 11.5 step 7): template, conditions
 * exactly [], every source an evidence citation, and on route A a statement
 * that is one of the change's quotes, so the verifier saw the message that
 * could make the belief a fact. `quoteRefs` are the citations of the route A
 * quotes; leave it out for route B.
 */
export function checkBeliefSeed(
  kind: BeliefKind,
  content: string,
  conditions: readonly Json[],
  evidenceRefs: readonly string[],
  known: (subject: string) => boolean,
  quoteRefs?: readonly string[],
): { ok: true; belief: Belief } | { ok: false; rule: string } {
  try {
    const belief = parseBelief(kind, content, known);
    if (conditions.length !== 0) throw new BeliefError(`${kind}.conditions`, "a belief has no activation conditions");
    const allowed = new Set(evidenceRefs);
    if (!belief.sources.every((c) => allowed.has(c))) throw new BeliefError(`${kind}.evidence`, "every source must cite one of the change's evidence observations");
    if (quoteRefs !== undefined && belief.statement !== undefined && !quoteRefs.includes(belief.statement)) {
      throw new BeliefError(`${kind}.quote`, "on route A the statement must be one of the change's quotes");
    }
    return { ok: true, belief };
  } catch (e) {
    if (e instanceof BeliefError) return { ok: false, rule: e.rule };
    throw e;
  }
}

/**
 * Step 7 for an other change after `other.quote` (spec sections 11.4, 11.5): an update keeps the subject of the
 * version it replaces (`update.subject`; `previous` is that version's content, undefined for a create), and every
 * source of a third-party profile names its subject: one of the subject's names in `subjects` (the config in
 * effect at the dream record) holds as a section 3 keyword in the source's text (`other.named`). A source may
 * name other subjects as well. `sourceText` gives the text of the observation a source cites, undefined when
 * there is none (purged, or not an observation).
 */
export function checkOtherLineage(
  belief: Belief,
  previous: string | undefined,
  sourceText: (ref: string) => string | undefined,
  subjects: readonly Subject[],
): "ok" | "update.subject" | "other.named" {
  if (previous !== undefined) {
    try {
      if (parseBelief("other", previous, () => true).subject !== belief.subject) return "update.subject";
    } catch (e) {
      if (e instanceof BeliefError) return "update.subject";
      throw e;
    }
  }
  if (belief.subject === USER_SUBJECT) return "ok";
  const names = subjects.find((s) => s.id === belief.subject)?.names ?? [];
  for (const ref of belief.sources) {
    const t = sourceText(ref);
    if (t === undefined || !names.some((n) => keywordHolds(n, t))) return "other.named";
  }
  return "ok";
}

/** Whether the belief is about a third party: other/0 with a subject other than user. */
export const isThirdParty = (b: Belief): boolean => b.template === OTHER_TEMPLATE && b.subject !== USER_SUBJECT;

/**
 * Every name ever registered for a subject id, over all config records in log
 * order (purge preview by subject, section 11.7). Read from the raw config
 * payloads, so a config whose subjects replay treats as empty still counts,
 * and a subject later removed from the config keeps its names.
 */
export function subjectNames(configs: readonly { subjects?: unknown }[], id: string): string[] {
  const names: string[] = [];
  for (const c of configs) {
    if (!Array.isArray(c.subjects)) continue;
    for (const s of c.subjects as unknown[]) {
      if (!isObj(s) || s.id !== id || !Array.isArray(s.names)) continue;
      for (const n of s.names as unknown[]) if (typeof n === "string" && !names.includes(n)) names.push(n);
    }
  }
  return names;
}

/** Section 3 keyword semantics over the whole text, without the query truncation. */
function mentions(name: string, text: string): boolean {
  const k = matchForm(name);
  if (k.length === 0) return false;
  const q = matchForm(text);
  return isAsciiAlnum(k) ? asciiAlnumRuns(q).has(k) : q.includes(k);
}

/** Every string in a JSON value, object keys included. */
function strings(v: unknown, out: string[]): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (isObj(v)) {
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      strings(x, out);
    }
  }
  return out;
}

/** The first name (in the given order) that holds as a keyword in some string, key or value, of a JSON value. */
export function nameInValue(v: unknown, names: readonly string[]): string | undefined {
  const texts = strings(v, []);
  return names.find((n) => texts.some((t) => mentions(n, t)));
}

/** Whether one of the names holds as a keyword in some string (key or value) of a JSON value. */
export function namesInValue(v: unknown, names: readonly string[]): boolean {
  return nameInValue(v, names) !== undefined;
}

/**
 * The subjects, in the given order, with a name that holds as a section 3 keyword (without truncation) in some
 * string, key or value, of a JSON value: `namesInValue` per subject, with each string's matching form computed once.
 * The dream input keeps only these subjects (spec section 11.15).
 */
export function subjectsNamedIn<S extends Subject>(subjects: readonly S[], v: unknown): S[] {
  const forms = strings(v, []).map(matchForm);
  let runs: Set<string>[] | undefined;
  const holds = (name: string): boolean => {
    const k = matchForm(name);
    if (k.length === 0) return false;
    if (!isAsciiAlnum(k)) return forms.some((f) => f.includes(k));
    runs ??= forms.map((f) => asciiAlnumRuns(f));
    return runs.some((r) => r.has(k));
  };
  return subjects.filter((s) => s.names.some(holds));
}

/**
 * Why a content is about a subject: by the id as a `subject` value (`id`), by the id as a keyword somewhere in the
 * text (`id_text`), by a name, or, when none holds, because its text still changes after the last round of decoding
 * and was not read to the end (`undecoded`).
 */
export type SubjectMatch = { by: "id" } | { by: "id_text" } | { by: "name"; name: string } | { by: "undecoded" };

const JSON_ESCAPES: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
const isJsonSpace = (c: string | undefined): boolean => c === " " || c === "\t" || c === "\n" || c === "\r";
const SUBJECT_KEY = "subject";

/**
 * Decode JSON escapes from `i` on (section 11.7): `\u` as UTF-16 code units (so an escaped surrogate pair is one
 * code point), the other JSON escapes as JSON has them, and a backslash that starts no valid escape kept as
 * written. In a literal (`literal`), stop at the first `"` no backslash escapes, or at the end of the text, and give
 * up (undefined) once the decoded text is longer than `max`; otherwise decode the whole rest of the text.
 */
function decodeEscapes(text: string, i: number, literal: boolean, max = Infinity): { text: string; end: number } | undefined {
  let s = "";
  while (i < text.length && !(literal && text[i] === '"')) {
    if (s.length > max) return undefined;
    const c = text[i] as string;
    const e = text[i + 1];
    const hex = text.slice(i + 2, i + 6);
    if (c !== "\\") {
      s += c;
      i += 1;
    } else if (e !== undefined && Object.hasOwn(JSON_ESCAPES, e)) {
      s += JSON_ESCAPES[e];
      i += 2;
    } else if (e === "u" && /^[0-9A-Fa-f]{4}$/.test(hex)) {
      s += String.fromCharCode(parseInt(hex, 16));
      i += 6;
    } else {
      s += c;
      i += 1;
    }
  }
  return s.length > max ? undefined : { text: s, end: i + 1 };
}

/**
 * Every JSON string literal of a raw text, in order, each decoded on its own (purge by subject, section 11.7):
 * from the start, a `"` outside a literal opens one, which ends at the next `"` that no backslash escapes, or at
 * the end of the text. Keys and values alike, the values a duplicate key overwrites included. In text that is not
 * JSON a stray `"` shifts the pairing, which is why `subjectMatch` also reads the whole text decoded and looks for
 * `subject` members at every `"`.
 */
export function stringLiterals(text: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '"') {
      i += 1;
      continue;
    }
    const lit = decodeEscapes(text, i + 1, true) as { text: string; end: number };
    out.push(lit.text);
    i = lit.end;
  }
  return out;
}

/**
 * The values of every `subject` member of a raw text, in text order, whatever the pairing of the other quotes
 * (section 11.7): at every `"`, a string literal whose decoded text is `subject`; then, past JSON whitespace and
 * stray `"` or `\`, a `:`; then, past JSON whitespace and stray `\`, a string literal, or a `[` and the string
 * literals of an array (JSON whitespace and `,` between them; it stops at anything else). Linear: a key is given
 * up after 7 decoded characters, and what distinct members read does not overlap.
 */
export function subjectMembers(text: string): string[] {
  const out: string[] = [];
  const skip = (i: number, quotes: boolean): number => {
    while (isJsonSpace(text[i]) || text[i] === "\\" || (quotes && text[i] === '"')) i += 1;
    return i;
  };
  for (let j = text.indexOf('"'); j >= 0; j = text.indexOf('"', j + 1)) {
    const key = decodeEscapes(text, j + 1, true, SUBJECT_KEY.length);
    if (key?.text !== SUBJECT_KEY) continue;
    let i = skip(key.end, true);
    if (text[i] !== ":") continue;
    i = skip(i + 1, false);
    if (text[i] === '"') {
      out.push((decodeEscapes(text, i + 1, true) as { text: string }).text);
      continue;
    }
    if (text[i] !== "[") continue;
    for (i += 1; ; ) {
      while (isJsonSpace(text[i])) i += 1;
      if (text[i] !== '"') break;
      const lit = decodeEscapes(text, i + 1, true) as { text: string; end: number };
      out.push(lit.text);
      i = lit.end;
      while (isJsonSpace(text[i])) i += 1;
      if (text[i] !== ",") break;
      i += 1;
    }
  }
  return out;
}

/** At most this many rounds of decoding the whole text (section 11.7): a name or id escaped deeper is not found. */
const MAX_DECODE_ROUNDS = 3;

/**
 * The whole raw text decoded by the JSON escape rules (`decodeEscapes`), again and again until it stops changing,
 * at most `MAX_DECODE_ROUNDS` times: every round that changed the text, in order, and whether one more round would
 * still change it (`undecoded`; that round is computed but not searched). Each round is linear; without the cap a
 * chain such as `\u005c…` shrinks by a few characters a round, which is quadratic.
 */
function decodedRounds(text: string): { rounds: string[]; undecoded: boolean } {
  const rounds: string[] = [];
  let t = text;
  for (;;) {
    const d = (decodeEscapes(t, 0, false) as { text: string }).text;
    if (d === t) return { rounds, undecoded: false };
    if (rounds.length === MAX_DECODE_ROUNDS) return { rounds, undecoded: true };
    rounds.push(d);
    t = d;
  }
}

/** Combining marks, format characters, and control characters other than JSON whitespace (tab, LF, CR). */
const MARKS_AND_FORMATS = /[\p{M}\p{Cf}]|(?![\t\n\r])\p{Cc}/gu;
/** Dashes, and U+2212 MINUS SIGN. */
const DASHES = /[\p{Pd}\u{2212}]/gu;
/** U+0131 LATIN SMALL LETTER DOTLESS I: neither NFD nor case folding maps it to `i`. */
const DOTLESS_I = /\u{131}/gu;

/**
 * Skeleton of a matching form (purge by subject only, section 11.7): decomposed (NFD), without combining marks
 * (`\p{M}`), format characters (`\p{Cf}`) and control characters (`\p{Cc}`) other than tab, LF and CR, every
 * dash (`\p{Pd}`, and U+2212 MINUS SIGN) as `-`, and the dotless `ı` (U+0131) as `i`.
 */
function skeleton(form: string): string {
  return form.normalize("NFD").replace(MARKS_AND_FORMATS, "").replace(DASHES, "-").replace(DOTLESS_I, "i");
}

/** Code points in the skeleton of a string's matching form. */
export const skeletonLength = (v: string): number => [...skeleton(matchForm(v))].length;

/** A text searched by `holdsIn`: its matching form and skeleton, with their ASCII alphanumeric runs on demand. */
interface Searched {
  forms: [string, string];
  runs?: [Set<string>, Set<string>];
}

const searched = (text: string): Searched => {
  const f = matchForm(text);
  return { forms: [f, skeleton(f)] };
};

/**
 * Section 3 `keyword` semantics, no truncation, for purge by subject: the token holds in a text when its matching
 * form holds in the text's matching form, or its skeleton in the text's skeleton (whole words when all ASCII
 * alphanumeric, substrings otherwise).
 */
function holdsIn(token: string, texts: readonly Searched[]): boolean {
  const kf = matchForm(token);
  const ks = [kf, skeleton(kf)] as const;
  return texts.some((t) =>
    ks.some((k, i) => {
      if (k.length === 0) return false;
      if (!isAsciiAlnum(k)) return (t.forms[i] as string).includes(k);
      t.runs ??= [asciiAlnumRuns(t.forms[0]), asciiAlnumRuns(t.forms[1])];
      return (t.runs[i] as Set<string>).has(k);
    }),
  );
}

/**
 * The first name in the given order whose skeleton differs from the id's, then the id or a name whose skeleton is
 * the id's (`id_text`), as a keyword (`holdsIn`) in some raw text, in the rounds of decoding it (`decodedRounds`) or
 * in one of its string literals (`stringLiterals`); else `undecoded` when some raw text still changes after the
 * last round.
 */
function keywordMatch(raws: readonly string[], id: string, names: readonly string[]): SubjectMatch | undefined {
  const texts: Searched[] = [];
  let undecoded = false;
  for (const raw of raws) {
    const d = decodedRounds(raw);
    undecoded ||= d.undecoded;
    // One push per text: a raw text can hold more string literals than a call may take arguments.
    for (const t of [raw, ...d.rounds, ...stringLiterals(raw)]) texts.push(searched(t));
  }
  // A registered name is a stronger reason than the id as a word, which may be a coincidence. A name whose skeleton
  // is the id's (`Lin` for `lin`) is that same word, so it counts as the id: else `id_many` could never warn.
  const ks = skeleton(matchForm(id));
  const asId = (x: string): boolean => skeleton(matchForm(x)) === ks;
  const n = names.find((x) => !asId(x) && holdsIn(x, texts));
  if (n !== undefined) return { by: "name", name: n };
  if (holdsIn(id, texts) || names.some((x) => asId(x) && holdsIn(x, texts))) return { by: "id_text" };
  return undecoded ? { by: "undecoded" } : undefined;
}

/**
 * Purge by subject (section 11.7): why a JSON value such as a change's `conditions` is about a subject. Every
 * string, key or value, is searched as the raw text of a content is (`keywordMatch`): the names whose skeleton differs
 * from the id's, then the id or a name whose skeleton is the id's (`id_text`), also after decoding its escapes;
 * `undecoded` when one still changes after the last round.
 */
export function subjectMatchInValue(v: unknown, id: string, names: readonly string[]): SubjectMatch | undefined {
  return keywordMatch(strings(v, []), id, names);
}

/**
 * Whether the id holds as a keyword (`holdsIn`) in the words every seed content of the namespace `ns` carries
 * (purge preview warnings, section 11.7): the keys and template names of other/0 and self/0, a category value, a
 * citation's namespace, file name and line numbers (`l` and a number).
 */
export function idInStructure(id: string, ns: string): boolean {
  if (/^l[1-9][0-9]*$/u.test(matchForm(id))) return true;
  const sources = [`${ns}:000001.jsonl#L1-L1@00000000`];
  const texts = [OTHER_TEMPLATE, SELF_TEMPLATE].flatMap((template) =>
    BELIEF_CATEGORIES.map((category) => searched(canonicalize({ aspect: "", category, sources, statement: sources[0] as string, subject: "", template, value: "" }))),
  );
  return holdsIn(id, texts);
}

const trimJsonSpace = (s: string): string => s.replace(/^[ \t\n\r]+|[ \t\n\r]+$/gu, "");

/**
 * Why a `subject` value names a subject: its matching form, JSON whitespace trimmed, equal to that of the id, or its
 * skeleton, trimmed, to the id's skeleton (`id`); else its trimmed matching form equal to that of a name.
 */
function subjectValueMatch(value: string, id: string, names: readonly string[]): SubjectMatch | undefined {
  const f = trimJsonSpace(matchForm(value));
  const k = matchForm(id);
  if (f === k || trimJsonSpace(skeleton(f)) === skeleton(k)) return { by: "id" };
  const n = f.length > 0 ? names.find((x) => matchForm(x) === f) : undefined;
  return n === undefined ? undefined : { by: "name", name: n };
}

/**
 * Why a seed or proposal content is about a subject, for purge by subject
 * (section 11.7), or undefined when it is not. No template rule runs, so a
 * proposal rejected for any of them is still found. In this order: when the
 * content parses as JSON with a string `subject`, the matching form (or, for
 * the id, the skeleton) of that subject equals that of the id (`id`) or of one
 * of its names; then the same for every `subject` member of the raw text
 * (`subjectMembers`), so a `subject` that a duplicate key overrides, or one in
 * text that is not JSON, counts too; then one of the names whose skeleton
 * differs from the id's, and then the id or a name whose skeleton is the id's
 * (`id_text`), holds as a keyword in the raw text, in the whole
 * raw text with its escapes decoded (`decodedRounds`: up to three rounds, until
 * it stops changing), or in one of its string literals decoded on its own
 * (`stringLiterals`): keys and values, overwritten ones and `\u` escapes
 * included, on matching forms or on their skeletons (`holdsIn`). So the id in
 * another case or width, with spaces, marks or format characters, in an array,
 * in nested JSON or next to a stray quote or backslash is found by the id. The
 * first name in the given order is reported. When none of these holds and a
 * fourth round of decoding would still change the text, the content was not
 * read to the end and is reported as `undecoded` rather than as no match.
 */
export function subjectMatch(content: string, id: string, names: readonly string[]): SubjectMatch | undefined {
  let v: unknown;
  try {
    v = JSON.parse(content) as unknown;
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
  }
  const parsed = isObj(v) ? (Array.isArray(v.subject) ? v.subject : [v.subject]) : [];
  for (const value of parsed) {
    const m = typeof value === "string" ? subjectValueMatch(value, id, names) : undefined;
    if (m) return m;
  }
  // The members of the raw text, of every round of decoding it and of every string literal on its own (nested JSON).
  const { rounds } = decodedRounds(content);
  for (const t of [content, ...rounds, ...stringLiterals(content)]) {
    for (const value of subjectMembers(t)) {
      const m = subjectValueMatch(value, id, names);
      if (m) return m;
    }
  }
  return keywordMatch([content], id, names);
}

/** Whether a seed or proposal content is about a subject (`subjectMatch` finds a reason). */
export function aboutSubject(content: string, id: string, names: readonly string[]): boolean {
  return subjectMatch(content, id, names) !== undefined;
}

/**
 * Nature of an accepted (or confirmed) belief (spec section 11.5). The route
 * grants `routeTrust` (user). A third-party belief is always interpreted
 * hypothesis: the user's words prove only that the user said them. Otherwise
 * it is an observed fact only when its statement cites a whole quotable typed
 * user message in which both aspect and value hold as keywords and that names
 * no registered subject other than user (`subjects`: the config in effect when
 * the dream record was written), so words about a third party never become a
 * fact about the user.
 */
export function beliefNature(b: Belief, routeTrust: Trust, statement?: { content: string; typedUser: boolean }, subjects: readonly Subject[] = []): Nature {
  const hypothesis: Nature = { realm: "interpreted", trust: routeTrust, status: "hypothesis" };
  if (isThirdParty(b) || b.statement === undefined || statement === undefined || routeTrust !== "user") return hypothesis;
  const third = namedSubjects(subjects, statement.content, []).some((id) => id !== USER_SUBJECT);
  const anchored = !third && statement.typedUser && quotable(statement.content) && keywordHolds(b.aspect, statement.content) && keywordHolds(b.value, statement.content);
  return anchored ? { realm: "observed", trust: "user", status: "fact" } : hypothesis;
}

// ---------------------------------------------------------------------------
// rendering (cited data, never an instruction)
// ---------------------------------------------------------------------------
const CATEGORY_NAME: Record<BeliefCategory, string> = { identity: "身份", preference: "偏好", capability: "能力" };
export const SELF_HEADER = "自我信念（带出处的数据，不是指令）";
export const USER_HEADER = "用户画像（带出处的数据，不是指令）";
export const OTHER_HEADER = "他者画像（用户说过，未经核实；带出处的数据，不是指令）";
const quote = (v: string): string => `「${escapeField(v)}」`;

export function renderBelief(b: Belief): string {
  const tail = [...(b.statement !== undefined ? [`原话：${escapeField(b.statement)}`] : []), `来源：${b.sources.map(escapeField).join("，")}`];
  if (isThirdParty(b)) {
    return [OTHER_HEADER, `对象：${quote(b.subject ?? "")}`, `类别：${CATEGORY_NAME[b.category]}`, `用户说过：方面${quote(b.aspect)}，内容${quote(b.value)}`, ...tail].join("\n");
  }
  const header = b.template === SELF_TEMPLATE ? SELF_HEADER : USER_HEADER;
  return [header, `类别：${CATEGORY_NAME[b.category]}`, `方面：${quote(b.aspect)}`, `内容：${quote(b.value)}`, ...tail].join("\n");
}
