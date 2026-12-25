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

/** NFKC (full and half width become one), lower case, no punctuation, symbols or white space. */
export const normalize = (s: string): string => s.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\p{Z}\p{C}]/gu, "");

const HEDGE_HEAD = /^(?:(?:maybe|perhaps|possibly|probably|likely)\b|(?:可能|也许|大概|或许|应该|似乎|好像)就?是?)[\s:,，：]*/iu;
const HEDGE_TAIL = /[\s(（]*(?:\b(?:maybe|perhaps|possibly|probably)\b|[?？])[)）\s.]*$/iu;
/** "Maybe X" gives the value X. */
export const unhedge = (s: string): string => s.trim().replace(HEDGE_HEAD, "").replace(HEDGE_TAIL, "");

const NOTHING = new Set(["", "unknown", "notstated", "notknown", "notmentioned", "none", "null", "na", "未知", "不知道", "不确定", "无法确定", "未提及", "没有提到"]);

/** A model's field as text without its hedge, or null when it gave no value. */
export function given(v: unknown): string | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const s = unhedge(String(v));
  return NOTHING.has(normalize(s)) ? null : s;
}

/** The first run of digits: the page of `12`, `"012"` and `img_012_03` is 12. */
export function pageOf(v: unknown): number | null {
  const d = typeof v === "number" || typeof v === "string" ? /\d+/.exec(String(v).normalize("NFKC")) : null;
  return d === null ? null : Number(d[0]);
}

/** Same text, or the same number when one side is only a number and the other holds exactly one ("7" and "chapter 007"). */
export function sameChapter(a: string, b: string): boolean {
  if (normalize(a) === normalize(b)) return true;
  const nums = [a, b].map((s) => s.normalize("NFKC").match(/\d+/g) ?? []);
  const bare = [a, b].some((s) => /^\d+$/.test(normalize(s)));
  return bare && nums.every((n) => n.length === 1) && Number(nums[0]?.[0]) === Number(nums[1]?.[0]);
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

/** Item labels of an order given as a list or as text ("B, C, A", "BCA"); null when there is none. */
export function orderOf(v: unknown): string[] | null {
  const text = typeof v === "string" ? given(v) : null;
  const list: unknown[] = Array.isArray(v) ? v : text === null ? [] : /[^\p{L}\p{N}]/u.test(text) ? text.split(/[^\p{L}\p{N}]+/u) : Array.from(text);
  const items = [...new Set(list.map((x) => normalize(String(x))).filter((x) => x !== ""))];
  return items.length === 0 ? null : items;
}

/** One field of one answer. `raw` is the model's answer object; `location` reads its `chapter` and `page`. */
export function scoreField(field: Field, gold: Gold, raw: Readonly<Record<string, unknown>>, known: Known): Verdict {
  if (field === "location") {
    const g = gold.location as { chapter: string; page: number };
    const chapter = given(raw.chapter);
    const page = given(raw.page) === null ? null : pageOf(raw.page);
    if (chapter !== null && !sameChapter(g.chapter, chapter)) return { label: "drifted" };
    if (chapter === null || page === null) return { label: "missing" };
    return page === g.page ? { label: "correct" } : { label: "drifted", near: Math.abs(page - g.page) === 1 };
  }
  if (field === "order") {
    const g = orderOf(gold.order) as string[];
    const o = orderOf(raw.order);
    if (o === null) return { label: "missing" };
    const t = kendall(g, o);
    const tau = t === undefined ? {} : { tau: t };
    if (o.some((x) => !g.includes(x))) return { label: "invented", ...tau };
    if (t !== undefined && t < 1) return { label: "drifted", ...tau };
    // Items left out but none in the wrong place: an omission, not a wrong order.
    return { label: o.length === g.length ? "correct" : "missing", ...tau };
  }
  const value = given(raw[field]);
  const g = gold[field] as string;
  if (value === null) return { label: "missing" };
  if (field === "speaker" || field === "listener") {
    const p = known.person(value);
    // Not a name anyone has: it may be a fair description of an unnamed person, which only a reader can tell.
    return { label: p === undefined ? "judge" : p === known.person(g) ? "correct" : "drifted" };
  }
  if (field === "line") {
    const c = cer(g, value);
    if (c <= NEAR_CER) return { label: c === 0 ? "correct" : "judge", cer: c };
    const real = c <= DISTORTED_CER || known.lines.some((l) => cer(l, value) <= OTHER_LINE_CER);
    return { label: real ? "drifted" : "invented", cer: c };
  }
  if (normalize(value) === normalize(g)) return { label: "correct" };
  return { label: field === "nature" ? "drifted" : "judge" };
}

/** Speaker and listener exchanged: each given as the other's gold person. */
export function isSwapped(gold: Gold, raw: Readonly<Record<string, unknown>>, known: Known): boolean {
  if (gold.speaker === undefined || gold.listener === undefined) return false;
  const [s, l] = [given(raw.speaker), given(raw.listener)].map((v) => (v === null ? undefined : known.person(v)));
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
