// Session-level recall, as MemPalace v3.3.0's benchmarks/longmemeval_bench.py computes it (recall_any: some gold
// session in the top k; recall_all: every gold session in the top k), with two rules of this repo's own: a question
// whose rankable sessions number k or fewer is excluded from R@k (top k would cover the whole haystack), and a
// question without gold sessions is excluded from every R@k. This is retrieval recall only: question answering
// accuracy is not measured here.
import type { Question } from "./data.js";
import { rankableSessions } from "./data.js";

export const KS = [5, 10] as const;
export type K = (typeof KS)[number];
export type MetricName = `any@${K}` | `all@${K}`;
export const METRICS: readonly MetricName[] = KS.flatMap((k) => [`any@${k}` as const, `all@${k}` as const]);

/** Why a question is not scored at some k: `saturated` (k >= rankable sessions) or `no_gold`. */
export type Excluded = "saturated" | "no_gold";

/** One line of an arm's per-question results file. */
export interface QuestionResult {
  id: string;
  type: string;
  abstention: boolean;
  /** Rankable sessions (distinct, with at least one user turn). */
  sessions: number;
  gold: string[];
  /** Distinct session ids in rank order (at most the first 50 kept). */
  ranking: string[];
  /** 1 / 0, or why the question is excluded at that k. */
  scores: Record<MetricName, number | Excluded>;
  /** Arm-specific counters (records observed, embedder sends, ...). */
  info?: Record<string, number | string>;
}

export const RANKING_KEEP = 50;

/** Distinct ids in first-seen order. */
export function dedupe(ids: Iterable<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function scoreQuestion(q: Question, ranked: readonly string[], info?: Record<string, number | string>): QuestionResult {
  const sessions = rankableSessions(q).length;
  const ranking = dedupe(ranked);
  const gold = dedupe(q.gold);
  const scores = {} as Record<MetricName, number | Excluded>;
  for (const k of KS) {
    const top = new Set(ranking.slice(0, k));
    const excluded: Excluded | null = gold.length === 0 ? "no_gold" : k >= sessions ? "saturated" : null;
    scores[`any@${k}`] = excluded ?? (gold.some((g) => top.has(g)) ? 1 : 0);
    scores[`all@${k}`] = excluded ?? (gold.every((g) => top.has(g)) ? 1 : 0);
  }
  return { id: q.id, type: q.type, abstention: q.abstention, sessions, gold, ranking: ranking.slice(0, RANKING_KEEP), scores, ...(info === undefined ? {} : { info }) };
}

export interface Cell {
  /** Questions scored at this metric. */
  n: number;
  /** Mean over the scored questions, or null when none was. */
  value: number | null;
  /** Questions excluded at this metric (saturated or without gold). */
  excluded: number;
}

export interface Group {
  name: string;
  questions: number;
  metrics: Record<MetricName, Cell>;
}

/** Groups: `all`, then each question type (sorted), then `abstention` (the `_abs` questions across types). */
export function summarize(rows: readonly QuestionResult[]): Group[] {
  const group = (name: string, rs: readonly QuestionResult[]): Group => {
    const metrics = {} as Record<MetricName, Cell>;
    for (const m of METRICS) {
      const scored = rs.map((r) => r.scores[m]).filter((v): v is number => typeof v === "number");
      metrics[m] = { n: scored.length, value: scored.length === 0 ? null : scored.reduce((a, b) => a + b, 0) / scored.length, excluded: rs.length - scored.length };
    }
    return { name, questions: rs.length, metrics };
  };
  const types = [...new Set(rows.map((r) => r.type))].sort();
  return [
    group("all", rows),
    ...types.map((t) => group(t, rows.filter((r) => r.type === t))),
    group("abstention", rows.filter((r) => r.abstention)),
  ];
}

const fmt = (c: Cell): string => (c.value === null ? "–" : c.value.toFixed(3));

/** A Markdown table of one arm's summary. */
export function renderSummary(title: string, groups: readonly Group[]): string {
  const lines = [
    `# ${title}`,
    "",
    "Retrieval recall only (session level). Question answering accuracy: not measured (未测问答准确率).",
    "",
    `| group | questions | ${METRICS.map((m) => `R@${m.split("@")[1]} ${m.split("@")[0]}`).join(" | ")} | excluded (saturated / no gold) |`,
    `| --- | --- | ${METRICS.map(() => "---").join(" | ")} | --- |`,
    ...groups.map((g) => `| ${g.name} | ${g.questions} | ${METRICS.map((m) => fmt(g.metrics[m])).join(" | ")} | ${METRICS.map((m) => g.metrics[m].excluded).join(" / ")} |`),
    "",
  ];
  return lines.join("\n");
}

/** Side-by-side table of several arms on the same split: one row per group, R@5 / R@10 any and all per arm. */
export function renderComparison(split: string, arms: readonly { arm: string; groups: readonly Group[]; questions: number }[]): string {
  const names = [...new Set(arms.flatMap((a) => a.groups.map((g) => g.name)))];
  const out = [
    `# LongMemEval S, split \`${split}\`: session recall by arm`,
    "",
    "Retrieval recall only. Question answering accuracy: not measured (未测问答准确率). Questions where k >= the number of rankable sessions are excluded from R@k.",
    "",
    `Arms: ${arms.map((a) => `${a.arm} (${a.questions} questions)`).join(", ")}`,
    "",
  ];
  for (const m of METRICS) {
    out.push(`## R@${m.split("@")[1]} recall_${m.split("@")[0]}`, "", `| group | n | ${arms.map((a) => a.arm).join(" | ")} |`, `| --- | --- | ${arms.map(() => "---").join(" | ")} |`);
    for (const name of names) {
      const cells = arms.map((a) => a.groups.find((g) => g.name === name)?.metrics[m]);
      const n = [...new Set(cells.map((c) => c?.n ?? 0))].join("/");
      out.push(`| ${name} | ${n} | ${cells.map((c) => (c === undefined ? "–" : fmt(c))).join(" | ")} |`);
    }
    out.push("");
  }
  return out.join("\n");
}
