// A retract no longer checks every seed. The projection lists each seed under the records it rests on (its sources,
// and a ruleset-1 habit's sources, quotes or confirming reply), and a retract re-checks only the seeds listed under
// its target and the seed its target perfume created. This file keeps the old full scan as the reference: a
// projection whose retract handler is swapped back for it is replayed record by record beside the new one, over
// random logs with retracts of observations and perfumes, dream updates and invalidates, rollbacks, purges, and
// ruleset-1 habits, and the two must hold the same derived state after every record. Checkpoint restores (which
// rebuild the list from the restored seeds) are compared as well. All data is synthetic.
import { describe, expect, it } from "vitest";
import { Alaya, toReplayRecord } from "../src/alaya/index.js";
import type { ReplayRecord } from "../src/alaya/index.js";
import type { HabitBasis } from "../src/alaya/projection.js";
import type { Json } from "../src/jcs.js";
import { payloadCommit } from "../src/jcs.js";
import type { DreamChange, LiveEntry, LogEntry, PayloadByType } from "../src/log/index.js";
import { checkRetractTarget, confirmCodeHash, contradictionSubjectOf, proposalOf, renderConfirmText } from "../src/rules.js";
import type { Change } from "../src/rules.js";
import { generate } from "./fixtures/alaya/generate.js";
import { habitOf, MemLog } from "./fixtures/alaya/memlog.js";
import { prng } from "./fixtures/log/helpers.js";

interface SeedLike {
  id: string;
  active: boolean;
  sources: number[];
  habit?: HabitBasis;
}

/** The private parts of Alaya the reference uses (TypeScript privacy is compile-time only). */
interface Internals {
  seedMap: Map<string, SeedLike>;
  records: { seq: number; type: string }[];
  retracted: Set<number>;
  note(seq: number, rule: string, detail: string): void;
  deactivate(s: SeedLike): void;
  habitStands(b: HabitBasis): { valid: boolean };
  retract(r: ReplayRecord): void;
}

const internals = (a: Alaya): Internals => a as unknown as Internals;

/** A projection whose retract checks every seed, as replay used to. */
function scanAlaya(): Alaya {
  const a = new Alaya({ audit: true });
  const x = internals(a);
  x.retract = (r: ReplayRecord) => {
    const t = typeof r.payload.target === "number" ? r.payload.target : -1;
    if (checkRetractTarget(x.records, t, r.seq) !== "ok") {
      x.note(r.seq, "bad_retract_target", `target ${t} is not an earlier observation or perfume; no effect`);
      return;
    }
    x.retracted.add(t);
    for (const s of x.seedMap.values()) {
      if (s.habit) {
        const rests = s.habit.sources.includes(t) || (s.habit.route.kind === "A" ? s.habit.route.quotes.includes(t) : s.habit.route.reply === t);
        if (s.active && rests && !x.habitStands(s.habit).valid) x.deactivate(s);
        continue;
      }
      const creator = /^p(\d+)$/.exec(s.id);
      if (s.sources.includes(t) || (creator !== null && Number(creator[1]) === t)) x.deactivate(s);
    }
  };
  return a;
}

/** The derived state, or the error a stale projection gives. */
function state(a: Alaya): unknown {
  try {
    return { state: a.checkpointState(), seeds: a.seeds(), hash: a.exportHash(), verdicts: a.verdicts() };
  } catch (e) {
    return { error: String(e) };
  }
}

/** Active seeds, or -1 while the projection is stale after a purge. */
function active(a: Alaya): number {
  try {
    return a.seeds().filter((s) => s.state === "active").length;
  } catch {
    return -1;
  }
}

interface Stats {
  /** Retracts after which some seed went inactive. */
  effective: number;
}

function compare(records: readonly ReplayRecord[], stats: Stats, label: string): void {
  const indexed = new Alaya({ audit: true });
  const scan = scanAlaya();
  const states: unknown[] = [];
  for (const r of records) {
    const before = active(indexed);
    indexed.apply(r);
    scan.apply(r);
    const after = active(indexed);
    if (r.type === "retract" && !r.tombstone && after >= 0 && after < before) stats.effective += 1;
    const s = state(scan);
    expect(state(indexed), `${label}: after record ${r.seq}`).toEqual(s);
    states.push(s);
  }
  for (const at of [Math.floor(records.length / 3), Math.floor((2 * records.length) / 3)]) {
    const base = new Alaya({ audit: true });
    for (const r of records.slice(0, at)) base.apply(r);
    let cp: ReturnType<Alaya["checkpointState"]>;
    try {
      cp = base.checkpointState();
    } catch {
      continue; // stale: there is no checkpoint to take
    }
    const restored = Alaya.restore(records.slice(0, at), cp, { audit: true });
    for (const r of records.slice(at)) {
      restored.apply(r);
      expect(state(restored), `${label}: restored at ${at}, after record ${r.seq}`).toEqual(states[r.seq]);
    }
  }
}

const records = (entries: readonly LogEntry[]): ReplayRecord[] => entries.map(toReplayRecord);

/** The same records under ruleset 1 (spec section 11.1), so habits a dream record makes effective carry a habit basis. */
function underRuleset1(recs: readonly ReplayRecord[]): ReplayRecord[] {
  return recs.map((r) => (r.type === "config" && !r.tombstone ? { ...r, payload: { ...r.payload, ruleset: 1 } as Record<string, Json> } : r));
}

/** The records with extra retracts of random earlier observations and perfumes inserted, renumbered. */
function moreRetracts(recs: readonly ReplayRecord[], seed: number): ReplayRecord[] {
  const r = prng(seed + 9000);
  const out: ReplayRecord[] = [];
  const shift = new Map<number, number>();
  for (const rec of recs) {
    shift.set(rec.seq, out.length);
    out.push({ ...rec, seq: out.length, payload: renumber(rec.payload, shift) as Record<string, Json> });
    const targets = out.filter((e) => !e.tombstone && (e.type === "observation" || e.type === "perfume")).map((e) => e.seq);
    if (targets.length > 0 && r() < 0.12) out.push({ ...rec, seq: out.length, type: "retract", tombstone: false, payload: { target: targets[Math.floor(r() * targets.length)] as number, reason: "incorrect", requested_by: "user" } });
  }
  return out;
}

/** Seq-valued fields of a payload moved to their new positions (record numbers only; anything else as it is). */
function renumber(v: Json, shift: ReadonlyMap<number, number>, key = ""): Json {
  if (typeof v === "number" && SEQ_KEYS.has(key)) return shift.get(v) ?? v;
  if (Array.isArray(v)) return v.map((x) => renumber(x, shift, key));
  if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, renumber(x, shift, k)]));
  return v;
}

const SEQ_KEYS = new Set(["cites", "sources", "evidence", "quotes", "contradicts", "target", "dream", "request", "reply", "verdict", "relevance", "contradiction", "from_seq", "to_seq", "message", "corrected"]);

/** Purge a few random purgeable records of a log, with the projection's closure. */
function purgeSome(m: MemLog, seed: number): void {
  const r = prng(seed + 7000);
  const candidates = m.entries.filter((e) => e.kind === "live" && (e.type === "observation" || e.type === "perfume" || e.type === "dream")).map((e) => e.seq);
  if (candidates.length === 0) return;
  const targets = [...new Set([candidates[Math.floor(r() * candidates.length)] as number, candidates[Math.floor(r() * candidates.length)] as number])].sort((a, b) => a - b);
  try {
    m.purge(targets);
  } catch {
    // The projection refused this purge; the unpurged log is compared already.
  }
}

describe("a retract checks only the seeds resting on its target, with the results the full scan gave", () => {
  const SEEDS = Array.from({ length: 30 }, (_, i) => i + 1);
  const stats: Stats = { effective: 0 };

  it.each(SEEDS)("generated log, seed %i: as written, under ruleset 1, with extra retracts, and purged", (seed) => {
    const m = generate({ seed, ops: 90 });
    const recs = records(m.entries);
    compare(recs, stats, `seed ${seed}`);
    compare(underRuleset1(recs), stats, `seed ${seed} ruleset 1`);
    compare(moreRetracts(recs, seed), stats, `seed ${seed} more retracts`);
    compare(moreRetracts(underRuleset1(recs), seed), stats, `seed ${seed} ruleset 1, more retracts`);
    purgeSome(m, seed);
    compare(moreRetracts(records(m.entries), seed), stats, `seed ${seed} purged, more retracts`);
  });

  it("the logs exercised retracts that deactivated seeds", () => {
    expect(stats.effective).toBeGreaterThan(50);
  });

  // A checkpoint restore lists only the seeds as they are at the checkpoint. A rollback after it can bring back an
  // earlier habit basis resting on a record that list does not hold (here the first confirming reply); a retract of
  // that record must still find the habit.
  it("after a checkpoint restore, a rollback that brings back an earlier route B habit basis is found by a later retract", () => {
    const m = new MemLog(5);
    m.append("config", { verifiers: ["relevance-check@1"], detectors: ["code-match@1"], importance_threshold: 500, ruleset: 1 } as PayloadByType["config"]);
    const a = m.typed("推荐个饮品吧，第1次", "s1");
    const b = m.typed("推荐个饮品吧，第2次", "s2");
    /**
     * Route B: a pending dream change confirmed by the user's reply, then switched in. A change to a user-trust seed
     * also needs a contradiction check over its counter-evidence, written first.
     */
    const confirmed = (change: Omit<DreamChange, "change_id" | "verdict" | "rule">): { sw: number; reply: number } => {
      const batch = m.alaya.nextBatchId();
      if (change.contradicts !== undefined) {
        const subject = contradictionSubjectOf({ ...change, change_id: "c1" } as unknown as Change);
        change.contradiction = m.append("check", (salt) => ({ check: "contradiction", batch_id: batch, change_id: "c1", subject_commit: payloadCommit(salt, subject), quotes: change.contradicts as number[], verifier: "relevance-check@1", label: "contradicts" })).seq;
      }
      const d = m.dream([change], { from: a, base_seeds: [] });
      const stored = (m.entries[d] as LiveEntry).payload as PayloadByType["dream"];
      expect([stored.changes[0]?.verdict, stored.changes[0]?.rule]).toEqual(["pending", undefined]);
      const c = stored.changes[0] as unknown as Change;
      const counter = (change.contradicts ?? []).map((s) => ((m.entries[s] as LiveEntry).payload as PayloadByType["observation"]).content);
      const req = m.append("check", (salt) => ({ check: "confirm_request", batch_id: batch, change_id: "c1", dream: d, proposal_commit: payloadCommit(salt, proposalOf(c)), text: renderConfirmText(batch, c, confirmCodeHash(salt, "K7M2QX"), counter) })).seq;
      const reply = m.typed("K7M2QX", "s1", { reply_to: req });
      const verdict = m.append("check", { check: "confirm_verdict", request: req, reply, detector: "code-match@1", label: "confirm" }).seq;
      return { sw: m.switch(d, [{ change_id: "c1", verdict }]), reply };
    };
    const batch = m.alaya.nextBatchId();
    const first = confirmed({ op: "create", seed_id: `${batch}.c1`, base_version: null, kind: "habit", ...habitOf(m, [a, b]), evidence: [a, b] });
    const id = `${batch}.c1`;
    const created = m.alaya.seed(id);
    expect(created).toMatchObject({ kind: "habit", state: "active" });
    const counter = m.typed("其实我现在更喜欢红茶。", "s1");
    const update = confirmed({ op: "update", seed_id: id, base_version: created?.version as number, target_content: created?.content as string, kind: "habit", ...habitOf(m, [a, b], { keyword: "饮品" }, "红茶"), evidence: [a, b, counter], contradicts: [counter] });
    const recs = records(m.entries);
    const restored = Alaya.restore(recs, m.alaya.checkpointState(), { audit: true });
    const full = new Alaya({ audit: true });
    for (const r of recs) full.apply(r);
    // Roll the update back (the habit rests on the first reply again), then retract that reply.
    m.rollback(update.sw);
    m.retract(first.reply);
    for (const r of records(m.entries).slice(recs.length)) {
      restored.apply(r);
      full.apply(r);
    }
    expect(full.seed(id)?.state).toBe("invalidated");
    expect(state(restored)).toEqual(state(full));
  });
});
