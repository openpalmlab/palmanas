// The LongMemEval recall eval (eval/longmemeval) on a 3-question synthetic mini dataset in LongMemEval's raw
// shape: conversion, the stable tune / holdout split, R@k (recall_any / recall_all), the exclusion of questions
// whose rankable sessions number k or fewer, and the palmanas BM25 arm end to end. All text is synthetic.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fuse } from "../src/recall/index.js";
import type { Embedder } from "../src/index.js";
import { convert, DataError, rankableSessions } from "../eval/longmemeval/data.js";
import type { Question } from "../eval/longmemeval/data.js";
import { main, resultsPath, splitQuestions, writeResults } from "../eval/longmemeval/main.js";
import { scoreQuestion, summarize } from "../eval/longmemeval/metrics.js";
import { coverage, fuseQuestion, RULES, weightedRrf } from "../eval/longmemeval/fusion.js";
import { MAX_CONTENT, observations, rankQuestion } from "../eval/longmemeval/palmanas.js";
import { readSplit, renderSplit, SPLIT_PATH, splitIds, TUNE_SIZE } from "../eval/longmemeval/split.js";

const turn = (role: string, content: string) => ({ role, content, has_answer: false });

/** 12 filler sessions about unrelated topics, plus the given ones. */
function haystack(extra: { id: string; user: string[] }[]) {
  const topics = ["bread baking", "bicycle repair", "chess openings", "tide pools", "kite design", "pottery glaze", "orbit maths", "fern care", "violin rosin", "map folding", "rain gauges", "knot tying"];
  const ss = [...topics.map((t, i) => ({ id: `filler_${i}`, user: [`Tell me about ${t}.`, `More on ${t} please.`] })), ...extra];
  return {
    haystack_session_ids: ss.map((s) => s.id),
    haystack_dates: ss.map(() => "2023/05/20 (Sat) 02:21"),
    haystack_sessions: ss.map((s) => s.user.flatMap((u) => [turn("user", u), turn("assistant", "Sure, here is some general information.")])),
  };
}

const RAW = [
  {
    question_id: "q_single",
    question_type: "single-session-user",
    question: "What colour is my canoe?",
    question_date: "2023/05/30 (Tue) 23:40",
    answer: "Teal",
    answer_session_ids: ["answer_canoe"],
    ...haystack([{ id: "answer_canoe", user: ["I painted my canoe teal last weekend.", "The canoe is now drying in the garage."] }]),
  },
  {
    question_id: "q_multi",
    question_type: "multi-session",
    question: "How many marathons did I finish, and how did my first triathlon go?",
    question_date: "2023/05/30 (Tue) 23:40",
    answer: "3",
    answer_session_ids: ["answer_marathon", "answer_triathlon"],
    ...haystack([
      { id: "answer_marathon", user: ["I finished two marathons this spring."] },
      { id: "answer_triathlon", user: ["My first triathlon went well."] },
    ]),
  },
  {
    question_id: "q_tiny_abs",
    question_type: "single-session-user",
    question: "What is my sister's cat called?",
    question_date: "2023/05/30 (Tue) 23:40",
    answer: "unanswerable",
    answer_session_ids: ["answer_cat"],
    haystack_session_ids: ["answer_cat", "filler_x", "no_user"],
    haystack_dates: ["d1", "d2", "d3"],
    haystack_sessions: [[turn("user", "My sister has a dog named Biscuit.")], [turn("user", "Weather is nice.")], [turn("assistant", "Hello?")]],
  },
];

describe("eval/longmemeval: conversion", () => {
  const qs = convert(RAW);
  it("keeps ids, types, gold and every turn in haystack order; marks abstention questions", () => {
    expect(qs.map((q) => q.id)).toEqual(["q_single", "q_multi", "q_tiny_abs"]);
    expect(qs.map((q) => q.abstention)).toEqual([false, false, true]);
    const multi = qs[1] as Question;
    expect(multi.gold).toEqual(["answer_marathon", "answer_triathlon"]);
    expect(multi.sessions.map((s) => s.id).slice(-2)).toEqual(["answer_marathon", "answer_triathlon"]);
    expect(multi.sessions[12]?.turns).toEqual([
      { role: "user", content: "I finished two marathons this spring." },
      { role: "assistant", content: "Sure, here is some general information." },
    ]);
  });
  it("counts only sessions with a user turn as rankable", () => {
    expect(rankableSessions(qs[2] as Question)).toEqual(["answer_cat", "filler_x"]);
  });
  it("refuses malformed entries", () => {
    expect(() => convert([{ ...RAW[0], haystack_dates: [] }])).toThrow(DataError);
    expect(() => convert([RAW[0], RAW[0]])).toThrow(/duplicate/);
    expect(() => convert([{ ...RAW[2], haystack_sessions: [[turn("system", "x")], [], []] }])).toThrow(/unknown role/);
  });
});

describe("eval/longmemeval: split", () => {
  const ids = Array.from({ length: 500 }, (_, i) => `id${String(i).padStart(3, "0")}`);
  it("is a fixed function of the id set: same result for any input order, sizes 50 / 450, disjoint and complete", () => {
    const a = splitIds(ids);
    const b = splitIds([...ids].reverse());
    expect(b).toEqual(a);
    expect(a.tune).toHaveLength(TUNE_SIZE);
    expect(a.holdout).toHaveLength(450);
    expect(new Set([...a.tune, ...a.holdout]).size).toBe(500);
    expect(splitIds(ids, 1)).not.toEqual(a);
  });
  it("the committed split.json holds only ids, 50 / 450, and is what the generator gives for its own ids", () => {
    const s = readSplit();
    expect(Object.keys(s).sort()).toEqual(["dataset", "holdout", "seed", "tune"]);
    expect(s.tune).toHaveLength(50);
    expect(s.holdout).toHaveLength(450);
    expect(JSON.parse(readFileSync(SPLIT_PATH, "utf8"))).toEqual(JSON.parse(renderSplit(s.dataset, [...s.holdout, ...s.tune])));
  });
  it("refuses data whose ids differ from the split", () => {
    expect(() => splitQuestions(convert(RAW), "tune")).toThrow(/differ from split.json/);
  });
});

describe("eval/longmemeval: R@k", () => {
  const [single, multi, tiny] = convert(RAW) as [Question, Question, Question];
  it("recall_any and recall_all at 5 and 10", () => {
    const filler = Array.from({ length: 12 }, (_, i) => `filler_${i}`);
    // One gold session at rank 1, the other at rank 7.
    const r = scoreQuestion(multi, ["answer_marathon", ...filler.slice(0, 5), "answer_triathlon", ...filler.slice(5)]);
    expect(r.scores).toEqual({ "any@5": 1, "all@5": 0, "any@10": 1, "all@10": 1 });
    const miss = scoreQuestion(single, [...filler, "answer_canoe"]);
    expect(miss.scores).toEqual({ "any@5": 0, "all@5": 0, "any@10": 0, "all@10": 0 });
  });
  it("duplicates in a ranking count once (a session ranked twice does not push others out)", () => {
    const r = scoreQuestion(single, ["filler_0", "filler_0", "filler_0", "filler_1", "filler_2", "filler_3", "answer_canoe"]);
    expect(r.ranking.slice(0, 5)).toEqual(["filler_0", "filler_1", "filler_2", "filler_3", "answer_canoe"]);
    expect(r.scores["any@5"]).toBe(1);
  });
  it("a question with k or fewer rankable sessions is excluded from R@k, not scored", () => {
    const r = scoreQuestion(tiny, ["filler_x"]);
    expect(r.sessions).toBe(2);
    expect(r.scores).toEqual({ "any@5": "saturated", "all@5": "saturated", "any@10": "saturated", "all@10": "saturated" });
    const thirteen = scoreQuestion(single, []);
    expect(thirteen.sessions).toBe(13);
    expect(thirteen.scores["any@10"]).toBe(0);
    const g = summarize([scoreQuestion(single, ["answer_canoe"]), r]);
    const all = g.find((x) => x.name === "all");
    expect(all?.metrics["any@5"]).toEqual({ n: 1, value: 1, excluded: 1 });
    expect(g.find((x) => x.name === "abstention")?.metrics["any@10"]).toEqual({ n: 0, value: null, excluded: 1 });
    expect(g.map((x) => x.name)).toEqual(["all", "single-session-user", "abstention"]);
  });
  it("a question without gold sessions is excluded", () => {
    expect(scoreQuestion({ ...single, gold: [] }, ["answer_canoe"]).scores["all@5"]).toBe("no_gold");
  });
});

describe("eval/longmemeval: palmanas arm", () => {
  const qs = convert(RAW);
  it("observes every user turn through the typed user channel, sessions aliased, overlong turns split", () => {
    const long = { ...(qs[0] as Question), sessions: [{ id: "big session/1", date: "d", turns: [{ role: "user" as const, content: "x".repeat(MAX_CONTENT + 5) }, { role: "user" as const, content: "" }] }] };
    const o = observations(long);
    expect(o.payloads.map((p) => [p.channel, p.input_mode, p.session, p.content.length])).toEqual([
      ["user", "typed", "s0", MAX_CONTENT],
      ["user", "typed", "s0", 5],
    ]);
    expect(o.alias.get("big session/1")).toBe("s0");
    expect([o.split, o.skipped]).toEqual([1, 1]);
    expect(observations(qs[1] as Question).payloads).toHaveLength(26);
  });
  it("BM25 over the observed column ranks the answer sessions first", async () => {
    const single = await rankQuestion(qs[0] as Question);
    expect(single.ranking[0]).toBe("answer_canoe");
    const multi = scoreQuestion(qs[1] as Question, (await rankQuestion(qs[1] as Question)).ranking);
    expect(multi.ranking.slice(0, 2).sort()).toEqual(["answer_marathon", "answer_triathlon"]);
    expect(multi.scores).toEqual({ "any@5": 1, "all@5": 1, "any@10": 1, "all@10": 1 });
  });
  it("the run command scores an arm into per-question JSONL and a summary that says QA accuracy was not measured", async () => {
    // The split is committed for the real data, so the command refuses the mini dataset: it does not run on ids it does not know.
    const dir = mkdtempSync(join(tmpdir(), "palmanas-lme-test-"));
    writeFileSync(join(dir, "questions.jsonl"), qs.map((q) => `${JSON.stringify(q)}\n`).join(""));
    const err: string[] = [];
    const code = await main(["run", "--arm", "palmanas-bm25", "--split", "tune"], { out: () => undefined, err: (s) => err.push(s) }, dir);
    expect(code).toBe(1);
    expect(err.join("")).toMatch(/differ from split.json/);
    expect(await main(["run", "--arm", "nope", "--split", "tune"], { out: () => undefined, err: () => undefined }, dir)).toBe(2);
    const rows = [scoreQuestion(qs[0] as Question, (await rankQuestion(qs[0] as Question)).ranking)];
    const md = writeResults(dir, "palmanas-bm25", "tune", rows, 1);
    expect(md).toMatch(/未测问答准确率/);
    const path = resultsPath(dir, "palmanas-bm25", "tune");
    expect(readFileSync(path, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { id: string }).id)).toEqual(["q_single"]);
    const summary = JSON.parse(readFileSync(path.replace(/\.jsonl$/, ".summary.json"), "utf8")) as { qa_accuracy: string; groups: { name: string }[] };
    expect(summary.qa_accuracy).toBe("not measured");
    expect(summary.groups[0]?.name).toBe("all");
  });
});

describe("eval/longmemeval: fusion study", () => {
  const qs = convert(RAW);
  const c = (...ids: string[]) => ids.map((seed_id, i) => ({ seed_id, score: 10 - i }));

  it("current puts every keyword hit first in keyword order, as recall does; kwfirst-wrrf orders the hits by weighted RRF", () => {
    const kw = c("#1", "#2", "#3");
    const vec = c("#9", "#3", "#2");
    expect(RULES.current?.(kw, vec, "", new Map()).map((x) => x.seed_id)).toEqual(["#1", "#2", "#3", "#9"]);
    // #3: 1/63 + 4/62; #2: 1/62 + 4/63; #1: 1/61; #9 is no keyword hit and stays behind every hit.
    expect(RULES["kwfirst-wrrf-v4"]?.(kw, vec, "", new Map()).map((x) => x.seed_id)).toEqual(["#3", "#2", "#1", "#9"]);
    expect(RULES["wrrf-v4"]?.(kw, vec, "", new Map()).map((x) => x.seed_id)).toEqual(["#3", "#2", "#9", "#1"]);
    expect(weightedRrf(kw, vec, 1, 1)).toEqual(fuse([kw, vec], 10));
    expect(coverage("canoe colour", "My canoe is teal")).toBe(0.5);
  });

  it("ranks sessions under every rule; bm25 is the palmanas-bm25 arm, and stored vectors are not embedded again", async () => {
    const q = qs[0] as Question;
    let sent = 0;
    const embedder: Embedder = {
      name: "letters",
      embed: (texts) => {
        sent += texts.length;
        return Promise.resolve(texts.map((t) => Array.from({ length: 26 }, (_, i) => [...t.toLowerCase()].filter((ch) => ch.charCodeAt(0) === 97 + i).length + 0.01)));
      },
    };
    const dir = mkdtempSync(join(tmpdir(), "palmanas-lme-fusion-"));
    const r = await fuseQuestion(q, embedder, dir);
    expect(Object.keys(r)).toEqual(Object.keys(RULES));
    expect(r.bm25?.ranking).toEqual(scoreQuestion(q, (await rankQuestion(q)).ranking).ranking);
    // Keyword hits first: current starts with the whole BM25 ranking, vectors only add sessions after it.
    expect(r.current?.ranking.slice(0, r.bm25?.ranking.length)).toEqual(r.bm25?.ranking);
    expect(sent).toBe(observations(q).payloads.length + 1);
    await fuseQuestion(q, embedder, dir);
    expect(sent).toBe(observations(q).payloads.length + 1);
  });
});
