// The free part: the corpus as observations in a fresh namespace, and where recall ranks the records that answer each
// question. No dream, no model, no network.
import { mkdirSync } from "node:fs";
import type { Alaya } from "../../src/alaya/index.js";
import { recall } from "../../src/index.js";
import { LogWriter } from "../../src/log/index.js";
import { codeVersionLine } from "../acceptance/version.js";
import type { CodeVersion } from "../acceptance/version.js";
import { observations, tally } from "./data.js";
import type { Data, Question } from "./data.js";
import { inputLines, pct, table } from "./report.js";

export const NS = "drift";
/** The recall context's `now`; fixed, so a recall depends on the state and the question alone. */
export const CONTEXT = { ns: NS, now: "2026-01-01T00:00:00.000Z" };
/** Sanitizing is for agents that paste prompts into a query; here it would cut an ordering question's items off. */
export const RECALL = { sanitize: false };

/** Write the corpus as observations: seq 0 is the config, record i of the corpus is seq i + 1. Goes on where an interrupted write stopped. */
export function observe(root: string, data: Data): void {
  mkdirSync(root, { recursive: true });
  const w = LogWriter.open(root, NS);
  try {
    if (w.nextSeq === 0) w.appendConfig({ verifiers: [], detectors: [], importance_threshold: 500, ruleset: 1 });
    w.appendObservations(observations(data.corpus).slice(w.nextSeq - 1));
  } finally {
    w.close();
  }
}

export interface Hit {
  id: string;
  set: Question["set"];
  kind: string;
  modality: string;
  stability: string;
  /** Rank (from 1) of each linked record found in the first 10, in link order; null when it is not there. */
  ranks: (number | null)[];
}

/** Free: where the linked records of each question come in `observed: "only"` recall. */
export async function measureRecall(alaya: Alaya, data: Data): Promise<Hit[]> {
  const seq = new Map(data.corpus.map((r, i) => [r.id, i + 1]));
  const out: Hit[] = [];
  for (const q of data.questions.filter((x) => x.links.length > 0)) {
    const r = await recall(alaya, { text: q.prompt, observed: "only", limit: 10 }, CONTEXT, RECALL);
    const found = (r.observed ?? []).map((o) => o.seq);
    out.push({ id: q.id, set: q.set, kind: q.kind, modality: q.modality, stability: q.stability, ranks: q.links.map((l) => found.indexOf(seq.get(l) as number) + 1 || null) });
  }
  return out;
}

/** R@k over the linked questions of one group: some linked record in the first k, and all of them. */
export function recallAt(hits: readonly Hit[], k: number): { any: number; all: number } {
  const inTop = (r: number | null) => r !== null && r <= k;
  return { any: hits.filter((h) => h.ranks.some(inTop)).length / hits.length, all: hits.filter((h) => h.ranks.every(inTop)).length / hits.length };
}

export function recallSummary(hits: readonly Hit[], data: Data, code: CodeVersion): string {
  const main = hits.filter((h) => h.set === "main");
  const groups: [string, readonly Hit[]][] = [["all", main]];
  for (const k of ["kind", "modality", "stability"] as const) for (const v of Object.keys(tally(main, (h) => h[k]))) groups.push([`${k}: ${v}`, main.filter((h) => h[k] === v)]);
  groups.push(["regression set", hits.filter((h) => h.set === "regression")]);
  const rows = groups.filter(([, hs]) => hs.length > 0).map(([name, hs]) => [name, hs.length, ...[5, 10].flatMap((k) => [pct(recallAt(hs, k).any), pct(recallAt(hs, k).all)])]);
  return ["# Drift eval: recall of the raw observations", "", codeVersionLine(code), "", ...inputLines(data), "`observed: only`, BM25, no dream, no network. `any`: some linked record in the first k; `all`: every one.", "", ...table(["group", "questions", "R@5 any", "R@5 all", "R@10 any", "R@10 all"], rows)].join("\n");
}
