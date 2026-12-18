// Startup verify time on a long log with purges, dreams and seeds (synthetic data). This is the check a writing MCP
// server runs once when it opens a namespace (verifyLog with the projection extension). The log is built in blocks
// of 47 records: 38 typed observations, 2 tool observations, 5 perfumes that each create a seed, one purge chain
// naming one uncited tool observation with an empty cascade, and one dream record; one dream in ten creates a seed
// and is switched in, the rest are empty batches. CI runs one small log and checks only that it verifies clean; the
// timings are printed. For the numbers in the PR, set PALMANAS_VERIFY_BENCH_RECORDS to a comma-separated list of
// record counts (e.g. 10000,25000,50000,100000). No timing is asserted: CI machines are too noisy for that.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { projectionVerifyExtension, toReplayRecord, verifyProjection } from "../src/alaya/index.js";
import type { Alaya } from "../src/alaya/index.js";
import { planPurgeParts, segmentName, verifyLog } from "../src/log/index.js";
import type { LogEntry } from "../src/log/index.js";
import { cascadeCheck } from "../src/rules.js";
import type { LogEntry as RuleEntry } from "../src/rules.js";
import { NS, MemLog } from "./fixtures/alaya/memlog.js";
import { tempRoot } from "./fixtures/log/helpers.js";

const SIZES = (process.env.PALMANAS_VERIFY_BENCH_RECORDS ?? "1000").split(",").map(Number);

/**
 * A tool observation that a later purge will clear. The host's projection sees it as a tombstone from the start, so
 * the purge does not leave the projection stale and the build needs no full replay per purge (which would make
 * building the log itself quadratic). Nothing cites it, so the projection is the same either way.
 */
function doomedObs(m: MemLog): number {
  const alaya = m.alaya;
  m.alaya = { apply: () => undefined } as unknown as Alaya;
  const e = m.append("observation", { channel: "tool", session: "s1", content: "build ok" });
  m.alaya = alaya;
  alaya.apply(toReplayRecord({ kind: "tombstone", type: e.type, seq: e.seq, header: e.header, purgedBy: 0, segment: e.segment, line: e.line }));
  return e.seq;
}

/** A purge chain naming `target` with an empty cascade, and the tombstone the writer then writes. */
function purgeOne(m: MemLog, target: number, n: number): void {
  const [head] = planPurgeParts(`pg${n}`, { targets: [target], cascade: [], reason: "user_request", requested_by: "user" });
  if (!head) throw new Error("no purge head");
  const seq = m.append("purge", head).seq;
  const e = m.entries[target] as LogEntry;
  m.entries[target] = { kind: "tombstone", type: e.type, seq: e.seq, header: e.header, purgedBy: seq, segment: e.segment, line: e.line };
}

function build(records: number): MemLog {
  const m = new MemLog(1);
  m.config(500, []);
  for (let block = 0; m.nextSeq < records; block++) {
    const typed: number[] = [];
    for (let i = 0; i < 38; i++) typed.push(m.typed(`合成消息 ${block}-${i}`, `s${1 + (i % 4)}`));
    const tool = doomedObs(m);
    m.obs({ channel: "tool", session: "s1", content: "build ok" });
    for (let i = 0; i < 5; i++) m.perfume(`合成事实 ${block}-${i}`, [typed[i * 7] as number]);
    purgeOne(m, tool, block + 1);
    const real = block % 10 === 0;
    const batch = m.alaya.nextBatchId();
    const evidence = [typed[37] as number];
    const changes = real ? [{ op: "create" as const, seed_id: `${batch}.c1`, base_version: null, kind: "naming" as const, content: `合成消息 ${block}-37`, conditions: [], evidence }] : [];
    const d = m.dream(changes, { from: m.nextSeq - 2 });
    if (real && m.alaya.planSwitch(d).applied.length > 0) m.switch(d);
  }
  return m;
}

describe("startup verify time", () => {
  it.each(SIZES)("a log of about %i records with purges verifies clean; timings printed", (records) => {
    const m = build(records);
    const root = tempRoot();
    mkdirSync(join(root, NS), { recursive: true });
    writeFileSync(join(root, NS, segmentName(1)), m.segmentText());
    const purges = m.entries.filter((e) => e.kind === "live" && e.type === "purge").length;
    const seeds = m.alaya.seeds().length;
    let t = performance.now();
    const projection = verifyProjection(m.entries);
    const projectionMs = performance.now() - t;
    t = performance.now();
    const report = verifyLog(root, NS, { extensions: [projectionVerifyExtension] });
    const verifyMs = performance.now() - t;
    expect(projection.findings).toEqual([]);
    expect(projection.ceilings).toEqual([]);
    expect(report.findings).toEqual([]);
    // One purge chain's closure check alone: the old verify ran one per chain.
    const log: RuleEntry[] = m.entries.map((e) => (e.kind === "tombstone" ? { seq: e.seq, type: e.type, payload: {}, tombstone: true } : { seq: e.seq, type: e.type, payload: e.payload as unknown as RuleEntry["payload"] }));
    const target = m.entries.find((e) => e.kind === "tombstone")?.seq ?? 0;
    t = performance.now();
    expect(cascadeCheck(log, [target], [])).toEqual({ offenders: [], unverifiable: [] });
    const oneMs = performance.now() - t;
    console.log(`records ${m.nextSeq}, purge chains ${purges}, seeds ${seeds}: verifyProjection ${projectionMs.toFixed(0)} ms, verifyLog (log + projection) ${verifyMs.toFixed(0)} ms, one chain's cascadeCheck ${oneMs.toFixed(0)} ms`);
  });
});
