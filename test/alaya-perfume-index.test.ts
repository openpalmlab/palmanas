// A perfume finds the seed it reinforces through an index over seed content, and the ceiling audit of a perfume
// reads the trust of the seeds it recalled only. Both replaced full scans over every seed, which made replay
// quadratic in the number of seeds. This file keeps the scans as the reference: a projection whose two lookups are
// swapped back for them is replayed record by record beside the indexed one, over random logs (an honest host's,
// and logs with a few contents shared by many perfumes and dream changes, empty content, retracts, rollbacks and
// purges), and the two must hold the same derived state after every record. Checkpoint restores are compared too.
// All data is synthetic.
import { describe, expect, it } from "vitest";
import { Alaya, toReplayRecord } from "../src/alaya/index.js";
import type { AlayaOptions, ReplayRecord } from "../src/alaya/index.js";
import type { Json } from "../src/jcs.js";
import type { DreamChange, LiveEntry, LogEntry, PayloadByType } from "../src/log/index.js";
import { reinforces } from "../src/rules.js";
import type { Nature, SeedState, Trust } from "../src/rules.js";
import { generate } from "./fixtures/alaya/generate.js";
import { MemLog } from "./fixtures/alaya/memlog.js";
import { prng } from "./fixtures/log/helpers.js";

interface SeedLike {
  id: string;
  content: string;
  nature: Nature;
}

/** The private parts of Alaya the reference scans replace (TypeScript privacy is compile-time only). */
interface Internals {
  seedMap: Map<string, SeedLike>;
  stateOf(s: SeedLike): SeedState;
  reinforcedBy(content: string, cites: readonly number[], nature: Nature): SeedLike | undefined;
  seedTrust(recalled: readonly string[] | undefined): Record<string, Trust>;
}

interface ScanStats {
  reinforced: number;
  /** Reinforcements made while more than one seed held the perfume's content. */
  shared: number;
  /** Reinforcements of a seed a dream created. */
  dreamSeed: number;
  /** Reinforcements with empty content. */
  empty: number;
}

/** A projection that finds the reinforced seed and the recalled trust by scanning every seed, as replay used to. */
function scanAlaya(opts: AlayaOptions, stats: ScanStats): Alaya {
  const a = new Alaya(opts);
  const x = a as unknown as Internals;
  x.reinforcedBy = (content, cites, nature) => {
    for (const s of x.seedMap.values()) {
      if (!reinforces(x.stateOf(s), content, cites, nature)) continue;
      stats.reinforced += 1;
      if ([...x.seedMap.values()].filter((t) => t.content === content).length > 1) stats.shared += 1;
      if (s.id.startsWith("b")) stats.dreamSeed += 1;
      if (content === "") stats.empty += 1;
      return s;
    }
    return undefined;
  };
  x.seedTrust = () => {
    const out: Record<string, Trust> = {};
    for (const s of x.seedMap.values()) out[s.id] = s.nature.trust;
    return out;
  };
  return a;
}

/** The derived state, or the error a stale projection gives. */
function state(a: Alaya): unknown {
  try {
    return { state: a.checkpointState(), seeds: a.seeds(), hash: a.exportHash() };
  } catch (e) {
    return { error: String(e) };
  }
}

/** Replay both projections side by side and compare after every record; then restore from checkpoints midway. */
function compare(records: readonly ReplayRecord[], opts: AlayaOptions, stats: ScanStats, label: string): void {
  const indexed = new Alaya(opts);
  const scan = scanAlaya(opts, stats);
  const states: unknown[] = [];
  for (const r of records) {
    indexed.apply(r);
    scan.apply(r);
    const s = state(scan);
    expect(state(indexed), `${label}: after record ${r.seq}`).toEqual(s);
    states.push(s);
  }
  // A projection restored from a checkpoint indexes the restored seeds: applying the rest gives the same states.
  for (const at of [Math.floor(records.length / 3), Math.floor((2 * records.length) / 3)]) {
    const base = new Alaya(opts);
    for (const r of records.slice(0, at)) base.apply(r);
    let cp: ReturnType<Alaya["checkpointState"]>;
    try {
      cp = base.checkpointState();
    } catch {
      continue; // stale: there is no checkpoint to take
    }
    const restored = Alaya.restore(records.slice(0, at), cp, opts);
    for (const r of records.slice(at)) {
      restored.apply(r);
      expect(state(restored), `${label}: restored at ${at}, after record ${r.seq}`).toEqual(states[r.seq]);
    }
  }
}

const EMPTY = "<empty>";

/** Records of a MemLog, with the placeholder content swapped for the empty string the schema would not let it write. */
function records(entries: readonly LogEntry[]): ReplayRecord[] {
  const blank = (v: Json): Json => (v === EMPTY ? "" : Array.isArray(v) ? v.map(blank) : v !== null && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, w]) => [k, blank(w)])) : v);
  return entries.map((e) => {
    const r = toReplayRecord(e);
    return r.type === "perfume" || r.type === "dream" ? { ...r, payload: blank(r.payload) as ReplayRecord["payload"] } : r;
  });
}

const CONTENTS = ["茶", "咖啡", "北京", EMPTY];

/**
 * A log in which a few contents are shared by many perfumes and dream changes: perfumes that reinforce, perfumes
 * with the same content but other cites or trust, dream creates, updates and invalidates of naming seeds that move
 * a seed onto or off a content, switches, rollbacks that move it back, retracts, and perfumes recalling seeds.
 */
function crowded(seed: number, ops: number): MemLog {
  const r = prng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const m = new MemLog(seed);
  m.config(300, []);
  const live = (type: string): LiveEntry[] => m.entries.filter((e): e is LiveEntry => e.kind === "live" && e.type === type);
  const retracted = () => new Set(live("retract").map((e) => (e.payload as PayloadByType["retract"]).target));
  const liveObs = () => live("observation").filter((e) => !retracted().has(e.seq));
  for (let i = 0; i < ops; i++) {
    const k = r();
    const obs = liveObs();
    if (k < 0.2 || obs.length === 0) {
      if (r() < 0.7) m.typed(pick(CONTENTS), pick(["s1", "s2"]));
      else m.obs({ channel: pick(["web", "tool", "model"] as const), session: "s1", content: pick(CONTENTS) });
    } else if (k < 0.55) {
      const cites = [...new Set([pick(obs).seq, ...(r() < 0.3 ? [pick(obs).seq] : [])])];
      const seeds = m.alaya.seeds();
      const recalled = r() < 0.5 || seeds.length === 0 ? [] : [pick(seeds).id, ...(r() < 0.3 ? ["p999999"] : [])];
      const activity: PayloadByType["perfume"]["activity"] = { kind: "turn", session: "s1", sources: cites, recalled, ceiling: "model" };
      const ceiling = m.alaya.perfumeCeiling(activity);
      // Now and then a ceiling above the host's, so the ceiling audit has something to find.
      m.append("perfume", {
        input: { content: pick(CONTENTS), cites, suggested_kind: "naming" },
        activity: { ...activity, ceiling: r() < 0.1 ? "user" : ceiling },
        computed: { importance: r() < 0.9 ? 700 : 100, importance_fn: "fixed@1" },
      });
    } else if (k < 0.62) {
      const targets = [...obs, ...live("perfume")];
      m.retract(pick(targets).seq);
    } else if (k < 0.8) {
      const batch = m.alaya.nextBatchId();
      const naming = m.alaya.seeds().filter((s) => s.state === "active" && s.kind === "naming");
      const changes: Omit<DreamChange, "change_id" | "verdict" | "rule">[] = [];
      for (let j = 0, n = 1 + Math.floor(r() * 2); j < n; j++) {
        const q = r();
        const evidence = [pick(obs).seq];
        const t = naming.length > 0 ? pick(naming) : undefined;
        if (q < 0.45 || t === undefined) changes.push({ op: "create", seed_id: `${batch}.c${changes.length + 1}`, base_version: null, kind: "naming", content: pick(CONTENTS), conditions: [], evidence });
        else if (q < 0.85) changes.push({ op: "update", seed_id: t.id, base_version: t.version, target_content: t.content === "" ? EMPTY : t.content, kind: "naming", content: pick(CONTENTS), conditions: [], evidence });
        else changes.push({ op: "invalidate", seed_id: t.id, base_version: t.version, target_content: t.content === "" ? EMPTY : t.content, evidence });
      }
      const d = m.dream(changes, { from: Math.max(0, m.nextSeq - 4) });
      if (m.alaya.planSwitch(d).applied.length > 0) m.switch(d);
    } else if (k < 0.9) {
      const sws = live("switch").map((e) => e.seq).filter((s) => m.alaya.planRollback(s).applied.length > 0);
      if (sws.length > 0) m.rollback(pick(sws));
    } else m.typed(pick(CONTENTS), "s1");
  }
  return m;
}

/** Purge a few random purgeable records of a log, with the projection's closure. */
function purgeSome(m: MemLog, seed: number): void {
  const r = prng(seed + 5000);
  const candidates = m.entries.filter((e) => e.kind === "live" && (e.type === "observation" || e.type === "perfume" || e.type === "dream")).map((e) => e.seq);
  if (candidates.length === 0) return;
  const targets = [...new Set([candidates[Math.floor(r() * candidates.length)] as number, candidates[Math.floor(r() * candidates.length)] as number])].sort((a, b) => a - b);
  try {
    m.purge(targets);
  } catch {
    // The projection refused this purge (nothing to compare differently); the unpurged log is compared already.
  }
}

const zero = (): ScanStats => ({ reinforced: 0, shared: 0, dreamSeed: 0, empty: 0 });

describe("perfume content index gives what the full scan gave", () => {
  const honest = zero();
  const SEEDS = Array.from({ length: 40 }, (_, i) => i + 1);
  it.each(SEEDS)("honest host log, seed %i, with and without the audit, before and after a purge", (seed) => {
    const m = generate({ seed, ops: 90 });
    compare(records(m.entries), { audit: true }, honest, `seed ${seed}`);
    compare(records(m.entries), {}, zero(), `seed ${seed} no audit`);
    purgeSome(m, seed);
    compare(records(m.entries), { audit: true }, honest, `seed ${seed} purged`);
  });

  const crowd = zero();
  const ceilings: number[] = [];
  const contentMoves: number[] = [];
  it.each(SEEDS)("log with shared contents, seed %i, before and after a purge", (seed) => {
    const m = crowded(seed, 120);
    const recs = records(m.entries);
    compare(recs, { audit: true }, crowd, `crowded ${seed}`);
    purgeSome(m, seed);
    compare(records(m.entries), { audit: true }, crowd, `crowded ${seed} purged`);
    // How often a rollback or an update moved a seed to another content, and how many ceilings the audit found.
    const a = new Alaya({ audit: true });
    let moves = 0;
    for (const r of recs) {
      const before = new Map(a.seeds().map((s) => [s.id, s.content]));
      a.apply(r);
      if (r.type === "switch") moves += a.seeds().filter((s) => before.has(s.id) && before.get(s.id) !== s.content).length;
    }
    contentMoves.push(moves);
    ceilings.push(a.ceilingExcess.length);
  });

  it("the logs exercised reinforcement among shared contents, of dream seeds and of empty content", () => {
    for (const s of [honest, crowd]) expect(s.reinforced).toBeGreaterThan(0);
    expect(crowd.shared).toBeGreaterThan(0);
    expect(crowd.dreamSeed).toBeGreaterThan(0);
    expect(crowd.empty).toBeGreaterThan(0);
    expect(contentMoves.reduce((x, y) => x + y, 0)).toBeGreaterThan(0);
    expect(ceilings.reduce((x, y) => x + y, 0)).toBeGreaterThan(0);
  });
});
