// What the reports share. A command leaves results.json and summary.md, with ids, labels and counts. Before they are
// written every string except the ids is scanned for the texts of the inputs; a hit is replaced and reported. The
// summaries are plain ASCII, so any character of a text in another script is a hit however short the text is.
import { knownWrong, tally } from "./data.js";
import type { Data } from "./data.js";

/** ASCII texts shorter than this ("no", "B", a first name) also occur in any report by chance and are not looked for. */
const MIN_ASCII = 8;

/** A function that replaces protected texts in a string, and whether it ever did. */
export function redactor(texts: readonly string[]): { clean: (s: string) => string; leaked: () => boolean } {
  const wanted = [...new Set(texts)].filter((t) => t.length >= MIN_ASCII || /\P{ASCII}/u.test(t));
  const seen = new Map<string, string>();
  let hit = false;
  const clean = (s: string): string => {
    const known = seen.get(s);
    if (known !== undefined) return known;
    let c = s;
    for (const t of wanted) if (c.includes(t)) c = c.split(t).join("[redacted]");
    if (c !== s) hit = true;
    seen.set(s, c);
    return c;
  };
  return { clean, leaked: () => hit };
}

/** `value` as JSON with every string but the ids cleaned. */
export const cleanJson = (value: unknown, clean: (s: string) => string): string => `${JSON.stringify(value, (k, v: unknown) => (typeof v === "string" && k !== "id" ? clean(v) : v), 1)}\n`;

/** Counts of the inputs; no text. */
export function describeInputs(data: Data) {
  const main = data.questions.filter((q) => q.set === "main");
  return {
    digest: data.digest,
    corpus_records: data.corpus.length,
    units: new Set(data.corpus.map((r) => r.unit)).size,
    questions: main.length,
    regression: data.questions.length - main.length,
    kinds: tally(data.questions, (q) => q.kind),
    modalities: tally(data.questions, (q) => q.modality),
    stabilities: tally(main, (q) => q.stability),
    /** The answer lacks a field its kind needs: never asked. */
    unscorable: tally(data.questions.filter((q) => q.fields.length === 0), (q) => q.kind),
    /** Wrong answers listed with the questions, and those that hold no readable wrong value of a scored field: they are never counted as repeated. */
    known_errors: { listed: data.questions.reduce((n, q) => n + q.drifted.length, 0), unreadable: data.questions.reduce((n, q) => n + q.drifted.filter((x) => Object.keys(knownWrong(q, x, data.known)).length === 0).length, 0) },
    /** No `gold` and no evidence match: not in the recall measurement. */
    unlinked: tally(data.questions.filter((q) => q.links.length === 0), (q) => q.kind),
  };
}

export const pct = (x: number | null): string => (x === null ? "-" : `${(100 * x).toFixed(1)}%`);
export const counts = (m: Record<string, number>): string => Object.entries(m).map(([k, n]) => `${k} ${n}`).join(", ") || "none";
export const table = (head: string[], rows: (string | number)[][]): string[] => [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.join(" | ")} |`), ""];

export function inputLines(data: Data): string[] {
  const d = describeInputs(data);
  return [`Inputs: ${d.corpus_records} corpus records in ${d.units} units; ${d.questions} questions (${counts(d.stabilities)}) and ${d.regression} regression questions. By kind: ${counts(d.kinds)}. Not scorable: ${counts(d.unscorable)}. Without a link to a corpus record: ${counts(d.unlinked)}. Known wrong answers: ${d.known_errors.listed} listed, ${d.known_errors.unreadable} of them not readable as a wrong value of a scored field and never counted as repeated.`, ""];
}
