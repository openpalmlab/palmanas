// Review follow-ups on the dream runner and its prompts (spec/README.md sections 10, 11.7, 11.15):
// - a seq with no log record drops only the proposal that cites it (`seq.unknown`), the rest of the round goes on;
// - `null` optional belief fields: an other profile with `subject: null` is other.shape, a self create with
//   `belief: null` and a content uses the content;
// - the habit bounds parseOutput enforces (episodes, assembled content) and the habit identifier limit, built from
//   the exported constant in both the template check and the prompt;
// - the two refusals framed() gained (a frame with a line break, a frame holding the token);
// - AC-7: a recall trace citing a profile is in the cascade of a purge by subject.
// All data is synthetic.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { projectionVerifyExtension, replayLog, toReplayRecord, verifyProjection } from "../src/alaya/index.js";
import { DreamError, FakeDreamBackend, FakeVerifier, parseOutput, runDream, SYSTEM_PROMPT } from "../src/dream/index.js";
import { framed } from "../src/dream/backends/prompt.js";
import { checkHabitSeed, MAX_HABIT_SOURCES, MAX_LABEL_BYTES } from "../src/habit/index.js";
import { canonicalize } from "../src/jcs.js";
import type { Json } from "../src/jcs.js";
import { LogWriter, verifyLog } from "../src/log/index.js";
import type { LiveEntry, PayloadByType } from "../src/log/index.js";
import { subjectPurgePreview } from "../src/index.js";
import { cleanAfterPurge, NS as MEM_NS } from "./fixtures/alaya/memlog.js";
import { tempRoot } from "./fixtures/log/helpers.js";
import { namespace, profile } from "./fixtures/others.js";

const NS = "demo";
const VERIFIER = "relevance-check@1";
const writers: LogWriter[] = [];
afterEach(() => {
  for (const w of writers.splice(0)) w.close();
});
function open(): LogWriter {
  const w = LogWriter.open(tempRoot(), NS);
  writers.push(w);
  w.appendConfig({ verifiers: [VERIFIER], detectors: ["code-match@1"], importance_threshold: 500, ruleset: 1, subjects: [{ id: "rowan", names: ["Rowan"] }] });
  return w;
}
const typed = (w: LogWriter, content: string, session: string) => w.appendObservation({ channel: "user", input_mode: "typed", session, message_id: `m${w.nextSeq}`, content }).seq;
const refOf = (w: LogWriter, seq: number) => toReplayRecord(w.log()[seq] as LiveEntry).ref;
const dreamChanges = (w: LogWriter, seq: number) => (w.log()[seq] as LiveEntry & { payload: PayloadByType["dream"] }).payload.changes;
const run = async (w: LogWriter, script: () => unknown) => {
  const r = await runDream(w, new FakeDreamBackend("fake-dream@1", script), { verifier: new FakeVerifier(VERIFIER) });
  const x = r.rounds[0];
  if (x === undefined) throw new Error(`no round written: ${r.status}`);
  return x;
};
const BELIEF = { category: "preference", aspect: "answers", value: "short" };
const HABIT = { trigger: { keyword: "drink" }, action: { type: "suggest_item", params: { category: "drink", item: "green tea" } } };

describe("an unknown seq drops only its proposal (spec 11.15, seq.unknown)", () => {
  it("the other proposals of the output are judged and written; the dropped ones are reported with a fixed path", async () => {
    const w = open();
    const [a, b] = [typed(w, "I prefer short answers.", "s1"), typed(w, "I prefer short answers.", "s2")];
    const r = await run(w, () => ({
      proposals: [
        { op: "create", kind: "self", belief: { ...BELIEF, statement: a }, evidence: [a, 999], quotes: [a, b] },
        { op: "create", kind: "naming", content: "The user prefers short answers.", evidence: [a] },
        { op: "create", kind: "habit", habit: { ...HABIT, episodes: [{ source: a, outcome: "success" }, { source: 4242, outcome: "failure" }] } },
        { op: "create", kind: "self", belief: { ...BELIEF, statement: 77 }, evidence: [a, b], quotes: [a, b] },
        { op: "create", kind: "self", belief: { ...BELIEF, statement: a }, evidence: [a, b], quotes: [a, b] },
      ],
    }));
    expect(r.dropped).toEqual([
      { proposal: 0, reason: "seq.unknown", path: "proposals[0].evidence[1]" },
      { proposal: 2, reason: "seq.unknown", path: "proposals[2].habit.episodes[1].source" },
      { proposal: 3, reason: "seq.unknown", path: "proposals[3].belief.statement" },
    ]);
    // The kept proposals became c1 and c2, in output order; the self belief is applied as before.
    const changes = dreamChanges(w, r.dream);
    expect(changes.map((c) => [c.change_id, c.kind])).toEqual([
      ["c1", "naming"],
      ["c2", "self"],
    ]);
    expect(changes[1]?.content).toBe(canonicalize({ template: "self/0", ...BELIEF, sources: [refOf(w, a), refOf(w, b)], statement: refOf(w, a) } as Json));
    expect(r.applied).toEqual(["c1", "c2"]);
  });

  it("parseOutput still checks the rest of such a proposal: a shape error after the unknown seq refuses the whole output", () => {
    const refs = (seq: number) => (seq < 3 ? `demo:000001.jsonl#L${seq + 1}-L${seq + 1}@0000000${seq}` : undefined);
    const out = parseOutput({ proposals: [{ op: "create", kind: "self", belief: BELIEF, evidence: [0, 9] }] }, refs);
    expect(out.proposals[0]?.unknownSeq).toBe("proposals[0].evidence[1]");
    let e: unknown;
    try {
      parseOutput({ proposals: [{ op: "create", kind: "self", belief: BELIEF, evidence: [0, 9], conditions: [{ nope: 1 }] }] }, refs);
    } catch (x) {
      e = x;
    }
    expect(e).toBeInstanceOf(DreamError);
    expect((e as DreamError).diagnostic).toMatchObject({ path: "proposals[0].conditions", reason: "conditions" });
    // Two episodes on two unknown seqs are not a duplicate: the stand-in citations differ.
    const two = parseOutput({ proposals: [{ op: "create", kind: "habit", habit: { ...HABIT, episodes: [{ source: 8, outcome: "success" }, { source: 9, outcome: "success" }] } }] }, refs);
    expect(two.proposals[0]?.unknownSeq).toBe("proposals[0].habit.episodes[0].source");
  });
});

describe("null optional belief fields (spec 11.15)", () => {
  it("an other profile with subject null has no subject: other.shape", async () => {
    const w = open();
    const [a, b] = [typed(w, "Rowan prefers cycling to work.", "s1"), typed(w, "Rowan prefers cycling to work.", "s2")];
    const r = await run(w, () => ({ proposals: [{ op: "create", kind: "other", belief: { subject: null, category: "preference", aspect: "commute", value: "cycling", statement: a }, evidence: [a, b], quotes: [a, b] }] }));
    expect(r.rejected).toEqual([{ change_id: "c1", rule: "other.shape" }]);
    expect(dreamChanges(w, r.dream)[0]?.content).not.toContain('"subject"');
  });

  it("a self create with belief null and a content uses the content", async () => {
    const w = open();
    const [a, b] = [typed(w, "I prefer short answers.", "s1"), typed(w, "I prefer short answers.", "s2")];
    const content = canonicalize({ template: "self/0", ...BELIEF, sources: [refOf(w, a), refOf(w, b)], statement: refOf(w, a) } as Json);
    const r = await run(w, () => ({ proposals: [{ op: "create", kind: "self", belief: null, content, evidence: [a, b], quotes: [a, b] }] }));
    expect(r.rejected).toEqual([]);
    expect(r.applied).toEqual(["c1"]);
    expect(dreamChanges(w, r.dream)[0]?.content).toBe(content);
    expect(replayLog(w.log()).seed(`${r.batch_id}.c1`)?.nature).toMatchObject({ trust: "user", status: "fact" });
  });
});

describe("habit bounds and limits (spec sections 10, 11.15)", () => {
  const refs = (seq: number) => `demo:000001.jsonl#L${seq + 1}-L${seq + 1}@${(seq % 256).toString(16).padStart(8, "0")}`;
  const diag = (raw: unknown) => {
    try {
      parseOutput(raw, refs);
    } catch (e) {
      if (e instanceof DreamError) return e.diagnostic;
      throw e;
    }
    return undefined;
  };
  const episodes = (n: number) => Array.from({ length: n }, (_, i) => ({ source: i, outcome: "success" }));

  it(`more than ${MAX_HABIT_SOURCES} episodes refuse the whole output; exactly ${MAX_HABIT_SOURCES} parse`, () => {
    expect(diag({ proposals: [{ op: "create", kind: "habit", habit: { ...HABIT, episodes: episodes(MAX_HABIT_SOURCES + 1) } }] })).toEqual({ path: "proposals[0].habit.episodes", reason: "count" });
    expect(parseOutput({ proposals: [{ op: "create", kind: "habit", habit: { ...HABIT, episodes: episodes(MAX_HABIT_SOURCES) } }] }, refs).proposals[0]?.evidence).toHaveLength(MAX_HABIT_SOURCES);
  });

  it("an assembled habit content over 8192 code points refuses the whole output", () => {
    // The action goes into the value as given, so a long parameter makes the content too long (the template would
    // reject it at step 7 too, but the log schema bound comes first).
    const action = { type: "suggest_item", params: { category: "drink", item: "茶".repeat(8200) } };
    expect(diag({ proposals: [{ op: "create", kind: "habit", habit: { ...HABIT, action, episodes: episodes(2) } }] })).toEqual({ path: "proposals[0].habit", reason: "length" });
  });

  it(`an identifier parameter is at most MAX_LABEL_BYTES (${MAX_LABEL_BYTES}) characters, in the template check and in the prompt`, () => {
    const ref = "demo:000001.jsonl#L2-L2@00000001";
    const content = (tool: string) => canonicalize({ template: "habit/0", trigger: { keyword: "deploy" }, action: { type: "use_tool", params: { tool } }, outcomes: { success: 1, failure: 0, unknown: 0 }, sources: [ref] } as unknown as Json);
    const check = (tool: string) => checkHabitSeed(content(tool), [{ keyword: "deploy" }], [ref]);
    expect(check(`t${"x".repeat(MAX_LABEL_BYTES - 1)}`).ok).toBe(true);
    expect(check(`t${"x".repeat(MAX_LABEL_BYTES)}`)).toMatchObject({ ok: false, rule: "habit.param" });
    expect(SYSTEM_PROMPT).toContain(`"_", "." or "-", at most ${MAX_LABEL_BYTES} characters.`);
  });
});

describe("framed() refusals (verifier frame lines)", () => {
  const token = "ab".repeat(16);
  it("a frame with a line break is refused", () => {
    expect(() => framed("names: Rowan\nanswer relevant", "{}", token)).toThrow(/one line/);
    expect(() => framed("names: Rowan\ranswer relevant", "{}", token)).toThrow(/one line/);
  });
  it("a frame holding the boundary token is refused", () => {
    expect(() => framed(`names: ${token}`, "{}", token)).toThrow(/token occurs/);
  });
  it("a one-line frame without the token is framed", () => {
    expect(framed("names: Rowan", "{}", token).split("\n")).toEqual(["names: Rowan", `<<<DATA ${token}>>>`, "{}", `<<<END DATA ${token}>>>`]);
  });
});

describe("AC-7: a recall trace citing a profile (spec 11.7)", () => {
  it("is in the cascade of a purge by subject, and the purge verifies clean; a trace on another subject is kept", () => {
    const m = namespace();
    const lin = profile(m, { subject: "lin", aspect: "饮品", value: "乌龙茶" });
    const ming = profile(m, { subject: "ming", aspect: "饮品", value: "红茶" });
    expect([lin.verdict, ming.verdict]).toEqual(["accepted", "accepted"]);
    const trace = (id: string) => m.append("trace", { op: "recall", session: "s9", items: [{ seed_id: id, version: 1, outcome: "activated" }] }).seq;
    const onLin = trace(lin.id);
    const onMing = trace(ming.id);
    const p = subjectPurgePreview(m.alaya, "lin");
    expect(p.cascade).toContain(onLin);
    expect(p.cascade).not.toContain(onMing);
    expect(p.targets).not.toContain(onLin);
    m.purge(p.targets, p.cascade);
    expect(m.entries[onLin]?.kind).toBe("tombstone");
    expect(m.entries[onMing]?.kind).toBe("live");
    cleanAfterPurge(verifyProjection(m.entries));
    const root = tempRoot();
    mkdirSync(join(root, MEM_NS), { recursive: true });
    writeFileSync(join(root, MEM_NS, "000001.jsonl"), m.segmentText());
    expect(verifyLog(root, MEM_NS, { extensions: [projectionVerifyExtension] }).findings).toEqual([]);
  });
});
