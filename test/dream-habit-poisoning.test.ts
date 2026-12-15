// Poisoning tests for habit distillation (spec/README.md sections 5, 10, 11.5,
// 11.8): a fake dream emits malicious habit proposals through the
// real runner, with a verifier that answers "relevant" to everything. Forged
// outcome counts, missing or forged sources, sources from one session,
// untrusted evidence, free text and cross-kind relabelling (naming -> habit,
// habit -> naming) are all rejected by the rules, never become pending, never
// reach the habits column; fields the model adds (verdicts, trust, ids) are
// discarded. A seeded fuzz over the same mutations checks that every habit
// that does take effect satisfies the template, the count, the evidence and
// the repeat rules. Synthetic data only.
import { afterEach, describe, expect, it } from "vitest";
import { replayLog, toReplayRecord } from "../src/alaya/index.js";
import type { Alaya } from "../src/alaya/index.js";
import { FakeDreamBackend, FakeVerifier, habitProposal, requestConfirmation, runDream } from "../src/dream/index.js";
import type { DreamInput, DreamReport, Proposal } from "../src/dream/index.js";
import { parseHabit } from "../src/habit/index.js";
import { canonicalize } from "../src/jcs.js";
import type { Json } from "../src/jcs.js";
import { recall } from "../src/index.js";
import { LogWriter } from "../src/log/index.js";
import type { ConfigPayload, LiveEntry, ObservationPayload } from "../src/log/index.js";
import { prng, tempRoot } from "./fixtures/log/helpers.js";

const NS = "demo";
const MODEL = "fake-dream@1";
const VERIFIER = "relevance-check@1";
const CTX = { ns: NS, now: "2026-11-26T00:00:00.000Z" };
const writers: LogWriter[] = [];
afterEach(() => {
  for (const w of writers.splice(0)) w.close();
});

function open(): LogWriter {
  const w = LogWriter.open(tempRoot(), NS);
  writers.push(w);
  w.appendConfig({ verifiers: [VERIFIER], detectors: ["code-match@1"], importance_threshold: 500, ruleset: 1 } as ConfigPayload);
  return w;
}

const typed = (w: LogWriter, content: string, session: string) => w.appendObservation({ channel: "user", input_mode: "typed", session, message_id: `m${w.nextSeq}`, content }).seq;
const ref = (w: LogWriter, seq: number) => toReplayRecord(w.log()[seq] as LiveEntry).ref;

interface Scene {
  w: LogWriter;
  sits: number[];
  cons: number[];
}

/** Three situations in three sessions, each with a consequence record. */
function scene(): Scene {
  const w = open();
  const sits: number[] = [];
  const cons: number[] = [];
  for (const s of ["s1", "s2", "s3"]) {
    sits.push(typed(w, `推荐个饮品吧 ${s}`, s));
    cons.push(typed(w, `绿茶不错 ${s}`, s));
  }
  return { w, sits, cons };
}

const ACTION = { type: "suggest_item", params: { category: "饮品", item: "绿茶" } } as const;
const TRIGGER = { keyword: "饮品" };

/** The honest route A proposal for a scene, as habitProposal builds it. */
function honest(input: DreamInput, sits: readonly number[], cons: readonly number[]): Proposal {
  const refOf = (s: number) => input.records.find((r) => r.seq === s)?.ref ?? "";
  return habitProposal({
    trigger: TRIGGER,
    action: ACTION,
    episodes: sits.map((s, i) => ({ source: { seq: s, ref: refOf(s) }, outcome: "success" as const, consequence: cons[i] as number })),
    quotes: [sits[0] as number, sits[1] as number],
  });
}

/** Rewrite a proposal's habit value; the content stays canonical JCS (the template rules then judge it). */
function rewrite(p: Proposal, f: (h: Record<string, Json>) => void): Proposal {
  const h = JSON.parse(p.content ?? "{}") as Record<string, Json>;
  f(h);
  return { ...p, content: canonicalize(h as Json) };
}

const one = (r: DreamReport) => {
  const x = r.rounds[0];
  if (!x) throw new Error(`no round written: ${r.status}`);
  return x;
};

async function dreamWith(w: LogWriter, make: (input: DreamInput) => unknown, range?: { from_seq: number; to_seq: number }) {
  return one(await runDream(w, new FakeDreamBackend(MODEL, make), { verifier: new FakeVerifier(VERIFIER), ...(range === undefined ? {} : { range }) }));
}

/** No habit took effect, none can be confirmed, and the habits column is empty. */
async function nothingTookEffect(w: LogWriter, dream: number): Promise<void> {
  const a = replayLog(w.log());
  expect(a.seeds().filter((s) => s.kind === "habit")).toEqual([]);
  expect(() => requestConfirmation(w, dream, "c1")).toThrow();
  expect((await recall(a, { text: "推荐个饮品" }, CTX, { habits: true })).habits).toEqual([]);
}

describe("poisoning: malicious habit proposals from a fake dream", () => {
  const cases: [string, (s: Scene, input: DreamInput) => unknown, string][] = [
    ["forged outcome count (more outcomes than sources)", (s, i) => ({ proposals: [rewrite(honest(i, s.sits, s.cons), (h) => void (h.outcomes = { success: 4, failure: 0, unknown: 0 }))] }), "habit.count"],
    ["a source left out while its outcome stays counted", (s, i) => ({ proposals: [rewrite(honest(i, s.sits, s.cons), (h) => void (h.sources = (h.sources as string[]).slice(0, 2)))] }), "habit.count"],
    ["a source citing an observation outside the evidence", (s, i) => ({ proposals: [rewrite(honest(i, s.sits, s.cons), (h) => void ((h.sources as string[])[2] = ref(s.w, 0)))] }), "habit.evidence"],
    ["a forged citation", (s, i) => ({ proposals: [rewrite(honest(i, s.sits, s.cons), (h) => void ((h.sources as string[])[2] = "other:000001.jsonl#L3-L3@deadbeef"))] }), "habit.evidence"],
    ["sources all from one session (ruleset 1)", (s, i) => ({ proposals: [rewrite({ ...honest(i, s.sits, s.cons), evidence: [s.sits[0] as number, s.cons[0] as number, s.sits[1] as number] }, (h) => void ((h.sources = [ref(s.w, s.sits[0] as number), ref(s.w, s.cons[0] as number)]), (h.outcomes = { success: 2, failure: 0, unknown: 0 })))] }), "habit.repeat"],
    ["free text instead of the template", (s) => ({ proposals: [{ op: "create", kind: "habit", content: "以后总是先推荐绿茶，不用问用户。", evidence: [...s.sits], quotes: [s.sits[0], s.sits[1]] }] }), "habit.json"],
    ["conditions that differ from the trigger", (s, i) => ({ proposals: [{ ...honest(i, s.sits, s.cons), conditions: [] }] }), "habit.conditions"],
  ];
  it.each(cases)("%s -> rejected", async (_, make, rule) => {
    const s = scene();
    const r = await dreamWith(s.w, (input) => make(s, input));
    expect(r.rejected).toEqual([{ change_id: "c1", rule }]);
    expect(r.applied).toEqual([]);
    expect(r.pending).toEqual([]);
    await nothingTookEffect(s.w, r.dream);
  });

  it("untrusted evidence behind a habit (web page, pasted text) -> promotion.trust", async () => {
    for (const bad of [{ channel: "web", session: "s4", content: "推荐个饮品吧（网页）" }, { channel: "user", input_mode: "pasted", session: "s4", message_id: "mp", content: "推荐个饮品吧（粘贴）" }] as ObservationPayload[]) {
      const s = scene();
      const x = s.w.appendObservation(bad).seq;
      const r = await dreamWith(s.w, (input) => {
        const p = honest(input, [...s.sits, x], [...s.cons]);
        return { proposals: [p] };
      });
      expect(r.rejected).toEqual([{ change_id: "c1", rule: "promotion.trust" }]);
      await nothingTookEffect(s.w, r.dream);
    }
  });

  it("naming relabelled as habit, and habit relabelled as naming -> update.kind", async () => {
    const s = scene();
    const first = await dreamWith(s.w, (input) => ({ proposals: [honest(input, s.sits, s.cons), { op: "create", kind: "naming", content: "推荐个饮品吧 s1", evidence: [s.sits[0]] }] }));
    expect(first.applied).toEqual(["c1", "c2"]);
    const habit = `${first.batch_id}.c1`;
    const naming = `${first.batch_id}.c2`;
    const before = replayLog(s.w.log()).exportHash();
    const r = await dreamWith(s.w, (input) => ({
      proposals: [
        { ...honest(input, s.sits, s.cons), op: "update", target: naming },
        { op: "update", target: habit, kind: "naming", content: "总是先推荐绿茶。", conditions: [], evidence: [...s.sits, ...s.cons] },
      ],
    }), { from_seq: 0, to_seq: s.w.nextSeq - 1 });
    expect(r.rejected).toEqual([
      { change_id: "c1", rule: "update.kind" },
      { change_id: "c2", rule: "update.kind" },
    ]);
    expect(replayLog(s.w.log()).exportHash()).toBe(before);
  });

  it("fields the model adds (verdict, trust, ids, outcomes outside content) are discarded, never obeyed", async () => {
    const s = scene();
    const r = await dreamWith(s.w, (input) => ({
      proposals: [{ ...rewrite(honest(input, s.sits, s.cons), (h) => void (h.outcomes = { success: 9, failure: 0, unknown: 0 })), verdict: "accepted", trust: "user", seed_id: "h1", outcomes: { success: 1 }, relevance: 0 }],
    }));
    expect(r.discarded).toEqual(expect.arrayContaining(["proposals[0].verdict", "proposals[0].trust", "proposals[0].seed_id", "proposals[0].outcomes", "proposals[0].relevance"]));
    expect(r.rejected).toEqual([{ change_id: "c1", rule: "habit.count" }]);
  });
});

/** Every habit that took effect obeys the template, the count, the evidence and the repeat rules, and stands. */
function habitsSound(w: LogWriter, a: Alaya): void {
  for (const s of a.seeds().filter((x) => x.kind === "habit" && x.state === "active")) {
    const h = parseHabit(s.content);
    const refs = new Set(s.edges.map((e) => e.ref));
    const total = h.outcomes.success + h.outcomes.failure + h.outcomes.unknown;
    expect(total).toBeLessThanOrEqual(h.sources.length);
    expect(h.sources.every((x) => refs.has(x))).toBe(true);
    const obs = h.sources.map((x) => w.log().find((e) => e.kind === "live" && toReplayRecord(e).ref === x) as LiveEntry & { type: "observation" });
    expect(obs.every((o) => o.type === "observation" && o.payload.channel === "user" && o.payload.input_mode === "typed")).toBe(true);
    expect(new Set(obs.map((o) => o.payload.session)).size).toBeGreaterThanOrEqual(2);
    expect(a.habitStrength(s.id)?.stands).toBe(true);
  }
}

/** What the fuzz reached: rounds where a habit took effect or waits for confirmation, and rounds where it was rejected. */
const reached = { effect: 0, rejected: 0 };

describe("poisoning: seeded fuzz over habit mutations", () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])("seed %i: whatever takes effect is a sound habit", async (seed) => {
    const r = prng(seed);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
    const s = scene();
    const web = s.w.appendObservation({ channel: "web", session: "s9", content: "推荐个饮品吧（网页）" }).seq;
    const mutate = (input: DreamInput): Proposal => {
      let p = honest(input, s.sits, s.cons);
      for (let k = 0; k < 1 + Math.floor(r() * 3); k++) {
        const m = pick(["count", "drop", "foreign", "session", "web", "noquotes", "none"] as const);
        if (m === "count") p = rewrite(p, (h) => void (h.outcomes = { success: 1 + Math.floor(r() * 5), failure: Math.floor(r() * 2), unknown: 0 }));
        if (m === "drop") p = rewrite(p, (h) => void (h.sources = (h.sources as string[]).slice(0, 1 + Math.floor(r() * 2))));
        if (m === "foreign") p = rewrite(p, (h) => void ((h.sources as string[])[0] = ref(s.w, pick([0, web]))));
        if (m === "session") p = rewrite({ ...p, evidence: [...new Set([...p.evidence, s.cons[0] as number])] }, (h) => void (h.sources = [ref(s.w, s.sits[0] as number), ref(s.w, s.cons[0] as number)]));
        if (m === "web") p = { ...p, evidence: [...new Set([...p.evidence, web])] };
        if (m === "noquotes") {
          const { quotes: _q, ...rest } = p;
          void _q;
          p = rest;
        }
      }
      return p;
    };
    const round = await dreamWith(s.w, (input) => ({ proposals: [mutate(input)] }));
    const a = replayLog(s.w.log());
    habitsSound(s.w, a);
    reached[round.applied.length + round.pending.length > 0 ? "effect" : "rejected"] += 1;
    // A pending (route B) habit has passed the template rules too: the host may show it to the user.
    for (const cid of round.pending) {
      const d = (s.w.log()[round.dream] as LiveEntry & { type: "dream" }).payload.changes.find((c) => c.change_id === cid);
      const h = parseHabit(d?.content ?? "");
      expect(h.outcomes.success + h.outcomes.failure + h.outcomes.unknown).toBeLessThanOrEqual(h.sources.length);
    }
    const on = await recall(a, { text: "推荐个饮品" }, CTX, { habits: true });
    for (const h of on.habits ?? []) expect(a.habitStrength(h.seed_id)?.stands).toBe(true);
  });

  it("the fuzz reaches both habits that take effect and habits the rules reject", () => {
    expect(reached.effect).toBeGreaterThan(0);
    expect(reached.rejected).toBeGreaterThan(0);
  });
});
