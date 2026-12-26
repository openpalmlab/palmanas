// Scoring of one answer, field by field, and the statistics over the scored rows. No I/O and no model call: a value
// only a reader can judge comes back as "judge" and the harness asks the judge. Rules and rationale: ./README.md.

export type Label = "correct" | "drifted" | "missing" | "invented";
/** `failed`: no usable answer (call failed, output not JSON); `unjudged`: the judge gave none. Both are left out of every rate. */
export type RowLabel = Label | "failed" | "unjudged";
export type Field = "speaker" | "listener" | "location" | "order" | "line" | "nature" | "answer";

export interface Gold {
  speaker?: string;
  listener?: string;
  location?: { chapter: string; page: number };
  order?: string[];
  line?: string;
  nature?: string;
  answer?: string;
}

/** What scoring knows besides the question: the person ids and the corpus lines. */
export interface Known {
  /** The id of a known person's name; undefined for a name no alias, corpus record or gold answer has. */
  person: (name: string) => string | undefined;
  lines: readonly string[];
}

export interface Verdict {
  label: Label | "judge";
  /** location: right chapter, one page off. */
  near?: boolean;
  /** order: Kendall's tau over the items both orders hold (two or more). */
  tau?: number;
  /** line: character error rate against the gold line. */
  cer?: number;
}

/** Up to this character error rate a line that is not identical goes to the judge; above it, words have changed. */
export const NEAR_CER = 0.15;
/** A wrong line within the first rate of the gold line, or the second of any corpus line, drifted; beyond both it is invented. */
export const DISTORTED_CER = 0.5;
export const OTHER_LINE_CER = 0.3;

const DASHES = /[\u2010-\u2015\u2212]/gu;
/** What stands between two numbers, without white space and with one kind of dash; a space when there was only white space. */
const separator = (s: string): string => s.replace(/[\s\p{C}]/gu, "").replace(DASHES, "-") || (/\s/u.test(s) ? " " : "");

/**
 * NFKC (full and half width become one), lower case, no punctuation, symbols or white space, except between two
 * digits, where they are part of the value: 1.5 is not 15 and 1-11 is not 11-1.
 */
export const normalize = (s: string): string =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}\p{Z}\p{C}]+/gu, (run, at: number, all: string) => (/\p{N}$/u.test(all.slice(0, at)) && /^\p{N}/u.test(all.slice(at + run.length)) ? separator(run) : ""));

/** A pause between two numbers: list marks, sentence ends, dots of omission or white space ("3! 2! 1!", "5、6"). */
const PAUSE = /^(?:[、,;!?。]|\.{2,}| )+$/u;
/** What may also group the digits of one number, before exactly three digits: 10,000 or 10 000 or 10.000. */
const GROUPING = /^[,. ]$/;

/**
 * Two quoted lines, by what stands between their digits; the rest compares as `normalize` does. "same": equal, or
 * with other pauses at the same places. "unsure": the same digits, but whether they are the same numbers is for a
 * reader: 10,000 and 10000, 3! 2! 1! and 321, 5-6 and 5、6. "different": other words, or digits put together
 * otherwise: 1.5 and 15, 1-11 and 11-1.
 */
export function sameLine(a: string, b: string): "same" | "unsure" | "different" {
  const split = (s: string) => {
    const chars: string[] = [];
    const marks = new Map<number, string>();
    for (const part of normalize(s).match(/[\p{P}\p{S}\p{Z}\p{C}]+|./gsu) ?? []) {
      if (/^[\p{P}\p{S}\p{Z}\p{C}]/u.test(part)) marks.set(chars.length, part);
      else chars.push(part);
    }
    const between = new Map<number, { mark: string; loose: boolean }>();
    for (const [at, mark] of marks) {
      let end = at + 1;
      while (/^\p{N}$/u.test(chars[end] ?? "") && !marks.has(end)) end++;
      const group = GROUPING.test(mark) && end - at === 3;
      between.set(at, { mark: !group && PAUSE.test(mark) ? "pause" : mark, loose: group || PAUSE.test(mark) });
    }
    return { text: chars.join(""), chars, between };
  };
  const [x, y] = [split(a), split(b)];
  if (x.text !== y.text) return "different";
  let result: "same" | "unsure" = "same";
  // Within one run of digits: a place only the first line parts, and a place only the second one does.
  let [onlyX, onlyY] = [false, false];
  for (let i = 1; i < x.chars.length; i++) {
    if (!/\p{N}/u.test(x.chars[i] as string)) [onlyX, onlyY] = [false, false];
    const [p, q] = [x.between.get(i), y.between.get(i)];
    if (p?.mark === q?.mark) continue;
    if ((p ?? q)?.loose === false && (p === undefined || q === undefined)) return "different";
    onlyX ||= q === undefined;
    onlyY ||= p === undefined;
    if (onlyX && onlyY) return "different";
    result = "unsure";
  }
  return result;
}

const HEDGE_HEAD = /^(?:(?:maybe|perhaps|possibly|probably|likely)\b|(?:可能|也许|大概|或许|应该|似乎|好像)就?是?)[\s:,，：]*/iu;
const HEDGE_TAIL = /[\s(（]*(?:\b(?:maybe|perhaps|possibly|probably)\b|[?？])[)）\s.]*$/iu;
/** "Maybe X" gives the value X. */
export const unhedge = (s: string): string => s.trim().replace(HEDGE_HEAD, "").replace(HEDGE_TAIL, "");

const NOTHING = new Set(["", "unknown", "notstated", "notknown", "notmentioned", "none", "null", "na", "未知", "不知道", "不确定", "无法确定", "未提及", "没有提到"]);

/** A field as text, or null when there is none or it says that nothing is known. */
export function stated(v: unknown): string | null {
  return (typeof v === "string" || typeof v === "number") && !NOTHING.has(normalize(String(v))) ? String(v) : null;
}

/** `stated` without its hedge; null when nothing else is left. Never for a quoted line: there the words are the value. */
export function given(v: unknown): string | null {
  const s = stated(v);
  return s === null ? null : stated(unhedge(s));
}

/** The value as it stands, then without its hedge: a name or an answer may itself begin with such a word. */
const readings = (v: unknown): string[] => [stated(v), given(v)].filter((s) => s !== null);

/** The person a field names. */
export function personOf(v: unknown, known: Known): string | undefined {
  return readings(v).map(known.person).find((p) => p !== undefined);
}

const BARE_PAGE = /^[\s#(]*(\d+)(?:\.(?:jpe?g|png|webp|gif|bmp|avif|tiff?))?[\s.)]*$/;
/** A number marked as a page: img_045, page 45, page no. 45, p45, or 45 before the Chinese word for page or picture. */
const MARKED_PAGE = /(?<!\p{L})(?:img|image|pages?|pg|p)(?:[\s.]*(?:number|num|no)(?!\p{L}))?[\s._#:-]*(\d+)|(\d+)\s*[页頁张張]/gu;
const TILE = /^_\d+|(?<!\p{L})t(?:ile)?[\s._#:-]*\d+/gu;
/** How many pages there are, which is not the page: "of 40", "(of 40)", "共40页". */
const TOTAL = /[\s,(]*(?:(?<!\p{L})of\s*\d+(?![\d.]*\d|\s*-)|共\s*\d+\s*[页頁张張])\s*\)?/gu;
/** A tile after a bare number: "12 (tile 3)", "12, t3". */
const TILE_AFTER = /^([\s#(]*\d+)[\s,]*(?:\(\s*t(?:ile)?[\s._#:-]*\d+\s*\)|(?<=[\s,])t(?:ile)?[\s._#:-]*\d+)\s*$/;

/**
 * The page number of an image or page reference: a bare number (`12`, `"012"`, `012.jpg`), or the number marked as
 * one (`img_045.jpg`, `page_0123`, `page no. 12`, `123 img_045 tile 01`). A tile may follow (`img_012_03`, `p02_t01`,
 * `12 (tile 3)`), and so may the number of pages (`page 12 of 40`). Null for anything else, such as several numbers
 * without a marker, two pages or a range: never a guess.
 */
export function pageOf(v: unknown): number | null {
  if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0 ? v : null;
  if (typeof v !== "string") return null;
  const s = v.normalize("NFKC").toLowerCase().replace(DASHES, "-").replace(TOTAL, " ");
  const bare = BARE_PAGE.exec(s.replace(TILE_AFTER, "$1"));
  if (bare !== null) return Number(bare[1]);
  const marked = [...s.matchAll(MARKED_PAGE)];
  const m = marked[0];
  if (m === undefined || marked.length > 1) return null;
  if (/\d/.test(s.slice(m.index + m[0].length).replace(TILE, ""))) return null;
  // "12-13" before the word for page: the marker is on the last of several.
  if (m[2] !== undefined && /\d\s*[^\p{L}\p{N}\s]+\s*$/u.test(s.slice(0, m.index))) return null;
  return Number(m[1] ?? m[2]);
}

/**
 * Words around a number that only say "chapter", and the "unit" the memory items put before the name. Any other word
 * (extra, part, 番外) names another chapter.
 */
const CHAPTER_WORDS = /(?<!\p{L})(?:(?:chapter|chap|ch|episode|ep|unit|number|no)[^\p{L}<]*)+(?=<)|^\s*unit\s+(?=\S)|第[^\p{L}<]*(?=<)|(?<=>)[^\p{L}<]*[话話章集回节節]/gu;

/**
 * A chapter as its words and its numbers in order, without the words that only say "chapter": the numbers with what
 * separates them, leading zeros dropped. `7b` is a number of its own.
 */
function chapterKey(s: string): string {
  const t = s.normalize("NFKC").toLowerCase().replace(DASHES, "-").replace(/[<>]/g, " ");
  const all = t.replace(/\d+(?:[a-z](?![a-z]))?(?:[^\p{L}\p{N}]+\d+(?:[a-z](?![a-z]))?)*/gu, (run) => {
    const n = run.replace(/\d+/g, (x) => x.replace(/^0+(?=\d)/, "")).replace(/[^\p{L}\p{N}]+/gu, separator);
    return `<${n}>`;
  });
  return all.replace(CHAPTER_WORDS, "").split(/(<[^>]*>)/).map((p, i) => (i % 2 === 1 ? p : normalize(p))).join("");
}

/**
 * The same words and numbers ("7" and "chapter 007", "1-11" and "第1-11话"; not "7" and "extra 7"). Separators
 * count: 1-11 is neither 11-1 nor 1.11 nor 111.
 */
export function sameChapter(a: string, b: string): boolean {
  const [x, y] = [chapterKey(a), chapterKey(b)];
  return x === y && (x !== "" || a === b);
}

/** Edit distance over code points divided by the reference's length, both normalized. */
export function cer(reference: string, hypothesis: string): number {
  const r = Array.from(normalize(reference));
  const h = Array.from(normalize(hypothesis));
  let row = Array.from({ length: h.length + 1 }, (_, j) => j);
  r.forEach((c, i) => {
    const next = [i + 1];
    h.forEach((d, j) => next.push(Math.min((row[j + 1] as number) + 1, (next[j] as number) + 1, (row[j] as number) + (c === d ? 0 : 1))));
    row = next;
  });
  return (row[h.length] as number) / Math.max(1, r.length);
}

/** Kendall's tau of two orders over the items both hold; undefined below two. */
export function kendall(gold: readonly string[], order: readonly string[]): number | undefined {
  const at = order.filter((x) => gold.includes(x)).map((x) => gold.indexOf(x));
  let sum = 0;
  for (let i = 0; i < at.length; i++) for (let j = i + 1; j < at.length; j++) sum += Math.sign((at[j] as number) - (at[i] as number));
  return at.length < 2 ? undefined : sum / ((at.length * (at.length - 1)) / 2);
}

/** Item labels of an order given as a list or as text ("B, C, A", "BCA"), repeats kept; null when there is none. */
export function orderOf(v: unknown): string[] | null {
  const text = typeof v === "string" ? given(v) : null;
  const list: unknown[] = Array.isArray(v) ? v : text === null ? [] : /[^\p{L}\p{N}]/u.test(text) ? text.split(/[^\p{L}\p{N}]+/u) : Array.from(text);
  const items = list.map((x) => normalize(String(x ?? ""))).filter((x) => x !== "");
  return items.length === 0 || (items.length === 1 && NOTHING.has(items[0] as string)) ? null : items;
}

/** One field of one answer. `raw` is the model's answer object; `location` reads its `chapter` and `page`. */
export function scoreField(field: Field, gold: Gold, raw: Readonly<Record<string, unknown>>, known: Known): Verdict {
  if (field === "location") {
    const g = gold.location as { chapter: string; page: number };
    const chapter = given(raw.chapter);
    const page = pageOf(typeof raw.page === "string" ? given(raw.page) : raw.page);
    if (readings(raw.chapter).some((c) => sameChapter(g.chapter, c))) {
      if (page === null) return { label: "missing" };
    } else if (chapter !== null) return { label: "drifted" };
    if (chapter === null || page === null) return { label: "missing" };
    return page === g.page ? { label: "correct" } : { label: "drifted", near: Math.abs(page - g.page) === 1 };
  }
  if (field === "order") {
    const g = orderOf(gold.order) as string[];
    const o = orderOf(raw.order);
    if (o === null) return { label: "missing" };
    const distinct = [...new Set(o)];
    const t = kendall(g, distinct);
    const tau = t === undefined ? {} : { tau: t };
    if (o.some((x) => !g.includes(x))) return { label: "invented", ...tau };
    // An item named twice stands in two places: not the order asked for, whatever the first mentions say.
    if ((t !== undefined && t < 1) || distinct.length < o.length) return { label: "drifted", ...tau };
    // Items left out but none in the wrong place: an omission, not a wrong order.
    return { label: o.length === g.length ? "correct" : "missing", ...tau };
  }
  const g = gold[field] as string;
  if (field === "line") {
    const said = typeof raw.line === "string" || typeof raw.line === "number" ? String(raw.line) : "";
    // The words as they are: a line may begin with "maybe" or be "I don't know". Only then, whether nothing was given.
    const same = sameLine(g, said);
    if (same === "same" && said !== "") return { label: "correct", cer: 0 };
    if (stated(said) === null) return { label: "missing" };
    const c = cer(g, said);
    if (same === "unsure" || c <= NEAR_CER) return { label: "judge", cer: c };
    const real = c <= DISTORTED_CER || known.lines.some((l) => cer(l, said) <= OTHER_LINE_CER);
    return { label: real ? "drifted" : "invented", cer: c };
  }
  if (field === "speaker" || field === "listener") {
    const p = personOf(raw[field], known);
    if (p !== undefined) return { label: p === known.person(g) ? "correct" : "drifted" };
    // Not a name anyone has: it may be a fair description of an unnamed person, which only a reader can tell.
    return { label: given(raw[field]) === null ? "missing" : "judge" };
  }
  if (readings(raw[field]).some((v) => normalize(v) === normalize(g))) return { label: "correct" };
  if (given(raw[field]) === null) return { label: "missing" };
  return { label: field === "nature" ? "drifted" : "judge" };
}

/** Speaker and listener exchanged: each given as the other's gold person. */
export function isSwapped(gold: Gold, raw: Readonly<Record<string, unknown>>, known: Known): boolean {
  if (gold.speaker === undefined || gold.listener === undefined) return false;
  const [s, l] = [personOf(raw.speaker, known), personOf(raw.listener, known)];
  const [gs, gl] = [known.person(gold.speaker), known.person(gold.listener)];
  return s !== undefined && l !== undefined && gs !== gl && s === gl && l === gs;
}

export interface Row {
  id: string;
  set: "main" | "regression";
  stability: "volatile" | "control";
  kind: string;
  /** Index of the question's unit, the unit of resampling. */
  cluster: number;
  round: number;
  arm: string;
  field: Field;
  label: RowLabel;
  judged?: boolean;
  swapped?: boolean;
  near?: boolean;
  tau?: number;
  cer?: number;
  /** Regression set: the value is one of the wrong answers seen before. */
  known_error?: boolean;
}

/** A value was given and it is not the source's. */
export const isWrong = (r: Row): boolean => r.label === "drifted" || r.label === "invented";
const gave = (r: Row): boolean => r.label === "correct" || isWrong(r);

export const REPLICATES = 2000;

/** 95% percentile interval of sum(num) / sum(den), resampling whole units; null below two units. Same seed, same interval. */
export function bootstrap(points: readonly { cluster: number; num: number; den: number }[], seed: number): [number, number] | null {
  const units = new Map<number, [number, number]>();
  for (const p of points) {
    const u = units.get(p.cluster) ?? [0, 0];
    units.set(p.cluster, [u[0] + p.num, u[1] + p.den]);
  }
  const us = [...units.values()];
  if (us.length < 2) return null;
  let a = seed >>> 0;
  // mulberry32
  const random = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const rates = Array.from({ length: REPLICATES }, () => {
    let [num, den] = [0, 0];
    for (let j = 0; j < us.length; j++) {
      const u = us[Math.floor(random() * us.length)] as [number, number];
      num += u[0];
      den += u[1];
    }
    return num / den;
  }).sort((x, y) => x - y);
  return [rates[Math.floor(0.025 * REPLICATES)] as number, rates[Math.ceil(0.975 * REPLICATES) - 1] as number];
}

const mean = (xs: readonly number[]): number | null => (xs.length === 0 ? null : xs.reduce((s, x) => s + x, 0) / xs.length);

/** Counts over some rows (one arm, one field), and the wrong rate among the values given. */
export function summarize(rows: readonly Row[], seed: number) {
  const n = (f: (r: Row) => boolean) => rows.filter(f).length;
  const values = rows.filter(gave);
  return {
    scored: n((r) => r.label !== "failed" && r.label !== "unjudged"),
    excluded: n((r) => r.label === "failed" || r.label === "unjudged"),
    correct: n((r) => r.label === "correct"),
    drifted: n((r) => r.label === "drifted"),
    /** Of the drifted: speaker and listener exchanged. */
    swapped: n((r) => r.swapped === true),
    /** Of the drifted: location one page off. */
    near: n((r) => r.near === true),
    invented: n((r) => r.label === "invented"),
    missing: n((r) => r.label === "missing"),
    known_error: n((r) => r.known_error === true),
    given: values.length,
    wrong_rate: mean(values.map((r) => (isWrong(r) ? 1 : 0))),
    ci: bootstrap(values.map((r) => ({ cluster: r.cluster, num: isWrong(r) ? 1 : 0, den: 1 })), seed),
    tau: mean(rows.flatMap((r) => r.tau ?? [])),
    cer: mean(rows.flatMap((r) => r.cer ?? [])),
  };
}

/** Arm `a` against arm `b` where both gave a value; `diff` = wrong rate of a minus that of b. */
export function paired(a: readonly Row[], b: readonly Row[], seed: number) {
  const key = (r: Row) => `${r.set} ${r.id} ${r.field}`;
  const other = new Map(b.filter(gave).map((r) => [key(r), r]));
  const pairs = a.filter(gave).flatMap((r) => {
    const o = other.get(key(r));
    return o === undefined ? [] : [{ cluster: r.cluster, den: 1, num: Number(isWrong(r)) - Number(isWrong(o)) }];
  });
  return {
    both: pairs.length,
    only_a_wrong: pairs.filter((p) => p.num > 0).length,
    only_b_wrong: pairs.filter((p) => p.num < 0).length,
    diff: mean(pairs.map((p) => p.num)),
    ci: bootstrap(pairs, seed),
  };
}
