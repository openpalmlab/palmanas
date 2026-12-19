// Replay time of a long log with many retractions (synthetic data). The log is built in blocks of 10 records: four
// typed observations, four perfumes that each create a seed citing one of them, a retract of the first block
// observation (its seed goes inactive) and a retract of the second perfume (the seed it created goes inactive), so
// retracts and seeds both grow with the log. Timed: a full projection replay (replayLog, Alaya.retract per retract)
// and the cascade check's lineage replay (cascadeCheck). CI runs one small log and checks the result; for the numbers
// in the PR, set PALMANAS_RETRACT_BENCH_RECORDS to a comma-separated list of record counts (e.g. 10000,100000). No
// timing is asserted: CI machines are too noisy for that.
import { describe, expect, it } from "vitest";
import { replayLog } from "../src/alaya/index.js";
import { cascadeCheck } from "../src/rules.js";
import type { LogEntry as RuleEntry } from "../src/rules.js";
import { MemLog } from "./fixtures/alaya/memlog.js";

const SIZES = (process.env.PALMANAS_RETRACT_BENCH_RECORDS ?? "1000").split(",").map(Number);

function build(records: number): MemLog {
  const m = new MemLog(1);
  m.config(500, []);
  for (let block = 0; m.nextSeq < records; block++) {
    const typed: number[] = [];
    for (let i = 0; i < 4; i++) typed.push(m.typed(`合成消息 ${block}-${i}`));
    const perfumes = typed.map((t, i) => m.perfume(`合成事实 ${block}-${i}`, [t]));
    m.retract(typed[0] as number);
    m.retract(perfumes[1] as number);
  }
  return m;
}

describe("replay time with many retractions", () => {
  it.each(SIZES)("a log of about %i records with retracts replays; timings printed", (records) => {
    const m = build(records);
    const blocks = m.entries.filter((e) => e.kind === "live" && e.type === "retract").length / 2;
    let t = performance.now();
    const alaya = replayLog(m.entries);
    const replayMs = performance.now() - t;
    const seeds = alaya.seeds();
    // Two of the four seeds of every block rest on a retracted record.
    expect(seeds.length).toBe(4 * blocks);
    expect(seeds.filter((s) => s.state === "active").length).toBe(2 * blocks);
    const log: RuleEntry[] = m.entries.map((e) => (e.kind === "tombstone" ? { seq: e.seq, type: e.type, payload: {}, tombstone: true } : { seq: e.seq, type: e.type, payload: e.payload as unknown as RuleEntry["payload"] }));
    t = performance.now();
    expect(cascadeCheck(log, [], [])).toEqual({ offenders: [], unverifiable: [] });
    const cascadeMs = performance.now() - t;
    console.log(`records ${m.nextSeq}, retracts ${2 * blocks}, seeds ${seeds.length}: replayLog ${replayMs.toFixed(0)} ms, cascadeCheck ${cascadeMs.toFixed(0)} ms`);
  });
});
