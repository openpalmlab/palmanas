// A dream record no longer reads every seed. Its verdicts are judged against a rule context holding only the seeds
// its changes name (the rules look a seed up by a change's seed_id and nothing else), and the ceiling audit of a
// dream without base_seeds takes the trusts of the active seeds from counts kept as seeds change, not from a scan.
// This file keeps the old full builds as the reference: a projection whose two lookups are swapped back for them is
// replayed record by record beside the new one, over random logs (an honest host's, the same with base_seeds left
// out of every dream, and logs with seeds of every trust, dream ceilings logged too high, changes naming missing
// seeds, retracts, rollbacks and purges), and the two must hold the same derived state after every record; the
// counts must match a scan of the seeds after every record too. Checkpoint restores are compared as well.
// All data is synthetic.
import { describe, expect, it } from "vitest";
import { Alaya, toReplayRecord } from "../src/alaya/index.js";
import type { AlayaOptions, ReplayRecord } from "../src/alaya/index.js";
import type { DreamChange, LiveEntry, LogEntry, PayloadByType } from "../src/log/index.js";
import type { CheckRecord, ConfigRecord, Nature, ObsSet, PromotionContext, SeedState, Trust } from "../src/rules.js";
import { generate } from "./fixtures/alaya/generate.js";
import { MemLog } from "./fixtures/alaya/memlog.js";
import { prng } from "./fixtures/log/helpers.js";

interface SeedLike {
  id: string;
  active: boolean;
  nature: Nature;
}

/** The private parts of Alaya the reference replaces (TypeScript privacy is compile-time only). */
interface Internals {
  seedMap: Map<string, SeedLike>;
  obsSet: ObsSet;
  checks: Record<string, CheckRecord>;
  configs: ConfigRecord[];
  activeTrust: Map<Trust, number>;
  stateOf(s: SeedLike): SeedState;
  ctx(ids?: Iterable<string>): PromotionContext;
  activeSeedTrusts(): Trust[];
}

const internals = (a: Alaya): Internals => a as unknown as Internals;

/** A projection that builds the rule context over every seed and reads every active seed's trust, as replay used to. */
function scanAlaya(opts: AlayaOptions): Alaya {
  const a = new Alaya(opts);
  const x = internals(a);
  x.ctx = () => {
    const seeds: Record<string, SeedState> = {};
    for (const s of x.seedMap.values()) seeds[s.id] = x.stateOf(s);
    return { ...x.obsSet, seeds, checks: x.checks, configs: x.configs };
  };
  x.activeSeedTrusts = () => [...x.seedMap.values()].filter((s) => s.active).map((s) => s.nature.trust);
  return a;
}

/** Active seeds per trust, counted by scanning every seed. */
function scanCounts(a: Alaya): Map<Trust, number> {
  const out = new Map<Trust, number>();
  for (const s of internals(a).seedMap.values()) if (s.active) out.set(s.nature.trust, (out.get(s.nature.trust) ?? 0) + 1);
  return out;
}

const sorted = (m: Map<Trust, number>): [Trust, number][] => [...m].sort((p, q) => p[0].localeCompare(q[0]));

/** The derived state, or the error a stale projection gives. */
function state(a: Alaya): unknown {
  try {
    return { state: a.checkpointState(), seeds: a.seeds(), hash: a.exportHash(), verdicts: a.verdicts() };
  } catch (e) {
    return { error: String(e) };
  }
}

interface Stats {
  /** Dream records without base_seeds replayed while two or more trusts were active. */
  mixed: number;
  /** Ceiling excesses the audit found on dream records. */
  dreamExcess: number;
}

/** Replay both projections side by side and compare after every record; then restore from checkpoints midway. */
function compare(records: readonly ReplayRecord[], opts: AlayaOptions, stats: Stats, label: string): void {
  const indexed = new Alaya(opts);
  const scan = scanAlaya(opts);
  const states: unknown[] = [];
  for (const r of records) {
    if (r.type === "dream" && !r.tombstone && !Array.isArray(r.payload.base_seeds) && scanCounts(indexed).size >= 2) stats.mixed += 1;
    indexed.apply(r);
    scan.apply(r);
    expect(sorted(internals(indexed).activeTrust), `${label}: counts after record ${r.seq}`).toEqual(sorted(scanCounts(indexed)));
    const s = state(scan);
    expect(state(indexed), `${label}: after record ${r.seq}`).toEqual(s);
    states.push(s);
  }
  const dreams = new Set(records.filter((r) => r.type === "dream").map((r) => r.seq));
  stats.dreamExcess += indexed.ceilingExcess.filter((c) => dreams.has(c.seq)).length;
  // A projection restored from a checkpoint counts the restored seeds: applying the rest gives the same states.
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
    expect(sorted(internals(restored).activeTrust), `${label}: counts restored at ${at}`).toEqual(sorted(scanCounts(restored)));
    for (const r of records.slice(at)) {
      restored.apply(r);
      expect(state(restored), `${label}: restored at ${at}, after record ${r.seq}`).toEqual(states[r.seq]);
    }
  }
}

const records = (entries: readonly LogEntry[]): ReplayRecord[] => entries.map(toReplayRecord);

/** The same records with base_seeds left out of every dream record, so the audit reads every active seed. */
function withoutBaseSeeds(recs: readonly ReplayRecord[]): ReplayRecord[] {
  return recs.map((r) => {
    if (r.type !== "dream" || r.tombstone) return r;
    const payload = { ...r.payload };
    delete payload.base_seeds;
    return { ...r, payload };
  });
}

const CONTENTS = ["茶", "咖啡", "北京"];

/**
 * A log whose seeds hold every trust (perfumes over user, tool, file, web and model observations), with dream
 * records that list no base_seeds and now and then log a ceiling above the host's, changes that name seeds that do
 * not exist (some named like members of Object.prototype), switches, rollbacks and retracts.
 */
function mixed(seed: number, ops: number): MemLog {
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
    if (k < 0.25 || obs.length === 0) {
      if (r() < 0.4) m.typed(pick(CONTENTS), pick(["s1", "s2"]));
      else m.obs({ channel: pick(["web", "tool", "file", "model"] as const), session: "s1", content: pick(CONTENTS) });
    } else if (k < 0.5) {
      const cites = [pick(obs).seq];
      const activity: PayloadByType["perfume"]["activity"] = { kind: "turn", session: "s1", sources: cites, recalled: [], ceiling: "model" };
      m.append("perfume", {
        input: { content: pick(CONTENTS), cites, suggested_kind: "naming" },
        activity: { ...activity, ceiling: m.alaya.perfumeCeiling(activity) },
        computed: { importance: 700, importance_fn: "fixed@1" },
      });
    } else if (k < 0.58) {
      m.retract(pick([...obs, ...live("perfume")]).seq);
    } else if (k < 0.85) {
      const batch = m.alaya.nextBatchId();
      const naming = m.alaya.seeds().filter((s) => s.state === "active" && s.kind === "naming");
      const changes: Omit<DreamChange, "change_id" | "verdict" | "rule">[] = [];
      for (let j = 0, n = 1 + Math.floor(r() * 2); j < n; j++) {
        const q = r();
        const evidence = [pick(obs).seq];
        const t = naming.length > 0 ? pick(naming) : undefined;
        if (q < 0.4 || t === undefined) changes.push({ op: "create", seed_id: `${batch}.c${changes.length + 1}`, base_version: null, kind: "naming", content: pick(CONTENTS), conditions: [], evidence });
        else if (q < 0.75) changes.push({ op: "update", seed_id: t.id, base_version: t.version, target_content: t.content, kind: "naming", content: pick(CONTENTS), conditions: [], evidence });
        else if (q < 0.9) changes.push({ op: "invalidate", seed_id: t.id, base_version: t.version, target_content: t.content, evidence });
        else changes.push({ op: "invalidate", seed_id: pick(["constructor", "toString", "p999999"]), base_version: 1, target_content: "茶", evidence });
      }
      const from = Math.max(0, m.nextSeq - 4);
      const d = m.dream(changes, r() < 0.15 ? { from, ceiling: "user" } : { from });
      if (m.alaya.planSwitch(d).applied.length > 0) m.switch(d);
    } else if (k < 0.95) {
      const sws = live("switch").map((e) => e.seq).filter((s) => m.alaya.planRollback(s).applied.length > 0);
      if (sws.length > 0) m.rollback(pick(sws));
    } else m.typed(pick(CONTENTS), "s1");
  }
  return m;
}

/** Purge a few random purgeable records of a log, with the projection's closure. */
function purgeSome(m: MemLog, seed: number): void {
  const r = prng(seed + 7000);
  const candidates = m.entries.filter((e) => e.kind === "live" && (e.type === "observation" || e.type === "perfume" || e.type === "dream")).map((e) => e.seq);
  if (candidates.length === 0) return;
  const targets = [...new Set([candidates[Math.floor(r() * candidates.length)] as number, candidates[Math.floor(r() * candidates.length)] as number])].sort((a, b) => a - b);
  try {
    m.purge(targets);
  } catch {
    // The projection refused this purge (nothing to compare differently); the unpurged log is compared already.
  }
}

const zero = (): Stats => ({ mixed: 0, dreamExcess: 0 });

describe("dream records read only the seeds they need, with the results the full scans gave", () => {
  const SEEDS = Array.from({ length: 30 }, (_, i) => i + 1);

  const honest = zero();
  it.each(SEEDS)("honest host log, seed %i, as written and without base_seeds, with and without the audit", (seed) => {
    const m = generate({ seed, ops: 90 });
    const recs = records(m.entries);
    compare(recs, { audit: true }, honest, `seed ${seed}`);
    compare(recs, {}, zero(), `seed ${seed} no audit`);
    compare(withoutBaseSeeds(recs), { audit: true }, honest, `seed ${seed} without base_seeds`);
    purgeSome(m, seed);
    compare(withoutBaseSeeds(records(m.entries)), { audit: true }, honest, `seed ${seed} purged`);
  });

  const many = zero();
  it.each(SEEDS)("log with seeds of every trust, seed %i, before and after a purge", (seed) => {
    const m = mixed(seed, 120);
    compare(records(m.entries), { audit: true }, many, `mixed ${seed}`);
    purgeSome(m, seed);
    compare(records(m.entries), { audit: true }, many, `mixed ${seed} purged`);
  });

  it("the logs exercised dreams over seeds of several trusts and dream ceilings the audit found too high", () => {
    for (const s of [honest, many]) expect(s.mixed).toBeGreaterThan(0);
    expect(many.dreamExcess).toBeGreaterThan(0);
  });
});
