// Differential test of the purge closure check (spec/README.md section 6). cascadeCheck now shares one lineage
// replay over the log across every purge chain (cascadeCheckChains); the replay never depended on which records a
// chain names. Its results must equal, record for record, the check as it was when each chain replayed the whole log
// itself (test/fixtures/rules/cascade-check-before.ts), including cascade_unverifiable, on random logs with purges,
// dream rewrites, purged switches, rollbacks, retracts and reinforcements. All data is synthetic.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Json } from "../src/jcs.js";
import { cascadeCheck, cascadeCheckChains, PURGEABLE } from "../src/rules.js";
import type { LogEntry } from "../src/rules.js";
import { generate } from "./fixtures/alaya/generate.js";
import { prng } from "./fixtures/log/helpers.js";
import { cascadeCheckBefore } from "./fixtures/rules/cascade-check-before.js";

interface Chain {
  targets: number[];
  cascade: number[];
}

/** What verifyProjection did with the old check: each record goes to the first chain that reports it. */
function firstChainsBefore(log: readonly LogEntry[], chains: readonly Chain[]): { offenders: [number, number][]; unverifiable: [number, number][] } {
  const offenders = new Map<number, number>();
  const unverifiable = new Map<number, number>();
  chains.forEach((c, i) => {
    const r = cascadeCheckBefore(log, c.targets, c.cascade);
    for (const q of r.offenders) if (!offenders.has(q)) offenders.set(q, i);
    for (const q of r.unverifiable) if (!unverifiable.has(q)) unverifiable.set(q, i);
  });
  return { offenders: sorted(offenders), unverifiable: sorted(unverifiable) };
}

const sorted = (m: ReadonlyMap<number, number>): [number, number][] => [...m].sort((a, b) => a[0] - b[0]);

const CONTENTS = ["用户喜欢喝茶", "用户住在北京", "Tea is fine."];
const TRUSTS = ["user", "tool", "file", "web", "model"] as const;

/** A random log of loosely formed records: honest and dishonest hosts alike, so every branch of the replay runs. */
function randomLog(r: () => number, n: number): LogEntry[] {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const chance = (p: number) => r() < p;
  const some = <T>(xs: readonly T[], max: number): T[] => (xs.length === 0 ? [] : Array.from({ length: Math.floor(r() * (max + 1)) }, () => pick(xs)));
  const log: LogEntry[] = [{ seq: 0, type: "config", payload: { verifiers: [], detectors: ["code-match@1"], importance_threshold: 200 + Math.floor(r() * 600) } }];
  const of = (type: string) => log.filter((e) => e.type === type).map((e) => e.seq);
  const seedIds = () => [...of("perfume").map((k) => `p${k}`), ...of("dream").flatMap((d, i) => [`b${i + 1}.c1`, `b${i + 1}.c2`]), "p999"];
  for (let seq = 1; seq < n; seq++) {
    const k = r();
    const obs = of("observation");
    let payload: Record<string, Json>;
    let type: string;
    if (k < 0.2 || obs.length === 0) {
      type = "observation";
      const user = chance(0.7);
      payload = { channel: user ? "user" : pick(TRUSTS), ...(user ? { input_mode: chance(0.85) ? "typed" : "pasted" } : {}), session: "s1", message_id: `m${seq}`, content: pick(CONTENTS) };
    } else if (k < 0.45) {
      type = "perfume";
      payload = {
        input: { content: pick(CONTENTS), cites: [...new Set([pick(obs), ...some(obs, 1)])], suggested_kind: chance(0.9) ? "naming" : "self" },
        activity: { kind: "turn", session: "s1", recalled: [], ceiling: pick(TRUSTS) },
        computed: { importance: Math.floor(r() * 1001), importance_fn: "fixed@1" },
      };
    } else if (k < 0.55) {
      type = "trace";
      payload = { items: some(seedIds(), 3).map((seed_id) => ({ seed_id, version: 1 + Math.floor(r() * 4) })) };
    } else if (k < 0.6) {
      type = "retract";
      payload = { target: pick([...obs, ...of("perfume")]) };
    } else if (k < 0.72) {
      type = "dream";
      const batch = of("dream").length + 1;
      const changes = Array.from({ length: Math.floor(r() * 3) }, (_, i): Json => {
        const op = pick(["create", "update", "invalidate"] as const);
        return {
          change_id: `c${i + 1}`,
          op,
          seed_id: op === "create" ? `b${batch}.c${i + 1}` : pick(seedIds()),
          base_version: op === "create" ? null : Math.floor(r() * 4),
          kind: "naming",
          content: pick(CONTENTS),
          evidence: some(obs, 2),
          ...(chance(0.3) ? { quotes: some(obs, 2) } : {}),
          ...(chance(0.2) ? { contradicts: some(obs, 1) } : {}),
          ...(chance(0.2) && of("check").length > 0 ? { relevance: pick(of("check")) } : {}),
          verdict: pick(["accepted", "accepted", "pending", "rejected"]),
        };
      });
      payload = { batch_id: `b${batch}`, ceiling: pick(TRUSTS), changes };
    } else if (k < 0.82 && of("dream").length > 0) {
      type = "switch";
      payload = { op: "switch", target: pick(of("dream")), applied: some(["c1", "c2"], 2) };
    } else if (k < 0.88 && log.some((e) => e.type === "switch")) {
      type = "switch";
      payload = { op: "rollback", target: pick(of("switch")), applied: some(seedIds(), 2) };
    } else if (k < 0.95) {
      type = "check";
      const earlier = log.map((e) => e.seq);
      payload = {
        check: "relevance",
        batch_id: `b${1 + Math.floor(r() * 4)}`,
        quotes: some(obs, 2),
        ...(chance(0.3) ? { dream: pick(earlier) } : {}),
        ...(chance(0.2) ? { request: pick(earlier), reply: pick(earlier) } : {}),
        ...(chance(0.2) ? { message: pick(earlier), corrected: pick(earlier) } : {}),
      };
    } else {
      type = "config";
      payload = { verifiers: [], detectors: [], importance_threshold: Math.floor(r() * 1000) };
    }
    log.push({ seq, type, payload });
  }
  return log;
}

/** Tombstone a random share of the purgeable records, then name them in 1 to 4 possibly overlapping chains. */
function purge(r: () => number, log: readonly LogEntry[], share: number): { log: LogEntry[]; chains: Chain[] } {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const gone = log.filter((e) => PURGEABLE.has(e.type) && r() < share).map((e) => e.seq);
  const out = log.map((e) => (gone.includes(e.seq) ? { seq: e.seq, type: e.type, payload: {}, tombstone: true } : e));
  if (gone.length === 0) return { log: out, chains: [] };
  const chains = Array.from({ length: 1 + Math.floor(r() * 4) }, () => {
    const named = gone.filter(() => r() < 0.5);
    // A chain may also name a live record or one past the end: cascadeCheck takes any S0.
    if (r() < 0.1) named.push(pick(log).seq);
    if (r() < 0.05) named.push(log.length + 3);
    const [first = pick(gone), ...rest] = named;
    return { targets: [first], cascade: rest };
  });
  return { log: out, chains };
}

function expectSame(log: readonly LogEntry[], chains: readonly Chain[]): void {
  for (const c of chains) expect(cascadeCheck(log, c.targets, c.cascade)).toEqual(cascadeCheckBefore(log, c.targets, c.cascade));
  const got = cascadeCheckChains(log, chains);
  expect({ offenders: sorted(got.offenders), unverifiable: sorted(got.unverifiable) }).toEqual(firstChainsBefore(log, chains));
}

/** Rules-level entries of a generated log (live payloads as written). */
const rulesLog = (seed: number, ops: number): LogEntry[] =>
  generate({ seed, ops }).entries.map((e) => (e.kind === "tombstone" ? { seq: e.seq, type: e.type, payload: {}, tombstone: true } : { seq: e.seq, type: e.type, payload: e.payload as unknown as Record<string, Json> }));

describe("cascadeCheck with a shared lineage replay matches the per-chain replay", () => {
  it("on 1500 random logs with purges", () => {
    const r = prng(20261217);
    let findings = 0;
    let unverifiable = 0;
    for (let i = 0; i < 1500; i++) {
      const { log, chains } = purge(r, randomLog(r, 20 + Math.floor(r() * 60)), 0.05 + r() * 0.3);
      expectSame(log, chains);
      const got = cascadeCheckChains(log, chains);
      findings += got.offenders.size;
      unverifiable += got.unverifiable.size;
    }
    // The comparison is not empty against empty: both kinds of result occur many times.
    expect(findings).toBeGreaterThan(500);
    expect(unverifiable).toBeGreaterThan(50);
  });

  it("on honest generated logs with random purges", () => {
    const r = prng(7);
    for (let seed = 1; seed <= 12; seed++) {
      const base = rulesLog(seed, 120);
      for (let i = 0; i < 8; i++) {
        const { log, chains } = purge(r, base, 0.02 + r() * 0.1);
        expectSame(log, chains);
      }
    }
  });

  it("on the spec vectors' logs, with their own S0 and with random chains", () => {
    const rules = JSON.parse(readFileSync(new URL("../spec/vectors/rules.json", import.meta.url), "utf8")) as {
      cascade: { verify: { log: LogEntry[]; targets: number[]; stored: number[] }[] };
    };
    const r = prng(3);
    for (const c of rules.cascade.verify) {
      expectSame(c.log, [{ targets: c.targets, cascade: c.stored }]);
      const gone = c.log.filter((e) => e.tombstone).map((e) => e.seq);
      for (let i = 0; i < 5 && gone.length > 0; i++) {
        const chains = Array.from({ length: 1 + Math.floor(r() * 3) }, () => {
          const named = gone.filter(() => r() < 0.5);
          return { targets: named.slice(0, 1), cascade: named.slice(1) };
        });
        expectSame(c.log, chains);
      }
    }
  });

  it("no chains, no work: an empty result", () => {
    const got = cascadeCheckChains(randomLog(prng(1), 40), []);
    expect(got.offenders.size + got.unverifiable.size).toBe(0);
  });
});
