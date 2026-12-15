// No spread of unbounded arrays into call arguments: a
// session with 200,000 observations, an extension reporting 200,000 findings,
// a checkpoint with 200,000 anomalies, a user seed with 200,000 sources and a
// trace over 200,000 open seeds must not throw RangeError. All data is synthetic.
import { describe, expect, it } from "vitest";
import { Alaya } from "../src/alaya/index.js";
import type { ReplayRecord } from "../src/alaya/index.js";
import type { Json } from "../src/jcs.js";
import { LogWriter, verifyLog } from "../src/log/index.js";
import type { Finding, ProjectionVerifyResult } from "../src/log/index.js";
import { cascadeCheck, evaluateChange, perfumeCeiling } from "../src/rules.js";
import type { Change, LogEntry, Observation, PromotionContext, SeedState } from "../src/rules.js";
import { tempRoot } from "./fixtures/log/helpers.js";

const N = 200_000;

describe("unbounded arrays are not spread into calls", () => {
  it("perfumeCeiling over a session with 200,000 observations (no sources reported)", () => {
    const observations: Record<string, Observation> = {};
    for (let s = 0; s < N; s++) observations[String(s)] = { channel: "user", input_mode: "typed", session: "s1", content: "hello." } as Observation;
    const set = { observations, retracted: new Set<number>(), purged: new Set<number>() };
    expect(perfumeCeiling(set, N, { session: "s1", recalled: [] }, {})).toBe("user");
  });

  it("the verify ceiling audit replays a perfume after 200,000 observations of its session", () => {
    const a = new Alaya({ audit: true });
    const rec = (seq: number, type: string, payload: { [k: string]: Json }): ReplayRecord => ({ seq, type, ts: "2026-11-20T08:00:00.000Z", tombstone: false, payload, ref: `demo:000001.jsonl#L${seq + 1}-L${seq + 1}@00000000` });
    a.apply(rec(0, "config", { verifiers: [], detectors: ["code-match@1"], importance_threshold: 500 }));
    for (let s = 1; s <= N; s++) a.apply(rec(s, "observation", { channel: "user", input_mode: "typed", session: "s1", message_id: `m${s}`, content: "hello." }));
    const perfume = { input: { content: "hello.", cites: [1], suggested_kind: "naming" }, activity: { kind: "turn", session: "s1", recalled: [], ceiling: "user" }, computed: { importance: 700, importance_fn: "fixed@1" } };
    a.apply(rec(N + 1, "perfume", perfume));
    expect(a.ceilingExcess).toEqual([]);
    expect(a.seed(`p${N + 1}`)?.nature.trust).toBe("user");
  });

  it("verifyLog collects 200,000 findings from an extension", () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo");
    w.appendObservation({ channel: "user", input_mode: "typed", session: "s1", message_id: "m0", content: "hello." });
    w.close();
    const many: Finding<ProjectionVerifyResult>[] = Array.from({ length: N }, () => ({ result: "cascade_mismatch", segment: "000001.jsonl", line: 1, seq: 0, detail: "synthetic" }) as Finding<ProjectionVerifyResult>);
    const report = verifyLog(root, "demo", { extensions: [{ name: "many", run: () => many }] });
    expect(report.findings).toHaveLength(N);
  });

  it("Alaya.restore takes a checkpoint holding 200,000 anomalies and 200,000 ceiling excesses", () => {
    const records: ReplayRecord[] = [
      { seq: 0, type: "config", ts: "2026-11-20T08:00:00.000Z", tombstone: false, payload: { verifiers: [], detectors: ["code-match@1"], importance_threshold: 500 }, ref: "demo:000001.jsonl#L1-L1@00000000" },
    ];
    const base = new Alaya();
    for (const r of records) base.apply(r);
    const state = base.checkpointState();
    for (let s = 0; s < N; s++) {
      state.anomalies.push({ seq: s, rule: "synthetic", detail: "synthetic" });
      state.ceilingExcess.push({ seq: s, logged: "user", bound: "model" });
    }
    const a = Alaya.restore(records, state);
    expect(a.anomalies).toHaveLength(N);
    expect(a.ceilingExcess).toHaveLength(N);
  });

  it("evaluateChange checks the contradiction order of a user seed with 200,000 sources", () => {
    const observations: Record<string, Observation> = { "1": { channel: "user", input_mode: "typed", session: "s1", message_id: "m1", content: "hello." } as Observation };
    const sources = Array.from({ length: N }, (_, i) => i + 1);
    const seed: SeedState = { kind: "naming", trust: "user", realm: "observed", content: "hello.", sources, state: "active", version: 1 };
    const ctx: PromotionContext = { observations, retracted: new Set<number>(), purged: new Set<number>(), seeds: { s: seed }, checks: {}, configs: [] };
    const change: Change = { change_id: "c1", op: "invalidate", seed_id: "s", base_version: 1, target_content: "hello.", evidence: [1], contradicts: [1] };
    // The quoted contradiction (seq 1) is not newer than the seed's newest source (seq N).
    expect(evaluateChange(ctx, { batch_id: "b1", model: "m", ceiling: "user", seq: N + 10 }, change)).toEqual({ verdict: "rejected", rule: "contradiction.order" });
  });

  it("cascadeCheck runs the pigeonhole check over a trace that uses 200,000 open seeds", () => {
    const perfume = (seq: number, cite: number): LogEntry => ({
      seq,
      type: "perfume",
      payload: {
        input: { content: "hello.", cites: [cite], suggested_kind: "naming" },
        activity: { kind: "turn", session: "s1", recalled: [], ceiling: "user" },
        computed: { importance: 700, importance_fn: "fixed@1" },
      },
    });
    // Observation 1 is purged: the N perfumes citing it leave opaque seeds p3..p(N+2), which the final trace names.
    // Perfume N+3 cites live observation 2, so it may have reinforced any of them: each seed has one ambiguous version.
    const log: LogEntry[] = [
      { seq: 0, type: "config", payload: { verifiers: [], detectors: ["code-match@1"], importance_threshold: 500 } },
      { seq: 1, type: "observation", tombstone: true, payload: {} },
      { seq: 2, type: "observation", payload: { channel: "user", input_mode: "typed", session: "s1", message_id: "m2", content: "hello." } },
    ];
    for (let k = 0; k < N; k++) log.push(perfume(3 + k, 1));
    log.push(perfume(N + 3, 2));
    log.push({ seq: N + 4, type: "trace", payload: { items: Array.from({ length: N }, (_, k) => ({ seed_id: `p${3 + k}`, version: 2 })) } });
    const r = cascadeCheck(log, [1], []);
    // One ambiguous perfume explains at most one of the N versions the trace uses: the trace is an offender in every
    // attribution, and the perfume stays unverifiable.
    expect(r.offenders).toContain(N + 4);
    expect(r.unverifiable).toEqual([N + 3]);
  });
});
