// Dream prompt v4 and verifier prompt v2 against what they describe. The dream prompt gives habits in fields: the
// action vocabulary and the bounds come from the habit/0 constants, the condition grammar names every key the
// parser accepts with the parser's limits, and its examples pass the parser and the template. The verifier
// prompts say how to read a self/0, other/0 or habit/0 content, and for other that the question is whether the
// user said it about that person. Synthetic data only.
import { describe, expect, it } from "vitest";
import { CONDITION_ATOMS, CONDITION_COMBINATORS, MAX_CHILDREN, MAX_CONDITIONS, MAX_DEPTH, MAX_NODES, MAX_TOKEN_CODE_POINTS, parseCondition } from "../src/conditions/index.js";
import { CONTRADICTION_SYSTEM_PROMPT, parseOutput, PROMPT_VERSION, RELEVANCE_SYSTEM_PROMPT, SYSTEM_PROMPT, VERIFIER_PROMPT_VERSION } from "../src/dream/index.js";
import { HABIT_ACTIONS, MAX_HABIT_SOURCES, MAX_HABIT_TEXT_BYTES, MAX_LABEL_BYTES, MAX_LABEL_SPACES, MAX_TRIGGER_NODES, parseHabit } from "../src/habit/index.js";
import type { ParamType } from "../src/habit/index.js";

/** The JSON value after `label` in the prompt, up to the end of its line. */
const example = (label: string): unknown => {
  const m = new RegExp(`${label}: (\\{.*\\})\\.?$`, "m").exec(SYSTEM_PROMPT);
  if (!m?.[1]) throw new Error(`no ${label} in the prompt`);
  return JSON.parse(m[1]) as unknown;
};

describe("dream prompt v4: habits in fields", () => {
  it("is version 6 (v4, the v5 input subjects and keyword wording, the v6 outcome messages), and no longer says the host builds habits itself", () => {
    expect(PROMPT_VERSION).toBe(6);
    expect(SYSTEM_PROMPT).not.toMatch(/host builds them itself|do not propose habits/);
  });

  it("gives the habit proposal form (create only, spec 11.15) and every habit field", () => {
    expect(SYSTEM_PROMPT).toContain('{"op":"create","kind":"habit","habit":{...},"quotes":[seq,...]}');
    expect(SYSTEM_PROMPT).not.toMatch(/"op":"update"[^\n]*"habit":/);
    expect(SYSTEM_PROMPT).toContain('"habit" is for "create" only');
    for (const s of ['"trigger"', '"action"', '"episodes"', '"source"', '"outcome"', '"consequence"', '"success"', '"failure"', '"unknown"']) expect(SYSTEM_PROMPT).toContain(s);
    // A habit carries no evidence or conditions of its own: the host builds them from the episodes.
    expect(SYSTEM_PROMPT).toMatch(/no "evidence" and no "conditions", not even empty ones/);
  });

  it("lists every action of the vocabulary with its parameters and choices (HABIT_ACTIONS)", () => {
    for (const [type, params] of Object.entries(HABIT_ACTIONS)) {
      expect(SYSTEM_PROMPT).toContain(`{"type":"${type}","params":{`);
      for (const [name, t] of Object.entries(params as Record<string, ParamType>)) {
        expect(SYSTEM_PROMPT).toContain(`"${name}":${typeof t === "string" ? (t === "label" ? "label" : "identifier") : t.map((c) => `"${c}"`).join("|")}`);
      }
    }
  });

  it("states the habit bounds from the template's constants", () => {
    for (const s of [`at most ${MAX_TRIGGER_NODES} nodes`, `at most ${MAX_HABIT_SOURCES} episodes`, `at most ${MAX_HABIT_TEXT_BYTES} bytes`, `at most ${MAX_LABEL_BYTES} bytes in UTF-8`, `at most ${MAX_LABEL_SPACES} spaces`, "at most 32 characters"]) {
      expect(SYSTEM_PROMPT).toContain(s);
    }
  });

  it("writes out the condition grammar: every key the parser accepts, with the parser's limits", () => {
    expect([...CONDITION_ATOMS].sort()).toEqual(["entity", "keyword", "ns", "session_tag", "task_type", "time"]);
    expect([...CONDITION_COMBINATORS].sort()).toEqual(["all", "any", "not"]);
    for (const k of [...CONDITION_ATOMS, ...CONDITION_COMBINATORS]) expect(SYSTEM_PROMPT).toContain(`{"${k}":`);
    expect(SYSTEM_PROMPT).toContain('{"time":{"from":timestamp,"to":timestamp}}');
    for (const s of [`1 to ${MAX_CHILDREN} conditions`, `at most ${MAX_DEPTH} levels`, `${MAX_NODES} nodes`, `at most ${MAX_CONDITIONS} conditions`, `1 to ${MAX_TOKEN_CODE_POINTS} characters`]) expect(SYSTEM_PROMPT).toContain(s);
  });

  it("its example condition parses; its example habit is assembled and passes the habit/0 template", () => {
    expect(() => parseCondition(example("Example condition"))).not.toThrow();
    const habit = example("Example habit") as { habit: { episodes: { source: number }[] } };
    const refs = (seq: number) => `demo:000001.jsonl#L${seq + 1}-L${seq + 1}@0000000a`;
    const out = parseOutput({ proposals: [habit] }, refs);
    expect(out.discarded).toEqual([]);
    expect(() => parseHabit(out.proposals[0]?.content ?? "")).not.toThrow();
    expect(out.proposals[0]?.quotes?.length).toBe(2);
  });
});

describe("verifier prompt v2: template values, other and habit", () => {
  it("is version 6", () => expect(VERIFIER_PROMPT_VERSION).toBe(6));

  it("v4: the relevance prompt says a habit's counts and outcomes do not make it relevant", () => {
    expect(RELEVANCE_SYSTEM_PROMPT).toContain("do not judge it relevant because of its counts or its outcomes");
  });

  it.each([
    ["relevance", RELEVANCE_SYSTEM_PROMPT],
    ["contradiction", CONTRADICTION_SYSTEM_PROMPT],
  ])("%s: says how to read self/0, other/0 and habit/0 contents, and to ignore the reference strings", (_name, prompt) => {
    for (const s of ['"self/0"', '"other/0"', '"habit/0"', '"category"', '"aspect"', '"value"', '"subject"', '"trigger"', '"action"', '"outcomes"']) expect(prompt).toContain(s);
    expect(prompt).toMatch(/"sources" and "statement" are references to log records: ignore them/);
  });

  it("relevance: an other item asks whether the user said this about that person, not what they said about themselves", () => {
    expect(RELEVANCE_SYSTEM_PROMPT).not.toContain("what the quoted messages say about the user (");
    expect(RELEVANCE_SYSTEM_PROMPT).toMatch(/whether the user said this about that person/);
    expect(RELEVANCE_SYSTEM_PROMPT).toMatch(/"user" means the user/);
  });
});
