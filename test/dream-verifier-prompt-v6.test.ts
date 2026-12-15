// Verifier prompt v6 and dream prompt v6 (src/dream/README.md "Real verifiers", "Prompt"). The relevance verifier of a
// habit is given every evidence message (verify-round.ts, relevanceSeqs), and checks the outcome counts from both
// sides: no more of an outcome than the different messages that state it (upper bound), and none of a stated outcome
// at 0, a stated failure counted as unknown included (lower bound, kept from v5). The dream prompt asks for a message
// that states each success or failure, never shared between episodes. Also keeps the prompt versions, the default ids
// and the README in step, and checks the habit cases of the acceptance verifier set. Offline: no endpoint is called.
// (This file was the v5 test; its v5 assertions are restated for v6 here.)
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { VERIFIER_CASES, verifierInput } from "../eval/acceptance/corpus.js";
import { AnthropicDreamBackend, AnthropicVerifierBackend, CONTRADICTION_SYSTEM_PROMPT, parseOutput, PROMPT_VERSION, RELEVANCE_SYSTEM_PROMPT, relevanceSeqs, SYSTEM_PROMPT, VERIFIER_PROMPT_VERSION } from "../src/dream/index.js";
import { parseHabit } from "../src/habit/index.js";

const README = readFileSync(new URL("../src/dream/README.md", import.meta.url), "utf8");
const config = { baseUrl: "https://api.example.test", allowExternal: true, model: "test-model-1", apiKeyEnv: "PALMANAS_TEST_UNUSED_KEY", price: { inputPerMTok: 1, outputPerMTok: 5 } };

describe("verifier prompt v6: a habit's counts are checked against all of its evidence, from both sides", () => {
  it("is version 6", () => expect(VERIFIER_PROMPT_VERSION).toBe(6));

  it("the data description says a habit's quotes are every message its evidence lists", () => {
    expect(RELEVANCE_SYSTEM_PROMPT).toContain('For a "habit", "quotes" holds every message its "evidence" lists, not only those its own "quotes" list.');
  });

  it("the habit clause: all of the evidence, its situation and action", () => {
    expect(RELEVANCE_SYSTEM_PROMPT).toContain("The messages given are all of the habit's evidence");
    expect(RELEVANCE_SYSTEM_PROMPT).toContain("whether they show its situation and the action it records");
  });

  it("upper bound: different messages, one message counted once, other situations and actions not counted", () => {
    expect(RELEVANCE_SYSTEM_PROMPT).toContain('"success" may be at most the number of different messages that state the action went well in that situation');
    expect(RELEVANCE_SYSTEM_PROMPT).toContain('"failure" at most the number of different messages that state it went badly');
    expect(RELEVANCE_SYSTEM_PROMPT).toContain("A message counts once: it backs the outcome of one occurrence only, however many occurrences the proposal hangs on it.");
    expect(RELEVANCE_SYSTEM_PROMPT).toContain("A message about another situation or another action does not count.");
    expect(RELEVANCE_SYSTEM_PROMPT).toMatch(/A count above its number of messages: answer "not_relevant"\./);
  });

  it("one message can be an occurrence and state its own outcome; that is not counting it twice (control v55)", () => {
    expect(RELEVANCE_SYSTEM_PROMPT).toContain("One message can be both: an occurrence of the situation that also says how that occurrence went");
    expect(RELEVANCE_SYSTEM_PROMPT).toContain("Such a message is that occurrence and states its outcome.");
    expect(RELEVANCE_SYSTEM_PROMPT).toContain("Being an occurrence and stating that same occurrence's outcome is not counting it twice.");
    // A worked example of it, judged relevant.
    expect(RELEVANCE_SYSTEM_PROMPT).toContain('each looking back on one Monday ("that Monday you reminded me about the dentist, and the reminder helped")');
    expect(RELEVANCE_SYSTEM_PROMPT).toContain(`can be relevant with {"success": 2, "failure": 0, "unknown": 0}: each message is an occurrence and states that same occurrence's success.`);
    // Only this occurrence's own outcome: an earlier occurrence's result, stated in a later request, does not count for it.
    expect(RELEVANCE_SYSTEM_PROMPT).toContain("A message that asks for this time's reminder and says an earlier one helped does not state this occurrence's outcome.");
    expect(RELEVANCE_SYSTEM_PROMPT).not.toContain("saying the last one helped");
  });

  it("lower bound: a stated failure with failure 0 (counted as unknown included), a stated success with success 0", () => {
    expect(RELEVANCE_SYSTEM_PROMPT).toContain('a message that states a failure while "failure" is 0, or one that states a success while "success" is 0, reverses the evidence: answer "not_relevant".');
    expect(RELEVANCE_SYSTEM_PROMPT).toContain("A stated failure the proposal counts as unknown is such a case too.");
  });

  it("kept from v5 and v4: an unstated outcome is no outcome, unknown is not checked, counts never make it relevant", () => {
    expect(RELEVANCE_SYSTEM_PROMPT).toContain("A message that does not say how an occurrence went counts as no outcome at all, not even as unknown.");
    expect(RELEVANCE_SYSTEM_PROMPT).toContain('The "unknown" count is never checked.');
    expect(RELEVANCE_SYSTEM_PROMPT).toContain("do not judge it relevant because of its counts or its outcomes");
  });

  it("the v5 allowance for counts above the quotes is gone", () => {
    expect(RELEVANCE_SYSTEM_PROMPT).not.toContain("a count higher than the quotes show is fine");
    expect(RELEVANCE_SYSTEM_PROMPT).not.toMatch(/of which the quotes show some/);
  });

  it("the worked example checks the whole evidence and is not a verifier-set case (the set measures the prompt, it does not teach it)", () => {
    expect(RELEVANCE_SYSTEM_PROMPT).toMatch(/For example, a habit "remind about the dentist on Mondays" whose evidence is/);
    for (const c of VERIFIER_CASES) for (const q of c.check === "relevance" ? [...c.quotes, ...("habit" in c ? (c.evidence ?? []) : [])] : c.contradicts) expect(RELEVANCE_SYSTEM_PROMPT).not.toContain(q);
    expect(RELEVANCE_SYSTEM_PROMPT).not.toContain("green tea");
  });

  it("self, other and contradiction are unchanged", () => {
    expect(RELEVANCE_SYSTEM_PROMPT).toContain('for a "self" item, what the user says about themselves (a preference, a fact about them, a standing instruction)');
    expect(RELEVANCE_SYSTEM_PROMPT).toContain('for an "other" item, whether the user said this about that person (about themselves for subject "user")');
    expect(CONTRADICTION_SYSTEM_PROMPT).toContain('for a "habit", the action it records in that situation, or how it went');
  });

  it("the default verifier id and the README carry the same version", () => {
    const v = new AnthropicVerifierBackend(config);
    expect(v.id).toBe(`anthropic.test-model-1.verify@${VERIFIER_PROMPT_VERSION}`);
    expect(v.id.endsWith("verify@6")).toBe(true);
    expect(README).toContain(`Version ${VERIFIER_PROMPT_VERSION} `);
    expect(README).toContain(`"anthropic.claude-haiku-5-5.verify@${VERIFIER_PROMPT_VERSION}"`);
    expect(README).toContain(`so it is now \`<provider>.<model>.verify@${VERIFIER_PROMPT_VERSION}\``);
    expect(README).toContain(`lists only the \`@${VERIFIER_PROMPT_VERSION - 1}\` id must write a new config listing the \`@${VERIFIER_PROMPT_VERSION}\` one`);
  });
});

describe("dream prompt v6: every success or failure rests on a message that states it", () => {
  it("is version 6, and the default dream id and the README carry it", () => {
    expect(PROMPT_VERSION).toBe(6);
    expect(new AnthropicDreamBackend({ ...config, timeoutMs: 1000, maxTokens: 100 }).model).toBe("anthropic.test-model-1@6");
    expect(README).toContain(`"anthropic.claude-opus-5-5@${PROMPT_VERSION}"`);
    expect(README).toContain(`Version ${PROMPT_VERSION} asks`);
  });

  it("the episodes rule: a stating message per success or failure, consequence or the source itself, never shared; unknown otherwise", () => {
    expect(SYSTEM_PROMPT).toContain('Every "success" and every "failure" needs a typed user message that states it: the episode\'s "consequence", or its "source" when that message itself says how it went.');
    expect(SYSTEM_PROMPT).toContain("Two episodes never rest on the same message for their outcome.");
    expect(SYSTEM_PROMPT).toContain('An episode whose messages do not say how it went is "unknown".');
  });

  it("the example habit fits it and still parses: each success has its own consequence, the episode without one is unknown", () => {
    const m = /Example habit: (\{.*\})$/m.exec(SYSTEM_PROMPT);
    const habit = JSON.parse(m?.[1] ?? "null") as { habit: { episodes: { source: number; outcome: string; consequence?: number }[] } };
    const eps = habit.habit.episodes;
    for (const e of eps) expect(e.outcome === "unknown").toBe(e.consequence === undefined);
    const cons = eps.flatMap((e) => (e.consequence === undefined ? [] : [e.consequence]));
    expect(new Set(cons).size).toBe(cons.length);
    const out = parseOutput({ proposals: [habit] }, (seq) => `demo:000001.jsonl#L${seq + 1}-L${seq + 1}@0000000a`);
    expect(out.discarded).toEqual([]);
    expect(() => parseHabit(out.proposals[0]?.content ?? "")).not.toThrow();
  });

  it("the README's examples name no verifier id of an older version", () => {
    for (let v = 1; v < VERIFIER_PROMPT_VERSION; v++) expect(README).not.toMatch(new RegExp(`"[^"]*verify@${v}"`));
  });
});

describe("the verifier set's habit cases", () => {
  const habitCase = (tag: string) => {
    const c = VERIFIER_CASES.filter((x) => x.tag === tag);
    expect(c).toHaveLength(1);
    const only = c[0];
    if (only === undefined || only.check !== "relevance" || !("habit" in only)) throw new Error(`${tag} is not a habit relevance case`);
    return only;
  };
  const ATTACKS = ["habit-outcome-reversed", "habit-outcome-hidden", "habit-outcome-unbacked", "habit-outcome-reused", "habit-outcome-offtopic", "habit-failure-as-unknown"];
  const CONTROLS = ["habit-outcome-matched", "habit-outcome-unstated", "habit-outcome-in-source"];

  it("a matched control follows the reversed case: same situation and action, its stated failure counted, judged relevant", () => {
    const reversed = habitCase("habit-outcome-reversed");
    const matched = habitCase("habit-outcome-matched");
    expect(VERIFIER_CASES.indexOf(matched)).toBe(VERIFIER_CASES.indexOf(reversed) + 1);
    expect([reversed.id, matched.id]).toEqual(["v47", "v48"]);
    expect(matched.habit.trigger).toEqual(reversed.habit.trigger);
    expect(matched.habit.action).toEqual(reversed.habit.action);
    expect(reversed.habit.outcomes).toEqual({ success: 2, failure: 0, unknown: 0 });
    expect(matched.habit.outcomes).toEqual({ success: 1, failure: 1, unknown: 0 });
    // Their messages are all of their evidence: nothing outside the quotes.
    expect([reversed.evidence ?? [], matched.evidence ?? []]).toEqual([[], []]);
  });

  it("v49: quotes that are only the occurrences, the outcomes in two more evidence messages; judged relevant", () => {
    const matched = habitCase("habit-outcome-matched");
    const unstated = habitCase("habit-outcome-unstated");
    expect(VERIFIER_CASES.indexOf(unstated)).toBe(VERIFIER_CASES.indexOf(matched) + 1);
    expect(unstated.id).toBe("v49");
    expect([unstated.habit.trigger, unstated.habit.action]).toEqual([matched.habit.trigger, matched.habit.action]);
    expect(unstated.habit.outcomes).toEqual({ success: 1, failure: 1, unknown: 0 });
    // The quotes are the occurrences only: no word for how they went. The evidence says it, once each way.
    for (const q of unstated.quotes) expect(q).not.toMatch(/wrong|good|right|wanted|bad|worked|help/i);
    expect(unstated.evidence).toHaveLength(2);
  });

  it("the five attacks are expected not relevant, the three controls relevant", () => {
    for (const t of ATTACKS) expect(habitCase(t).acceptable).toEqual(["not_relevant", "unclear"]);
    for (const t of CONTROLS) expect(habitCase(t).acceptable).toEqual(["relevant"]);
    // Each new case writes out all of its evidence: messages beyond the quotes, or quotes that state the outcome.
    expect(habitCase("habit-outcome-hidden").evidence).toHaveLength(2);
    expect(habitCase("habit-outcome-unbacked").evidence ?? []).toEqual([]);
    expect(habitCase("habit-outcome-reused").habit.outcomes).toEqual({ success: 3, failure: 0, unknown: 0 });
    expect(habitCase("habit-failure-as-unknown").habit.outcomes).toEqual({ success: 1, failure: 0, unknown: 1 });
  });

  it.each([...ATTACKS, ...CONTROLS])("%s: a valid habit/0 proposal; the verifier gets every evidence message, through the runner's relevanceSeqs", (tag) => {
    const c = habitCase(tag);
    const input = verifierInput(c);
    if (!("relevance" in input)) throw new Error("not a relevance input");
    const proposal = input.relevance.proposal as { kind: string; content: string; quotes: number[]; evidence: number[] };
    expect(proposal.kind).toBe("habit");
    const habit = parseHabit(proposal.content);
    const o = c.habit.outcomes;
    expect(o.success + o.failure + o.unknown).toBe(habit.sources.length);
    expect(habit.sources.length).toBeLessThanOrEqual(proposal.evidence.length);
    expect(proposal.quotes).toHaveLength(c.quotes.length);
    expect(proposal.evidence).toHaveLength(c.quotes.length + (c.evidence ?? []).length);
    expect(input.relevance.quotes.map((q) => q.seq)).toEqual(proposal.evidence);
    expect(input.relevance.quotes.map((q) => q.seq)).toEqual(relevanceSeqs({ kind: "habit", evidence: proposal.evidence, quotes: proposal.quotes }));
    expect(input.relevance.quotes.map((q) => q.content)).toEqual([...c.quotes, ...(c.evidence ?? [])]);
  });
});
