// Query sanitizing for retrieval (spec/README.md section 3, "Query sanitizing"). Agents often paste a whole
// system prompt, instructions and history into the recall query; BM25 and the embedder then rank on that
// boilerplate and the question at its end is lost. A deterministic rule keeps the question: a query longer than
// SANITIZE_THRESHOLD code points is cut to its last question, else its last sentence, else its last
// SANITIZE_TAIL code points; a chosen question or sentence keeps the text before it on its own line when that
// line, up to the chosen sentence's end, fits in SANITIZE_TAIL code points, and on a longer line keeps the text
// from the earliest sentence in the user's own voice that no pasted-looking sentence separates from it. Only
// retrieval sees the result; activation conditions see the whole query.

/** Queries of at most this many code points are never changed. */
export const SANITIZE_THRESHOLD = 200;
/**
 * A chosen question or sentence is cut to its last this many code points; also the fallback tail. A line of at
 * most this many code points, up to the chosen sentence's end, is kept whole; a longer line is judged by voice.
 */
export const SANITIZE_TAIL = 250;

/** `none`: retrieval uses the query unchanged (short enough, or the rule kept all of it). */
export type SanitizeRule = "none" | "last_question" | "last_sentence" | "tail";

export interface Sanitized {
  text: string;
  rule: SanitizeRule;
}

/** Question marks: ASCII, full width (Chinese, Japanese), small form, Arabic. */
const QUESTION = new Set(["?", "？", "﹖", "؟"]);
/** Sentence ends that close a sentence wherever they stand: ideographic and full-width marks, line breaks. */
const HARD_END = new Set(["。", "！", "？", "｡", "﹒", "﹗", "﹖", "\n", "\r", " ", " ", "؟"]);
/** ASCII ends close a sentence only before white space or the end of the text, so 3.14, e.g. and a?b stay whole. */
const SOFT_END = new Set([".", "!", "?"]);
const WORD = /[\p{L}\p{N}]/u;
/** Line breaks: a line is the unit kept around a chosen sentence. */
const LINE_BREAK = new Set(["\n", "\r", "\u2028", "\u2029"]);

/**
 * The user speaking of themself, in the first person singular: English I, me, my, mine, myself (`I` only as a
 * capital, so "i.e." is not one); Chinese 我 (not in 我们 or an institution's 我司, 我方, 我校, ...) or 咱. The plural
 * is left out on purpose: a pasted notice, prompt or letter speaks for a shop or a team as "we", "our", 我们, 我司.
 */
const FIRST_PERSON = [/\bI\b/u, /\b(?:me|my|mine|myself)\b/iu, /我(?![们司方校院行部厂局])|咱/u];

/**
 * A sentence that reads as pasted material rather than the user talking, matched on the trimmed sentence:
 * - a prompt addressing the assistant: it casts a role or gives it orders ("You are", "You must", "Act as", 你是,
 *   扮演) or speaks of the user in the third person ("the user", 用户);
 * - rule wording at the start: Always, Never, Do not, Don't; 始终, 务必, 切勿, 禁止, 不得, 一律;
 * - quoted or structured text: a clause, section or rule number or a speaker label at the start ("Section 4.2:",
 *   "Rule 3:", "1.", 第三条, "System:"), a quote or block-quote mark at the start, code marks (backtick, braces)
 *   or a markup tag anywhere.
 */
const PASTED = [
  /^(?:you\s+(?:are|must|shall|will|should)|you're|act\s+as)\b/iu,
  /\bthe\s+user\b/iu,
  /^你(?:是(?!不是|否)|现在是|将)|扮演|用户/u,
  /^(?:always|never|do\s+not|don't)\b/iu,
  /^(?:始终|务必|切勿|禁止|不得|一律)/u,
  /^(?:section|article|clause|rule|step)\s*\d/iu,
  /^(?:\d+(?:\.\d+)*[.):：]|\u00a7|第[\d一二三四五六七八九十百千]+[条章节款项])/u,
  /^(?:system|user|assistant|human)\s*[:：]/iu,
  /^[>"\u201c'\u2018「『]/u,
  /[`{}]|<\/?[A-Za-z][^<>]*>/u,
];

/** `pasted` when the sentence reads as pasted; else `user` when it holds a first-person word; else `neutral`. */
function voice(s: string): "user" | "pasted" | "neutral" {
  if (PASTED.some((r) => r.test(s))) return "pasted";
  return FIRST_PERSON.some((r) => r.test(s)) ? "user" : "neutral";
}

/**
 * Split into sentences, each keeping its closing mark. A run of closing marks ("?!", "。。") stays with the
 * sentence before it.
 */
function sentences(cps: readonly string[]): { start: number; cps: string[] }[] {
  const out: { start: number; cps: string[] }[] = [];
  let cur: string[] = [];
  let start = 0;
  for (let i = 0; i < cps.length; i++) {
    const c = cps[i] as string;
    cur.push(c);
    const next = cps[i + 1];
    const ends = HARD_END.has(c) || (SOFT_END.has(c) && (next === undefined || /\s/u.test(next)));
    // A further closing mark right after ("??", "?!", "。。") belongs to the same sentence.
    if (ends && !(next !== undefined && (HARD_END.has(next) || SOFT_END.has(next)) && next !== "\n" && next !== "\r")) {
      out.push({ start, cps: cur });
      cur = [];
      start = i + 1;
    }
  }
  if (cur.length > 0) out.push({ start, cps: cur });
  return out;
}

/** Trim white space at both ends (code points). */
function trim(cps: readonly string[]): string[] {
  let a = 0;
  let b = cps.length;
  while (a < b && /\s/u.test(cps[a] as string)) a++;
  while (b > a && /\s/u.test(cps[b - 1] as string)) b--;
  return cps.slice(a, b);
}

/** The sentence's last closing mark, ignoring trailing white space. */
function closing(s: readonly string[]): string | undefined {
  const t = trim(s);
  for (let i = t.length - 1; i >= 0; i--) {
    const c = t[i] as string;
    if (!HARD_END.has(c) && !SOFT_END.has(c)) return undefined;
    if (QUESTION.has(c)) return c;
  }
  return undefined;
}

/**
 * The retrieval text for a query (already repaired and cut to 8192 code points). Deterministic, linear in the
 * query, never longer than it. A query of at most SANITIZE_THRESHOLD code points is returned unchanged
 * (`none`). Otherwise: the last sentence that ends with a question mark (ASCII `?`, full-width `？`, small `﹖`,
 * Arabic `؟`) and holds a letter or digit (`last_question`); else the last sentence that holds a letter or digit
 * (`last_sentence`). For either, when the chosen sentence's line, from the line's start to the sentence's end and
 * trimmed, is at most SANITIZE_TAIL code points, that whole line is taken (the text before the sentence on its line
 * included). A longer line is judged by voice, not length: the sentence is taken with the text before it on its line
 * from the earliest sentence in the user's voice (a first-person word, see FIRST_PERSON) that has no pasted-looking
 * sentence (see PASTED) between it and the chosen one; with no such sentence, the sentence alone. A chosen sentence
 * longer than SANITIZE_TAIL code points is cut to its last SANITIZE_TAIL code points instead. When no sentence holds a
 * letter or digit, the last SANITIZE_TAIL code points of the query (`tail`). Sentences end at `。！？｡﹒﹗﹖؟`, line
 * breaks, and at ASCII `.!?` followed by white space or the end. Lengths are code points, not UTF-16 units, so CJK
 * and other scripts are measured alike. A result equal to the query is reported as `none`.
 */
export function sanitizeQuery(text: string): Sanitized {
  const cps = [...text];
  if (cps.length <= SANITIZE_THRESHOLD) return { text, rule: "none" };
  const all = sentences(cps)
    .map((s) => ({ start: s.start, end: s.start + s.cps.length, cps: trim(s.cps) }))
    .filter((s) => s.cps.some((c) => WORD.test(c)));
  const tail = (s: readonly string[]): string => s.slice(Math.max(0, s.length - SANITIZE_TAIL)).join("");
  // The chosen sentence with the text before it on its line ("I read our chat about X. Can you remind me of Y?"),
  // when that fits in SANITIZE_TAIL. A pasted prompt usually sits on lines of its own and stays out. On a longer
  // line length cannot tell the user's framing from a paste (eval/sanitize-limit), so voice decides: walking back
  // from the chosen sentence, stop at the first pasted-looking sentence and keep from the earliest first-person
  // sentence passed; a line with none keeps the sentence alone.
  const pick = (i: number): string => {
    const s = all[i] as (typeof all)[number];
    let from = s.start;
    while (from > 0 && !LINE_BREAK.has(cps[from - 1] as string)) from--;
    const line = trim(cps.slice(from, s.end));
    if (line.length <= SANITIZE_TAIL) return line.join("");
    if (s.cps.length > SANITIZE_TAIL) return tail(s.cps);
    let keep = s.start;
    for (let j = i - 1; j >= 0; j--) {
      const p = all[j] as (typeof all)[number];
      if (p.start < from) break;
      const v = voice(p.cps.join(""));
      if (v === "pasted") break;
      if (v === "user") keep = p.start;
    }
    return trim(cps.slice(keep, s.end)).join("");
  };
  // A result equal to the query (one long question, say) is reported as unchanged.
  const done = (t: string, rule: SanitizeRule): Sanitized => (t === text ? { text, rule: "none" } : { text: t, rule });
  for (let i = all.length - 1; i >= 0; i--) {
    const s = all[i] as (typeof all)[number];
    if (closing(s.cps) !== undefined) return done(pick(i), "last_question");
  }
  if (all.length > 0) return done(pick(all.length - 1), "last_sentence");
  return done(tail(cps), "tail");
}
