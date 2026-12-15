// The palmanas-fused arm of the LongMemEval eval (eval/longmemeval/palmanas.ts) with fake embedders: the warm-up
// loop that repeats recall while observations still wait for a vector, and the refusal to score a question when
// the vector side was not used (no silent fallback to BM25). All text is synthetic.
import { describe, expect, it } from "vitest";
import type { Embedder } from "../src/index.js";
import { MAX_EMBED_TEXTS_PER_RECALL } from "../src/recall/vector.js";
import type { Question } from "../eval/longmemeval/data.js";
import { rankQuestion } from "../eval/longmemeval/palmanas.js";

/** A question whose haystack has `n` user turns spread over 10 sessions; the gold session mentions the canoe. */
function question(n: number): Question {
  const sessions = Array.from({ length: 10 }, (_, s) => ({
    id: s === 0 ? "answer_canoe" : `filler_${s}`,
    date: "2023/05/20 (Sat) 02:21",
    turns: Array.from({ length: n / 10 }, (_, t) => ({
      role: "user" as const,
      content: s === 0 && t === 0 ? "I painted my canoe teal last weekend." : `Filler note ${s}-${t} about kite design and fern care.`,
    })),
  }));
  return { id: "q_fused", type: "single-session-user", abstention: false, question: "What colour is my canoe?", question_date: "2023/05/30 (Tue) 23:40", gold: ["answer_canoe"], sessions };
}

/** Letter counts as a 26-dimensional vector; records the size of every embed call. */
function letters(calls: number[]): Embedder {
  return {
    name: "letters",
    embed: (texts) => {
      calls.push(texts.length);
      return Promise.resolve(texts.map((t) => Array.from({ length: 26 }, (_, i) => [...t.toLowerCase()].filter((ch) => ch.charCodeAt(0) === 97 + i).length + 0.01)));
    },
  };
}

describe("eval/longmemeval: palmanas-fused arm", () => {
  it("repeats recall until no observation is pending, then scores only the last recall", async () => {
    // More observations than one recall may send: the first recall leaves some pending.
    const n = 300;
    expect(n).toBeGreaterThan(MAX_EMBED_TEXTS_PER_RECALL);
    const calls: number[] = [];
    const { ranking, info } = await rankQuestion(question(n), { embedder: letters(calls) });
    expect(info.observed).toBe(n);
    expect(info.warm_recalls).toBe(1);
    expect(info.unembeddable).toBe(0);
    expect(String(info.retriever)).toMatch(/^rrf@2\(bm25@1,vector:letters\)$/);
    // More texts went out than one recall may send: the scored recall came after a warm-up recall.
    expect(calls.reduce((a, b) => a + b, 0)).toBeGreaterThan(MAX_EMBED_TEXTS_PER_RECALL);
    expect(ranking[0]).toBe("answer_canoe");
  });

  it("needs no warm-up recall when one recall embeds the whole haystack", async () => {
    const { info } = await rankQuestion(question(50), { embedder: letters([]) });
    expect(info.warm_recalls).toBe(0);
  });

  it("throws instead of falling back to BM25 when the embedder fails", async () => {
    let sent = 0;
    const down: Embedder = {
      name: "down",
      embed: () => {
        sent++;
        return Promise.reject(new Error("synthetic outage"));
      },
    };
    await expect(rankQuestion(question(50), { embedder: down })).rejects.toThrow(/q_fused: the embedder was unavailable/);
    expect(sent).toBeGreaterThan(0);
  });

  it("throws when the embedder answers with malformed vectors", async () => {
    const malformed: Embedder = { name: "malformed", embed: (texts) => Promise.resolve(texts.map(() => [])) };
    await expect(rankQuestion(question(50), { embedder: malformed })).rejects.toThrow(/the embedder was unavailable/);
  });
});
