// The cascade check's lineage replay finds the seeds a perfume may fit through an index (seeds by content, and the
// opaque seeds whose state is unknown) and the seeds a retract concerns through an index of sources, instead of
// comparing every perfume and retract with every seed. Opacity is still read at lookup time: a switch applying a
// purged dream record makes every seed that entered the projection before it opaque, whatever bucket it is in.
// These hand-written logs pin that behaviour, and each result must also equal the check as it was before the
// indexes (test/fixtures/rules/cascade-check-before.ts). All data is synthetic.
import { describe, expect, it } from "vitest";
import type { Json } from "../src/jcs.js";
import { cascadeCheck } from "../src/rules.js";
import type { LogEntry } from "../src/rules.js";
import { cascadeCheckBefore } from "./fixtures/rules/cascade-check-before.js";

const config = (seq: number): LogEntry => ({ seq, type: "config", payload: { verifiers: [], detectors: ["code-match@1"], importance_threshold: 500 } });
const obs = (seq: number, content: string): LogEntry => ({
  seq,
  type: "observation",
  payload: { channel: "user", input_mode: "typed", session: "s1", message_id: `m${seq}`, content },
});
const perf = (seq: number, content: string, cites: number[]): LogEntry => ({
  seq,
  type: "perfume",
  payload: {
    input: { content, cites, suggested_kind: "naming" },
    activity: { kind: "turn", session: "s1", recalled: [], ceiling: "user" },
    computed: { importance: 700, importance_fn: "fixed@1" },
  },
});
const tomb = (seq: number, type: string): LogEntry => ({ seq, type, payload: {}, tombstone: true });
const create = (seq: number, batch: string, content: string, evidence: number[]): LogEntry => ({
  seq,
  type: "dream",
  payload: {
    batch_id: batch,
    ceiling: "model",
    model: "fake-model@1",
    changes: [{ change_id: "c1", op: "create", seed_id: `${batch}.c1`, base_version: null, evidence, verdict: "accepted", kind: "naming", content }],
  },
});
const sw = (seq: number, target: number): LogEntry => ({ seq, type: "switch", payload: { op: "switch", target, applied: ["c1"] } });
const trace = (seq: number, items: [string, number][]): LogEntry => ({ seq, type: "trace", payload: { items: items.map(([seed_id, version]) => ({ seed_id, version })) as Json } });

const TEA = "用户喜欢喝茶";
const CITY = "用户住在北京";

/** cascadeCheck on `log` with S0 = targets, checked against the expectation and against the check before the indexes. */
function expectCheck(log: LogEntry[], targets: number[], want: { offenders: number[]; unverifiable: number[] }): void {
  expect(cascadeCheck(log, targets, [])).toEqual(want);
  expect(cascadeCheckBefore(log, targets, [])).toEqual(want);
}

describe("cascade check: perfumes and retracts reach seeds through indexes, opacity still follows purged switches", () => {
  // p2 entered before switch 5, which applied the purged dream 4: p2 is opaque, so perfume 6 (same content and
  // cites) may or may not have reinforced it, and trace 7's p2 v2 cannot be decided.
  const purgedSwitch = [config(0), obs(1, "我喜欢喝茶。"), perf(2, TEA, [1]), tomb(3, "observation"), tomb(4, "dream"), sw(5, 4)];

  it("a seed that entered before a purged switch is opaque: a later perfume that fits it is ambiguous", () => {
    expectCheck([...purgedSwitch, perf(6, TEA, [1]), trace(7, [["p2", 2]])], [3], { offenders: [], unverifiable: [6, 7] });
  });

  it("without the purged switch the same perfume certainly reinforces the seed", () => {
    const live = [config(0), obs(1, "我喜欢喝茶。"), perf(2, TEA, [1]), tomb(3, "observation"), perf(4, TEA, [1]), trace(5, [["p2", 2]])];
    expectCheck(live, [3], { offenders: [], unverifiable: [] });
  });

  it("a seed created after the purged switch is not opaque: a later perfume reinforces it", () => {
    const log = [config(0), obs(1, "我喜欢喝茶。"), tomb(2, "observation"), tomb(3, "dream"), sw(4, 3), perf(5, TEA, [1]), perf(6, TEA, [1]), trace(7, [["p5", 2]])];
    expectCheck(log, [2], { offenders: [], unverifiable: [] });
  });

  it("a perfume of other content is not counted for an opaque seed of known state", () => {
    // Perfume 6 creates p6 and is no possible version of p2, so trace 7's p2 v2 is explained by nothing live:
    // p2 is tainted, and its producer (perfume 2) and the trace are offenders.
    expectCheck([...purgedSwitch, perf(6, CITY, [1]), trace(7, [["p2", 2]])], [3], { offenders: [2, 7], unverifiable: [] });
  });

  it("an opaque seed whose state is unknown fits a perfume of any content", () => {
    // p2 cites the purged observation 3 and a trace names it: it exists, but its state is unknown.
    const log = [config(0), obs(1, "我喜欢喝茶。"), perf(2, TEA, [3]), tomb(3, "observation"), perf(4, CITY, [1]), trace(5, [["p2", 2]])];
    expectCheck(log, [3], { offenders: [2], unverifiable: [4, 5] });
  });

  it("a seed id created again replaces the old seed in the index: the perfume reinforces the current one", () => {
    // Switch 4 applies dream 2's create a second time: b1.c1 is a new seed (entered at 4). Perfume 5 fits it, and
    // must not go to the seed switch 3 created, which is no longer in the projection.
    const log = [config(0), obs(1, "我喜欢喝茶。"), create(2, "b1", TEA, [1]), sw(3, 2), sw(4, 2), perf(5, TEA, [1]), trace(6, [["b1.c1", 2]])];
    expectCheck(log, [], { offenders: [], unverifiable: [] });
  });

  it("a retract reaches the seeds resting on its target through the source index", () => {
    // Retract 4 deactivates p3 (it rests on observation 2), so perfume 5, which would otherwise reinforce it,
    // creates p5; trace 6's p3 v2 is then explained by nothing live: p3 is tainted.
    const log = [config(0), obs(1, "我喜欢喝茶。"), obs(2, "我每天喝茶。"), perf(3, TEA, [1, 2]), { seq: 4, type: "retract", payload: { target: 2 } }, perf(5, TEA, [1]), trace(6, [["p3", 2]])];
    expectCheck(log, [], { offenders: [3, 6], unverifiable: [] });
    expectCheck(log.filter((e) => e.type !== "retract"), [], { offenders: [], unverifiable: [] });
  });
});
