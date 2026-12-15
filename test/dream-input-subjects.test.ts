// Data minimisation of the dream input (spec/README.md section 11.15): the runner sends only the registered
// subjects the input involves, i.e. those with a name that holds as a section 3 keyword (untruncated) in some
// string of the records or seeds, plus the subject of every `other` seed in the base. Name matching is the rule the
// other.named check uses (keywordHolds; namesInValue over a JSON value). The purge preview matches more widely (the id
// too, and escapes decoded: subjectMatch / subjectMatchInValue), so it is not this rule. A subject left out is still
// registered: an `other` proposal is judged against the config, not against the input. All names and messages are
// synthetic.
import { afterEach, describe, expect, it } from "vitest";
import { keywordHolds, namesInValue, subjectsNamedIn } from "../src/belief/index.js";
import type { Subject } from "../src/belief/index.js";
import { FakeDreamBackend, FakeVerifier, runDream } from "../src/dream/index.js";
import type { DreamInput } from "../src/dream/index.js";
import { userMessage } from "../src/dream/backends/index.js";
import { LogWriter } from "../src/log/index.js";
import { tempRoot } from "./fixtures/log/helpers.js";

const NS = "demo";
const VERIFIER = "relevance-check@1";
const ROWAN: Subject = { id: "rowan", names: ["Rowan Vale", "Rowan"] };
const TAMSIN: Subject = { id: "tamsin", names: ["Tamsin"] };
const XIAOYU: Subject = { id: "xiaoyu", names: ["林小雨", "小雨"] };
const JOANN: Subject = { id: "joann", names: ["Jo-Ann"] };
const SUBJECTS = [ROWAN, TAMSIN, XIAOYU, JOANN];

const writers: LogWriter[] = [];
afterEach(() => {
  for (const w of writers.splice(0)) w.close();
});
function open(subjects: Subject[] = SUBJECTS): LogWriter {
  const w = LogWriter.open(tempRoot(), NS);
  writers.push(w);
  w.appendConfig({ verifiers: [VERIFIER], detectors: ["code-match@1"], importance_threshold: 500, ruleset: 1, subjects });
  return w;
}
const typed = (w: LogWriter, content: string, session = "s1") => w.appendObservation({ channel: "user", input_mode: "typed", session, message_id: `m${w.nextSeq}`, content }).seq;
const empty = () => new FakeDreamBackend("fake-dream@1", () => ({ proposals: [] }));
/** One dream over the records after the config (seq 0, which names every subject), returning what the backend got. */
async function inputOf(w: LogWriter, from = 1): Promise<DreamInput> {
  const backend = empty();
  await runDream(w, backend, { range: { from_seq: from, to_seq: w.nextSeq - 1 } });
  const input = backend.calls[0];
  if (input === undefined) throw new Error("the backend was not called");
  return input;
}
/** The provider input exactly as a real backend sends it: the user message, data block included. */
const providerText = (input: DreamInput) => userMessage(input, "0".repeat(32));

describe("dream input subjects (spec 11.15)", () => {
  it("an unmentioned subject is absent from the provider input; mentioned ones are present, in config order", async () => {
    const w = open();
    typed(w, "小雨今天又喝了乌龙茶。");
    typed(w, "Rowan prefers cycling to work.", "s2");
    const input = await inputOf(w);
    expect(input.subjects).toEqual([ROWAN, XIAOYU]);
    const text = providerText(input);
    for (const s of [TAMSIN, JOANN]) {
      expect(text).not.toContain(`"${s.id}"`);
      for (const n of s.names) expect(text).not.toContain(n);
    }
    expect(text).toContain('"subjects":[{"id":"rowan","names":["Rowan Vale","Rowan"]},{"id":"xiaoyu","names":["林小雨","小雨"]}]');
  });

  it("a range that names nobody sends no subject", async () => {
    const w = open();
    typed(w, "The nightly build broke again.");
    expect((await inputOf(w)).subjects).toEqual([]);
  });

  it("a range that holds the config record itself sends every subject (the config names them all anyway)", async () => {
    const w = open();
    typed(w, "The nightly build broke again.");
    expect((await inputOf(w, 0)).subjects).toEqual(SUBJECTS);
  });

  // Each text is checked against keywordHolds, the rule other.named applies to a source's text: an ASCII
  // alphanumeric name is a whole word, any other name (CJK, or one with a hyphen) a substring; case and width fold.
  const texts: [string, string[]][] = [
    ["Rowanberry jam is on the shelf.", []],
    ["ＲＯＷＡＮ called about the bike.", ["rowan"]],
    ["rowan vale fixed the sink.", ["rowan"]],
    ["I had lunch with jo-ann today.", ["joann"]],
    ["I had lunch with JoAnn today.", []],
    ["林小雨来过了。", ["xiaoyu"]],
    ["下小雨了。", ["xiaoyu"]],
    ["Tamsin's cat is called Pebble.", ["tamsin"]],
    ["Tamsinka is a different word.", []],
  ];
  it.each(texts)("%s: the subjects sent are those keywordHolds finds", async (text, want) => {
    const w = open();
    typed(w, text);
    const got = ((await inputOf(w)).subjects ?? []).map((s) => s.id);
    expect(got).toEqual(want);
    expect(got).toEqual(SUBJECTS.filter((s) => s.names.some((n) => keywordHolds(n, text))).map((s) => s.id));
  });

  it("subjectsNamedIn agrees with namesInValue per subject over a JSON value, keys included", () => {
    const values: unknown[] = [{ note: "Tamsin" }, { Tamsin: 1 }, ["x", ["小雨"]], { a: "rowanberry" }, "Jo-Ann", null, 7];
    for (const v of values) expect(subjectsNamedIn(SUBJECTS, v)).toEqual(SUBJECTS.filter((s) => namesInValue(v, s.names)));
  });

  it("a name in a base seed, or the subject of an other seed, keeps the subject although the new records do not name it", async () => {
    const w = open();
    // xiaoyu: an id that is none of her names, so only the other-seed rule can keep her.
    const [a, b] = [typed(w, "小雨喜欢喝乌龙茶。", "s1"), typed(w, "小雨喜欢喝乌龙茶。", "s2")];
    const t = typed(w, "Tamsin waters the ferns on Fridays.", "s3");
    // Round 1 writes an other seed of xiaoyu (its content holds the id and labels, no name) and a naming seed naming Tamsin.
    const first = new FakeDreamBackend("fake-dream@1", () => ({
      proposals: [
        { op: "create", kind: "other", belief: { subject: "xiaoyu", category: "preference", aspect: "饮品", value: "乌龙茶", statement: a }, evidence: [a, b], quotes: [a, b] },
        { op: "create", kind: "naming", content: "Tamsin waters the ferns on Fridays.", evidence: [t] },
      ],
    }));
    const r1 = await runDream(w, first, { verifier: new FakeVerifier(VERIFIER) });
    expect(r1.rounds[0]?.applied).toEqual(["c1", "c2"]);
    const fresh = typed(w, "The nightly build broke again.", "s4");
    const backend = empty();
    await runDream(w, backend);
    const input = backend.calls[0] as DreamInput;
    expect(input.records.map((r) => r.seq)).toEqual([fresh]);
    expect(input.seeds.map((s) => s.kind).sort()).toEqual(["naming", "other"]);
    // No name of xiaoyu occurs anywhere in the records or seeds: the name rule alone would leave her out.
    expect(subjectsNamedIn(SUBJECTS, [input.records, input.seeds]).map((s) => s.id)).toEqual(["tamsin"]);
    for (const n of XIAOYU.names) expect(JSON.stringify([input.records, input.seeds])).not.toContain(n);
    expect(input.subjects).toEqual([TAMSIN, XIAOYU]);
  });

  it("a subject left out of the input is still registered (judged by the config), and the verifier gets none of its names", async () => {
    const w = open();
    const [a, b] = [typed(w, "My commute is by bike.", "s1"), typed(w, "My commute is by bike.", "s2")];
    const [c, d] = [typed(w, "Rowan prefers cycling to work.", "s1"), typed(w, "Rowan prefers cycling to work.", "s2")];
    const backend = new FakeDreamBackend("fake-dream@1", (input: DreamInput) => {
      expect(input.subjects).toEqual([ROWAN]);
      return {
        proposals: [
          // An id the model was not sent (guessed): the host must not hand tamsin's names to the verifier's provider.
          { op: "create", kind: "other", belief: { subject: "tamsin", category: "preference", aspect: "commute", value: "bike", statement: a }, evidence: [a, b], quotes: [a, b] },
          { op: "create", kind: "other", belief: { subject: "rowan", category: "preference", aspect: "commute", value: "cycling", statement: c }, evidence: [c, d], quotes: [c, d] },
        ],
      };
    });
    const verifier = new FakeVerifier(VERIFIER);
    const r = await runDream(w, backend, { range: { from_seq: 1, to_seq: d }, verifier });
    // tamsin is known (step 7 gets past subject.unknown) but no source names her: other.named.
    expect(r.rounds[0]?.rejected).toEqual([{ change_id: "c1", rule: "other.named" }]);
    expect(r.rounds[0]?.applied).toEqual(["c2"]);
    expect(verifier.relevanceCalls.map((i) => i.subject)).toEqual([
      { id: null, names: [] },
      { id: "rowan", names: ROWAN.names },
    ]);
    const sent = JSON.stringify([verifier.relevanceCalls, verifier.contradictionCalls]);
    // The id itself is in the proposal (the model wrote it); her registered name is in neither call.
    for (const n of TAMSIN.names) expect(sent).not.toContain(n);
  });
});

describe("dream prompt v5 wording", () => {
  it("says the subjects list holds only the registered people the data involves", async () => {
    const { PROMPT_VERSION, SYSTEM_PROMPT } = await import("../src/dream/index.js");
    expect(PROMPT_VERSION).toBe(6);
    expect(SYSTEM_PROMPT).toContain('"subjects" lists the registered people this data involves');
    expect(SYSTEM_PROMPT).toContain("registered people the data does not mention are left out");
    expect(SYSTEM_PROMPT).not.toContain("lists the people the host has registered");
  });

  it("describes the keyword rule as keywordHolds applies it: only an ASCII-alphanumeric label is a whole word", async () => {
    const { SYSTEM_PROMPT } = await import("../src/dream/index.js");
    expect(SYSTEM_PROMPT).toContain("a label made only of ASCII letters and digits as a whole word; any other label, including one with a space, a hyphen or other punctuation, as a substring");
    expect(SYSTEM_PROMPT).not.toContain("an ASCII label as a whole word");
    // What the sentence describes: a label with a space or a hyphen matches inside a longer word.
    expect(keywordHolds("short answers", "I like short answersheets")).toBe(true);
    expect(keywordHolds("e-mail", "my e-mailbox")).toBe(true);
    expect(keywordHolds("answers", "answersheets")).toBe(false);
  });
});
