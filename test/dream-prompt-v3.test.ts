// Dream prompt v3 against the rules it describes: belief labels are bounded in UTF-8 bytes (so a Chinese label
// holds about a third as many characters as an ASCII one), the prompt says when a self belief stays a hypothesis,
// and an optional output field written as null counts as absent. Synthetic data only.
import { afterEach, describe, expect, it } from "vitest";
import { replayLog } from "../src/alaya/index.js";
import { DreamError, FakeDreamBackend, FakeVerifier, parseOutput, PROMPT_VERSION, runDream, SYSTEM_PROMPT } from "../src/dream/index.js";
import { MAX_LABEL_BYTES, MAX_LABEL_SPACES } from "../src/habit/index.js";
import { MAX_BELIEF_SOURCES } from "../src/belief/index.js";
import { LogWriter } from "../src/log/index.js";
import { tempRoot } from "./fixtures/log/helpers.js";

const VERIFIER = "relevance-check@1";
const writers: LogWriter[] = [];
afterEach(() => {
  for (const w of writers.splice(0)) w.close();
});
function open(): LogWriter {
  const w = LogWriter.open(tempRoot(), "demo");
  writers.push(w);
  w.appendConfig({ verifiers: [VERIFIER], detectors: ["code-match@1"], importance_threshold: 500, ruleset: 1 });
  return w;
}
const typed = (w: LogWriter, content: string, session: string) => w.appendObservation({ channel: "user", input_mode: "typed", session, message_id: `m${w.nextSeq}`, content }).seq;

describe("prompt v3 states the rules' limits", () => {
  it("is version 6, which keeps every v3 statement below", () => expect(PROMPT_VERSION).toBe(6));

  it("states the label limit in UTF-8 bytes from the rule's constants, with the CJK count", () => {
    expect(SYSTEM_PROMPT).not.toMatch(/2 to 32 characters/);
    expect(SYSTEM_PROMPT).toContain(`at most ${MAX_LABEL_BYTES} bytes in UTF-8`);
    expect(SYSTEM_PROMPT).toContain(`about ${Math.floor(MAX_LABEL_BYTES / 3)} Chinese characters`);
    expect(SYSTEM_PROMPT).toContain(`at most ${MAX_LABEL_SPACES} spaces`);
    expect(SYSTEM_PROMPT).toContain(`at most ${MAX_BELIEF_SOURCES} evidence seqs`);
  });

  it("says when a self belief is kept only as a hypothesis", () => {
    expect(SYSTEM_PROMPT).toMatch(/without "statement".{0,40}hypothesis/s);
    expect(SYSTEM_PROMPT).toMatch(/"statement" names contains both aspect and value as keywords/);
  });
});

describe("Chinese labels against the byte limit", () => {
  const round = async (aspect: string, value: string, text: string) => {
    const w = open();
    const [a, b] = [typed(w, text, "s1"), typed(w, text, "s2")];
    const backend = new FakeDreamBackend("fake-dream@1", () => ({ proposals: [{ op: "create", kind: "self", belief: { category: "preference", aspect, value, statement: a }, evidence: [a, b], quotes: [a, b] }] }));
    const r = (await runDream(w, backend, { verifier: new FakeVerifier(VERIFIER) })).rounds[0];
    if (r === undefined) throw new Error("no round");
    return { r, w };
  };
  const n = Math.floor(MAX_LABEL_BYTES / 3);

  it(`a ${n}-character Chinese aspect (${n * 3} bytes) passes and is a fact`, async () => {
    const aspect = "下午茶时间里的饮品选择".slice(0, n);
    const { r, w } = await round(aspect, "乌龙茶", `${aspect}我总是选乌龙茶。`);
    expect(Buffer.byteLength(aspect)).toBeLessThanOrEqual(MAX_LABEL_BYTES);
    expect(r.rejected).toEqual([]);
    expect(replayLog(w.log()).seed(`${r.batch_id}.c1`)?.nature.status).toBe("fact");
  });

  it(`one Chinese character more (${(n + 1) * 3} bytes) is rejected by the rule self.param, not output.schema`, async () => {
    const aspect = "下午茶时间里的饮品选择呀".slice(0, n + 1);
    const { r } = await round(aspect, "乌龙茶", `${aspect}我总是选乌龙茶。`);
    expect(Buffer.byteLength(aspect)).toBeGreaterThan(MAX_LABEL_BYTES);
    expect(r.rejected).toEqual([{ change_id: "c1", rule: "self.param" }]);
  });
});

describe("null optional fields count as absent", () => {
  const refs = (seq: number) => (seq < 3 ? `demo:000001.jsonl#L${seq + 1}-L${seq + 1}@0000000${seq}` : undefined);
  const fields = { category: "preference", aspect: "answers", value: "short" };
  const same = (withNull: object, absent: object) => {
    const a = parseOutput({ proposals: [withNull] }, refs);
    const b = parseOutput({ proposals: [absent] }, refs);
    expect(a).toEqual(b);
    return a;
  };

  it("subject and statement null in a self belief: the same proposal and JCS content as leaving them out", () => {
    const out = same({ op: "create", kind: "self", belief: { ...fields, subject: null, statement: null }, evidence: [0, 1], quotes: [0, 1] }, { op: "create", kind: "self", belief: fields, evidence: [0, 1], quotes: [0, 1] });
    expect(out.proposals[0]?.content).toBe(JSON.stringify({ aspect: "answers", category: "preference", sources: [refs(0), refs(1)], template: "self/0", value: "short" }));
  });

  it("quotes, contradicts, conditions, kind, content and belief null", () => {
    same({ op: "create", kind: "naming", content: "x", conditions: null, quotes: null, evidence: [0] }, { op: "create", kind: "naming", content: "x", evidence: [0] });
    same({ op: "update", target: "b1.c1", kind: null, content: "x", belief: null, contradicts: null, evidence: [0] }, { op: "update", target: "b1.c1", content: "x", evidence: [0] });
    same({ op: "create", kind: "self", content: null, belief: fields, evidence: [0] }, { op: "create", kind: "self", belief: fields, evidence: [0] });
    same({ op: "invalidate", target: "b1.c1", contradicts: null, evidence: [0] }, { op: "invalidate", target: "b1.c1", evidence: [0] });
  });

  const diag = (p: object) => {
    try {
      parseOutput({ proposals: [p] }, refs);
    } catch (e) {
      if (e instanceof DreamError && e.code === "output.schema") return e.diagnostic;
      throw e;
    }
    throw new Error("parsed");
  };
  it.each([
    ["op", { op: null, evidence: [0] }, { path: "proposals[0].op", reason: "enum" }],
    ["evidence", { op: "create", kind: "naming", content: "x", evidence: null }, { path: "proposals[0].evidence", reason: "type" }],
    ["target", { op: "update", target: null, content: "x", evidence: [0] }, { path: "proposals[0].target", reason: "id" }],
    ["kind on create", { op: "create", kind: null, content: "x", evidence: [0] }, { path: "proposals[0].kind", reason: "enum" }],
    ["content without belief", { op: "create", kind: "naming", content: null, evidence: [0] }, { path: "proposals[0].content", reason: "type" }],
    ["belief aspect", { op: "create", kind: "self", belief: { ...fields, aspect: null }, evidence: [0] }, { path: "proposals[0].belief.aspect", reason: "type" }],
  ])("a null required %s still fails output.schema with the diagnostic", (_n, p, want) => expect(diag(p)).toEqual(want));
});
