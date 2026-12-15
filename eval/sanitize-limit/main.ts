// How query sanitizing treats the synthetic sets in ./cases.ts (length) and ./voice-cases.ts (voice). Two parts:
// - the length study: candidate line limits of the length-only rule (before the voice signal), "keep the line when it
//   is at most SANITIZE_THRESHOLD code points (unchanged), or at most the line limit";
// - before and after: the length-only rule at the shipped limit against sanitizeQuery itself, which judges a line
//   longer than SANITIZE_TAIL by voice.
import { SANITIZE_TAIL, SANITIZE_THRESHOLD, sanitizeQuery } from "../../src/recall/sanitize.js";
import { cases } from "./cases.js";
import type { Case } from "./cases.js";
import { voiceCases } from "./voice-cases.js";

export const CANDIDATES = [250, 300, 400, 500] as const;

const len = (s: string): number => [...s].length;

/** Whether the length-only rule with line limit `limit` keeps the context before the question. */
export function keptAt(c: Case, limit: number): boolean {
  const n = len(c.text);
  return n <= SANITIZE_THRESHOLD || n <= limit;
}

/** Whether sanitizeQuery keeps any of the context before the question: anything but the question alone. */
export function keptByRule(c: Case): boolean {
  return sanitizeQuery(c.text).text !== c.question;
}

export interface Row {
  limit: number;
  /** Framing cases whose context is kept, of all framing cases. */
  framingKept: number;
  framing: number;
  /** Pasted cases whose context is kept (a leak), of all pasted cases. */
  pastedKept: number;
  pasted: number;
  /** Cases decided as labelled. */
  correct: number;
}

/** The length study: the length-only rule at each candidate limit. */
export function measure(all: readonly Case[] = cases()): Row[] {
  return CANDIDATES.map((limit) => {
    const f = all.filter((c) => c.keep);
    const p = all.filter((c) => !c.keep);
    return {
      limit,
      framingKept: f.filter((c) => keptAt(c, limit)).length,
      framing: f.length,
      pastedKept: p.filter((c) => keptAt(c, limit)).length,
      pasted: p.length,
      correct: all.filter((c) => keptAt(c, limit) === c.keep).length,
    };
  });
}

/** A one-line query ending in its question, with the text retrieval should see. */
export interface Target {
  id: string;
  text: string;
  question: string;
  want: string;
}

/** Both sets as targets: a length-set case wants its whole line when it is framing, the question when pasted. */
export function targets(): Target[] {
  return [
    ...cases().map((c) => ({ id: c.id, text: c.text, question: c.question, want: c.keep ? c.text : c.question })),
    ...voiceCases().map((c) => ({ id: c.id, text: c.text, question: c.question, want: c.want })),
  ];
}

/** The length-only rule at SANITIZE_TAIL (sanitizeQuery before the voice signal), for a one-line target. */
export function before(t: Target): string {
  return len(t.text) <= SANITIZE_TAIL ? t.text : t.question;
}

/** sanitizeQuery as shipped. */
export function after(t: Target): string {
  return sanitizeQuery(t.text).text;
}

export interface Score {
  /** Targets that should keep context before the question (positives), and how many keep some (true positives). */
  positives: number;
  truePositives: number;
  /** Targets that keep some context before the question though they should not (a pasted leak). */
  falsePositives: number;
  /** Targets whose result is exactly the wanted text. */
  exact: number;
  total: number;
}

/** "Keeps context" is the positive decision: any result other than the question alone. */
export function score(all: readonly Target[], rule: (t: Target) => string): Score {
  let positives = 0;
  let truePositives = 0;
  let falsePositives = 0;
  let exact = 0;
  for (const t of all) {
    const r = rule(t);
    const want = t.want !== t.question;
    const kept = r !== t.question;
    if (want) positives++;
    if (want && kept) truePositives++;
    if (!want && kept) falsePositives++;
    if (r === t.want) exact++;
  }
  return { positives, truePositives, falsePositives, exact, total: all.length };
}

const pct = (n: number, d: number): string => (d === 0 ? "n/a" : `${((100 * n) / d).toFixed(1)}%`);

function scoreLine(name: string, s: Score): string {
  const kept = s.truePositives + s.falsePositives;
  return `| ${name} | ${s.truePositives}/${kept} (${pct(s.truePositives, kept)}) | ${s.truePositives}/${s.positives} (${pct(s.truePositives, s.positives)}) | ${s.falsePositives}/${s.total - s.positives} | ${s.exact}/${s.total} |`;
}

const outcome = (t: Target, r: string): string => (r === t.want ? "as wanted" : r === t.question ? "question alone" : r === t.text ? "whole line" : "part of the line");

export function report(): string {
  const all = cases();
  const ts = targets();
  const sets: [string, Target[]][] = [
    ["length set", ts.slice(0, all.length)],
    ["voice set", ts.slice(all.length)],
    ["both", ts],
  ];
  const lines = [
    `length set: ${all.length} cases; lengths (code points): ${all.map((c) => `${c.id}=${len(c.text)}`).join(" ")}`,
    "",
    "Length study (the length-only rule):",
    "",
    "| limit | framing kept | pasted kept (leak) | correct |",
    "| --- | --- | --- | --- |",
    ...measure(all).map((r) => `| ${r.limit} | ${r.framingKept}/${r.framing} | ${r.pastedKept}/${r.pasted} | ${r.correct}/${all.length} |`),
    "",
    "Before (length only, 250) and after (voice on lines over 250). Positive: context kept before the question.",
    "",
    "| set, rule | precision | recall | pasted leak | exact |",
    "| --- | --- | --- | --- | --- |",
    ...sets.flatMap(([name, s]) => [scoreLine(`${name}, before`, score(s, before)), scoreLine(`${name}, after`, score(s, after))]),
    "",
    "Voice set, per case (before / after):",
    "",
    ...ts.slice(all.length).map((t) => `- ${t.id} (${len(t.text)} code points): ${outcome(t, before(t))} / ${outcome(t, after(t))}`),
    "",
    "Length set, cases whose outcome changed (before / after):",
    "",
    ...ts
      .slice(0, all.length)
      .filter((t) => before(t) !== after(t))
      .map((t) => `- ${t.id} (${len(t.text)} code points): ${outcome(t, before(t))} / ${outcome(t, after(t))}`),
  ];
  return `${lines.join("\n")}\n`;
}
