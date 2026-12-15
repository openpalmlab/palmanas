// Performance bounds of the purge closure check (spec/README.md section 6), kept apart from the rule vectors so
// these larger logs run in their own file. Each bound is far below what the quadratic or worse versions took.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { cascadeCheck } from "../src/rules.js";
import type { LogEntry } from "../src/rules.js";

const rules = JSON.parse(readFileSync(new URL("../spec/vectors/rules.json", import.meta.url), "utf8")) as {
  cascade: { verify: { name: string; log: LogEntry[] }[] };
};

describe("cascade check performance", () => {
  // The replay must stay linear in the number of ambiguous perfumes (an agent can write any number).
  const tie = rules.cascade.verify.find((c) => c.name.startsWith("Tie: a perfume fits an opaque seed and a later certain seed; trace uses the opaque"));
  const ambiguousLog = (n: number): LogEntry[] => {
    if (!tie) throw new Error("Tie vector missing");
    const head = tie.log.filter((e) => e.seq <= 8);
    const perfume = head.find((e) => e.seq === 8);
    if (!perfume) throw new Error("Tie vector has no perfume 8");
    const more = Array.from({ length: n - 1 }, (_, i) => ({ ...perfume, seq: 9 + i }));
    const end = 8 + n;
    return [
      ...head,
      ...more,
      { seq: end, type: "trace", payload: { items: [{ seed_id: "p2", version: 2 }] } },
      { seq: end + 1, type: "trace", payload: { items: [{ seed_id: "b2.c1", version: n + 2 }] } },
    ];
  };
  it.each([800, 1600, 2400, 5000])("%i ambiguous perfumes verify in well under a second", (n) => {
    const log = ambiguousLog(n);
    const start = performance.now();
    const r = cascadeCheck(log, [3], [4]);
    const ms = performance.now() - start;
    // n ambiguous perfumes explain at most n versions over p2 v2 and b2.c1 v(n+2): b2.c1 is proven tainted.
    expect(r.offenders).toEqual([6, 8 + n + 1]);
    expect(r.unverifiable.length).toBeGreaterThan(0);
    expect(ms).toBeLessThan(1000);
  });
  // Two disjoint groups of ambiguous perfumes and many traces that use both seeds. Each trace may run
  // the pigeonhole check over both groups; its total work is capped, so verify stays linear.
  const disjointLog = (half: number, traces: number): LogEntry[] => {
    const obs = (seq: number, content: string): LogEntry => ({
      seq,
      type: "observation",
      payload: { channel: "user", input_mode: "typed", session: "s1", message_id: `m${seq}`, content },
    });
    const perfume = (seq: number, content: string, cite: number): LogEntry => ({
      seq,
      type: "perfume",
      payload: {
        input: { content, cites: [cite], suggested_kind: "naming" },
        activity: { kind: "turn", session: "s1", recalled: [], ceiling: "user" },
        computed: { importance: 700, importance_fn: "fixed@1" },
      },
    });
    const log: LogEntry[] = [
      { seq: 0, type: "config", payload: { verifiers: [], detectors: ["code-match@1"], importance_threshold: 500 } },
      obs(1, "我喜欢喝茶。"),
      obs(2, "我住在北京。"),
      perfume(3, "用户喜欢喝茶", 1),
      perfume(4, "用户住在北京", 2),
      { seq: 5, type: "observation", tombstone: true, payload: {} },
      { seq: 6, type: "dream", tombstone: true, payload: {} },
      { seq: 7, type: "switch", payload: { op: "switch", target: 6, applied: ["c1"] } },
    ];
    let seq = 8;
    for (let i = 0; i < half; i++) log.push(perfume(seq++, "用户喜欢喝茶", 1));
    for (let i = 0; i < half; i++) log.push(perfume(seq++, "用户住在北京", 2));
    for (let i = 0; i < traces; i++) {
      log.push({ seq: seq++, type: "trace", payload: { items: [{ seed_id: "p3", version: 1 + half }, { seed_id: "p4", version: 1 + half }] } });
    }
    return log;
  };
  it.each([
    [600, 1200],
    [5000, 10000],
  ])("two disjoint groups of %i ambiguous perfumes each, then %i two-seed traces, verify in linear time", (half, traces) => {
    const log = disjointLog(half, traces);
    const start = performance.now();
    const r = cascadeCheck(log, [5], [6]);
    const ms = performance.now() - start;
    // Each group explains its own seed's versions exactly: honest, so nothing is proven missing.
    expect(r.offenders).toEqual([]);
    expect(r.unverifiable.length).toBe(2 * half + traces);
    expect(ms).toBeLessThan(2000);
  });
  // Switches applying purged dream records snapshot nothing, so K seeds and M such switches stay
  // linear (a snapshot of every seed per switch took 10 s and 2 GB at K = M = 4000 and threw at 6000).
  const purgedSwitchLog = (k: number, m: number): LogEntry[] => {
    const log: LogEntry[] = [
      { seq: 0, type: "config", payload: { verifiers: [], detectors: ["code-match@1"], importance_threshold: 500 } },
      { seq: 1, type: "observation", payload: { channel: "user", input_mode: "typed", session: "s1", message_id: "m1", content: "我喜欢喝茶。" } },
    ];
    let seq = 2;
    for (let i = 0; i < k; i++) {
      log.push({
        seq: seq++,
        type: "perfume",
        payload: {
          input: { content: `用户喜欢喝茶${i}`, cites: [1], suggested_kind: "naming" },
          activity: { kind: "turn", session: "s1", recalled: [], ceiling: "user" },
          computed: { importance: 700, importance_fn: "fixed@1" },
        },
      });
    }
    for (let j = 0; j < m; j++) {
      const dream = seq++;
      log.push({ seq: dream, type: "dream", tombstone: true, payload: {} });
      log.push({ seq: seq++, type: "switch", payload: { op: "switch", target: dream, applied: ["c1"] } });
    }
    return log;
  };
  it.each([4000, 6000])("%i seeds and as many switches applying purged dream records verify without per-switch snapshots", (n) => {
    const log = purgedSwitchLog(n, n);
    const purged = log.filter((e) => e.tombstone).map((e) => e.seq);
    const start = performance.now();
    const r = cascadeCheck(log, purged, []);
    const ms = performance.now() - start;
    expect(r).toEqual({ offenders: [], unverifiable: [] });
    expect(ms).toBeLessThan(2000);
  });
  // Retractions are looked up in a set. Many retractions with wide sources or evidence stayed quadratic
  // when they were an array (one seed with 256 sources rolled back N times, or N dreams with 256 evidence each).
  const obsEntry = (seq: number): LogEntry => ({
    seq,
    type: "observation",
    payload: { channel: "user", input_mode: "typed", session: "s1", message_id: `m${seq}`, content: "我喜欢喝茶。" },
  });
  const wideLog = (r: number, n: number, rollbacks: boolean): LogEntry[] => {
    const log: LogEntry[] = [{ seq: 0, type: "config", payload: { verifiers: [], detectors: ["code-match@1"], importance_threshold: 500 } }];
    let seq = 1;
    const sources: number[] = [];
    for (let i = 0; i < 256; i++) {
      sources.push(seq);
      log.push(obsEntry(seq++));
    }
    const doomed: number[] = [];
    for (let i = 0; i < r; i++) {
      doomed.push(seq);
      log.push(obsEntry(seq++));
    }
    for (const t of doomed) log.push({ seq: seq++, type: "retract", payload: { target: t, reason: "user_request", requested_by: "user" } });
    const dream = (b: number) => ({
      seq: seq++,
      type: "dream",
      payload: { batch_id: `b${b}`, ceiling: "user", changes: [{ change_id: "c1", op: "create", seed_id: `b${b}.c1`, base_version: null, evidence: sources, verdict: "accepted", kind: "naming", content: "用户喜欢喝茶" }] },
    });
    if (rollbacks) {
      const d = dream(1);
      log.push(d);
      let prev = seq;
      log.push({ seq: seq++, type: "switch", payload: { op: "switch", target: d.seq, applied: ["c1"] } });
      for (let i = 0; i < n; i++) {
        const at = seq++;
        log.push({ seq: at, type: "switch", payload: { op: "rollback", target: prev, applied: ["b1.c1"] } });
        prev = at;
      }
    } else {
      for (let b = 1; b <= n; b++) {
        const d = dream(b);
        log.push(d);
        log.push({ seq: seq++, type: "switch", payload: { op: "switch", target: d.seq, applied: ["c1"] } });
      }
    }
    return log;
  };
  // With an array, 6000 + 6000 took 6 s (rollbacks) and 19 s (dreams); the dream shape is still linear work over its
  // 256 evidence per dream (nature derivation), so it runs at 3000 (about 12k lines) with the same 2 s bound.
  it.each([
    ["rollbacks of a seed with 256 sources", 6000, true],
    ["dreams with 256 evidence each", 3000, false],
  ] as const)("retractions, then as many %s, verify in linear time", (_name, n, rollbacks) => {
    const log = wideLog(n, n, rollbacks);
    const start = performance.now();
    const r = cascadeCheck(log, [], []);
    const ms = performance.now() - start;
    expect(r).toEqual({ offenders: [], unverifiable: [] });
    expect(ms).toBeLessThan(2000);
  });
  // Purged observations are looked up in a set too. As an array, the dream shape above with the
  // retractions replaced by purged observations took 2 s at 3000 and 4 s at 4500.
  const purgedWideLog = (p: number, n: number): LogEntry[] => {
    const log = wideLog(0, n, false);
    const at = 257; // after the config and the 256 sources
    const purged: LogEntry[] = Array.from({ length: p }, (_, i) => ({ seq: at + i, type: "observation", tombstone: true, payload: {} }));
    const shift = (e: LogEntry): LogEntry =>
      e.type === "dream"
        ? { ...e, seq: e.seq + p }
        : e.type === "switch"
          ? { ...e, seq: e.seq + p, payload: { ...e.payload, target: Number(e.payload.target) + p } }
          : e;
    return [...log.slice(0, at), ...purged, ...log.slice(at).map(shift)];
  };
  it.each([4500])("%i purged observations, then as many dreams with 256 evidence each, verify in linear time", (n) => {
    const log = purgedWideLog(n, n);
    const purged = log.filter((e) => e.tombstone).map((e) => e.seq);
    const start = performance.now();
    const r = cascadeCheck(log, purged, []);
    const ms = performance.now() - start;
    expect(r).toEqual({ offenders: [], unverifiable: [] });
    expect(ms).toBeLessThan(2000);
  });
});
