// Entry of the LongMemEval recall eval (run by ./run.mjs, `npm run eval:lme -- <command>`). See ./README.md.
//   prepare [--from FILE]                    download (or copy FILE), verify sha256, convert to data/questions.jsonl
//   split [--write]                          check the committed split.json against the data (--write: rewrite it)
//   run --arm ARM --split tune|holdout [--limit N] [--python PATH]
//   compare --split tune|holdout             side-by-side table of the arms already run on that split
//   fusion --split tune|holdout [--limit N] [--no-sanitize] [--python PATH]   fusion rules side by side (./fusion.ts)
// Exit codes: 0 ok, 1 failure, 2 usage.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { convert, DATA_DIR, fetchRaw, LME_FILE, questionsPath, readQuestions, writeQuestions } from "./data.js";
import type { Question } from "./data.js";
import { PythonEmbedder } from "./embed.js";
import { renderComparison, renderSummary, scoreQuestion, summarize } from "./metrics.js";
import type { QuestionResult } from "./metrics.js";
import { fuseQuestion, RULES } from "./fusion.js";
import { rankQuestion } from "./palmanas.js";
import { readSplit, renderSplit, SPLIT_PATH } from "./split.js";

export const ARMS = ["palmanas-bm25", "palmanas-fused", "mempalace"] as const;
export type Arm = (typeof ARMS)[number];
const SPLITS = ["tune", "holdout"] as const;
type SplitName = (typeof SPLITS)[number];

const MEMPALACE_SCRIPT = fileURLToPath(new URL("./baselines/mempalace/mempalace_raw.py", import.meta.url));

class UsageError extends Error {}

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
}

function flags(argv: readonly string[]): Map<string, string> {
  const m = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (!a.startsWith("--")) throw new UsageError(`unexpected argument ${a}`);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) m.set(a.slice(2), "");
    else {
      m.set(a.slice(2), next);
      i++;
    }
  }
  return m;
}

function oneOf<T extends string>(v: string | undefined, allowed: readonly T[], name: string): T {
  if (v === undefined || !(allowed as readonly string[]).includes(v)) throw new UsageError(`--${name} must be one of ${allowed.join(", ")}`);
  return v as T;
}

const resultsDir = (dataDir: string) => join(dataDir, "results");
export const resultsPath = (dataDir: string, arm: Arm, split: SplitName) => join(resultsDir(dataDir), `${arm}-${split}.jsonl`);
const defaultPython = (dataDir: string) => join(dataDir, "venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");

/** The split's questions, after checking that the data's ids are exactly the committed split's. */
export function splitQuestions(qs: readonly Question[], split: SplitName, splitPath = SPLIT_PATH): Question[] {
  const s = readSplit(splitPath);
  const all = new Set([...s.tune, ...s.holdout]);
  if (all.size !== qs.length || qs.some((q) => !all.has(q.id))) throw new Error("the converted data's question ids differ from split.json");
  const want = new Set(s[split]);
  return qs.filter((q) => want.has(q.id));
}

/** Score an arm's rankings and write the per-question JSONL, the summary JSON and Markdown. */
export function writeResults(dataDir: string, arm: Arm, split: SplitName, rows: readonly QuestionResult[], seconds: number): string {
  mkdirSync(resultsDir(dataDir), { recursive: true });
  const path = resultsPath(dataDir, arm, split);
  writeFileSync(path, rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
  const groups = summarize(rows);
  writeFileSync(path.replace(/\.jsonl$/, ".summary.json"), `${JSON.stringify({ arm, split, questions: rows.length, seconds, qa_accuracy: "not measured", groups }, null, 2)}\n`);
  const md = `${renderSummary(`LongMemEval S · ${arm} · split ${split}`, groups)}\nQuestions: ${rows.length}. Wall time: ${seconds.toFixed(1)} s.\n`;
  writeFileSync(path.replace(/\.jsonl$/, ".summary.md"), md);
  return md;
}

async function runArm(arm: Arm, split: SplitName, f: Map<string, string>, dataDir: string, io: Io): Promise<void> {
  let qs = splitQuestions(readQuestions(questionsPath(dataDir)), split);
  const limit = f.get("limit");
  if (limit !== undefined) {
    const n = Number(limit);
    if (!Number.isInteger(n) || n < 1) throw new UsageError("--limit must be a positive integer");
    qs = qs.slice(0, n);
  }
  const python = f.get("python") ?? defaultPython(dataDir);
  const t0 = Date.now();
  const rows: QuestionResult[] = [];
  if (arm === "mempalace") {
    if (limit !== undefined) throw new UsageError("--limit is not supported for the mempalace arm");
    const out = join(resultsDir(dataDir), `${arm}-${split}.rankings.jsonl`);
    const r = spawnSync(python, ["-I", MEMPALACE_SCRIPT, "rank", "--questions", questionsPath(dataDir), "--split-file", SPLIT_PATH, "--split", split, "--out", out], { stdio: "inherit" });
    if (r.status !== 0) throw new Error(`mempalace_raw.py failed (${r.error?.message ?? `exit ${r.status}`})`);
    const ranked = new Map(
      readFileSync(out, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => {
          const o = JSON.parse(l) as { id: string; ranking: string[] };
          return [o.id, o.ranking] as const;
        }),
    );
    for (const q of qs) {
      const ranking = ranked.get(q.id);
      if (ranking === undefined) throw new Error(`mempalace produced no ranking for ${q.id}`);
      rows.push(scoreQuestion(q, ranking));
    }
  } else {
    const embedder = arm === "palmanas-fused" ? new PythonEmbedder(python) : undefined;
    try {
      for (const [i, q] of qs.entries()) {
        const { ranking, info } = await rankQuestion(q, embedder === undefined ? {} : { embedder });
        rows.push(scoreQuestion(q, ranking, info));
        if ((i + 1) % 50 === 0) io.err(`${arm}: ${i + 1}/${qs.length} questions, ${((Date.now() - t0) / 1000).toFixed(0)} s\n`);
      }
    } finally {
      embedder?.close();
    }
  }
  io.out(writeResults(dataDir, arm, split, rows, (Date.now() - t0) / 1000));
}

/** Every fusion rule of ./fusion.ts on one split: a per-rule JSONL and one comparison table, `fusion-<split>[-nosan]`. */
async function runFusion(split: SplitName, f: Map<string, string>, dataDir: string, io: Io): Promise<void> {
  let qs = splitQuestions(readQuestions(questionsPath(dataDir)), split);
  const limit = f.get("limit");
  if (limit !== undefined) qs = qs.slice(0, Number(limit));
  const sanitize = !f.has("no-sanitize");
  const rows = new Map<string, QuestionResult[]>(Object.keys(RULES).map((r) => [r, []]));
  const embedder = new PythonEmbedder(f.get("python") ?? defaultPython(dataDir));
  const t0 = Date.now();
  try {
    for (const [i, q] of qs.entries()) {
      const r = await fuseQuestion(q, embedder, join(dataDir, "vectors"), sanitize);
      for (const [name, row] of Object.entries(r)) rows.get(name)?.push(row);
      if ((i + 1) % 50 === 0) io.err(`fusion: ${i + 1}/${qs.length} questions, ${((Date.now() - t0) / 1000).toFixed(0)} s\n`);
    }
  } finally {
    embedder.close();
  }
  const tag = `fusion-${split}${sanitize ? "" : "-nosan"}`;
  mkdirSync(resultsDir(dataDir), { recursive: true });
  for (const [name, rs] of rows) writeFileSync(join(resultsDir(dataDir), `${tag}-${name}.jsonl`), rs.map((r) => `${JSON.stringify(r)}\n`).join(""));
  const md = renderComparison(split, [...rows].map(([arm, rs]) => ({ arm, questions: rs.length, groups: summarize(rs) })));
  writeFileSync(join(resultsDir(dataDir), `${tag}.md`), md);
  io.out(md);
}

export async function main(argv: readonly string[], io: Io, dataDir = DATA_DIR): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    const f = flags(rest);
    if (cmd === "prepare") {
      const raw = await fetchRaw(dataDir, f.get("from"), (s) => io.err(`${s}\n`));
      const qs = convert(JSON.parse(readFileSync(raw, "utf8")));
      writeQuestions(questionsPath(dataDir), qs);
      io.out(`converted ${qs.length} questions -> ${questionsPath(dataDir)}\n`);
      return 0;
    }
    if (cmd === "split") {
      const text = renderSplit(LME_FILE, readQuestions(questionsPath(dataDir)).map((q) => q.id));
      if (f.has("write")) {
        writeFileSync(SPLIT_PATH, text);
        io.out(`wrote ${SPLIT_PATH}\n`);
        return 0;
      }
      // Compared as JSON: a checkout may have turned the committed file's line endings into CRLF.
      const same = existsSync(SPLIT_PATH) && JSON.stringify(JSON.parse(readFileSync(SPLIT_PATH, "utf8"))) === JSON.stringify(JSON.parse(text));
      io.out(same ? "split.json matches the data\n" : "split.json does NOT match the data\n");
      return same ? 0 : 1;
    }
    if (cmd === "run") {
      await runArm(oneOf(f.get("arm"), ARMS, "arm"), oneOf(f.get("split"), SPLITS, "split"), f, dataDir, io);
      return 0;
    }
    if (cmd === "fusion") {
      await runFusion(oneOf(f.get("split"), SPLITS, "split"), f, dataDir, io);
      return 0;
    }
    if (cmd === "compare") {
      const split = oneOf(f.get("split"), SPLITS, "split");
      const arms = ARMS.filter((a) => existsSync(resultsPath(dataDir, a, split))).map((arm) => {
        const rows = readFileSync(resultsPath(dataDir, arm, split), "utf8")
          .split("\n")
          .filter((l) => l !== "")
          .map((l) => JSON.parse(l) as QuestionResult);
        return { arm, questions: rows.length, groups: summarize(rows) };
      });
      if (arms.length === 0) throw new Error(`no results for split ${split}: run some arms first`);
      const md = renderComparison(split, arms);
      writeFileSync(join(resultsDir(dataDir), `compare-${split}.md`), md);
      io.out(md);
      return 0;
    }
    throw new UsageError("command must be prepare, split, run, compare or fusion");
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`eval:lme: ${e.message}\n`);
      return 2;
    }
    io.err(`eval:lme: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}
