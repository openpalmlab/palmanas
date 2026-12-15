// Performance bounds of the seed projection replay (src/alaya), in the shape of test/rules-perf.test.ts: logs an
// agent can make long (many retracts, many purged observations) must replay in time linear in the log times the
// number of seeds. Each bound is far below what the array-lookup versions took. All data is synthetic.
import { describe, expect, it } from "vitest";
import { replay } from "../src/alaya/index.js";
import type { ReplayRecord } from "../src/alaya/index.js";

const rec = (seq: number, type: string, payload: object, tombstone = false): ReplayRecord =>
  ({
    seq,
    type,
    ts: "2026-11-20T08:00:00.000Z",
    ref: `demo:000001.jsonl#L${seq + 1}-L${seq + 1}@00000000`,
    payload: tombstone ? {} : payload,
    ...(tombstone ? { tombstone: true } : {}),
  }) as ReplayRecord;

const typed = (seq: number, content: string): ReplayRecord =>
  rec(seq, "observation", { channel: "user", input_mode: "typed", session: "s1", message_id: `m${seq}`, content });

const perfume = (seq: number, content: string, cites: number[]): ReplayRecord =>
  rec(seq, "perfume", {
    input: { content, cites, suggested_kind: "naming" },
    activity: { kind: "turn", session: "s1", sources: cites, recalled: [], ceiling: "user" },
    computed: { importance: 700, importance_fn: "fixed@1" },
  });

/**
 * `seeds` seeds of `width` sources each, then `n` observations and a retract of each. No retract touches a seed:
 * the replay still has to look at every seed per retract, but never at every earlier retraction.
 */
function retractLog(seeds: number, width: number, n: number): ReplayRecord[] {
  const log: ReplayRecord[] = [rec(0, "config", { verifiers: [], detectors: ["code-match@1"], importance_threshold: 500 })];
  let seq = 1;
  const sources: number[] = [];
  for (let i = 0; i < width; i++) {
    sources.push(seq);
    log.push(typed(seq++, "我喜欢喝茶。"));
  }
  for (let i = 0; i < seeds; i++) log.push(perfume(seq++, `用户喜欢喝茶${i}`, sources));
  const doomed: number[] = [];
  for (let i = 0; i < n; i++) {
    doomed.push(seq);
    log.push(typed(seq++, "嗯。"));
  }
  for (const t of doomed) log.push(rec(seq++, "retract", { target: t, reason: "incorrect", requested_by: "user" }));
  return log;
}

/**
 * `p` purged observations, then `n` perfumes citing `width` live observations and, last, the first purged one. Every
 * cite is looked up; the purged one makes each perfume cites.invalid, so no seed is created and the replay's work is
 * the lookups alone.
 */
function purgedLog(p: number, width: number, n: number): ReplayRecord[] {
  const log: ReplayRecord[] = [rec(0, "config", { verifiers: [], detectors: ["code-match@1"], importance_threshold: 500 })];
  let seq = 1;
  const cites: number[] = [];
  for (let i = 0; i < width; i++) {
    cites.push(seq);
    log.push(typed(seq++, "我喜欢喝茶。"));
  }
  const purged = seq;
  for (let i = 0; i < p; i++) log.push(rec(seq++, "observation", {}, true));
  for (let i = 0; i < n; i++) log.push(perfume(seq++, `用户喜欢喝茶${i}`, [...cites, purged]));
  return log;
}

describe("projection replay performance", () => {
  // Regression: retractions were an array, and every retract re-checked every seed's sources against all of them.
  // 200 seeds of 64 sources each took 9.9 s at 1500 retracts and 38 s at 3000.
  it.each([1500, 3000])("200 seeds of 64 sources each, then %i retracts, replay in linear time", (n) => {
    const log = retractLog(200, 64, n);
    const start = performance.now();
    const a = replay(log);
    const ms = performance.now() - start;
    expect(a.seeds().filter((s) => s.state === "active")).toHaveLength(200);
    expect(a.anomalies).toEqual([]);
    expect(ms).toBeLessThan(2000);
  });

  it("a retract still invalidates every seed resting on its target", () => {
    const log = retractLog(200, 64, 1);
    log.push(rec(log.length, "retract", { target: 1, reason: "incorrect", requested_by: "user" }));
    expect(replay(log).seeds().filter((s) => s.state === "active")).toEqual([]);
  });

  // Regression: purged observations were an array, looked up for every cite of every perfume.
  // As an array, 3000 + 3000 took 1.6 s and 4500 + 4500 took 3.5 s; with a set, about 0.1 s.
  it.each([4500, 6000])("%i purged observations, then as many perfumes citing 256 live observations and a purged one, replay in linear time", (n) => {
    const log = purgedLog(n, 256, n);
    const start = performance.now();
    const a = replay(log);
    const ms = performance.now() - start;
    expect(a.seeds()).toEqual([]);
    expect(a.anomalies.map((x) => x.rule)).toEqual(Array.from({ length: n }, () => "cites.invalid"));
    expect(ms).toBeLessThan(2000);
  });
});
