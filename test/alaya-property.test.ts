// Property tests with a seeded PRNG (reproducible, no extra dependencies), over
// random logs an honest host writes (test/fixtures/alaya/generate.ts):
// - replaying from scratch twice, from the stored lines, and incrementally as
//   the host did all give the same export hash (no clock, no randomness);
// - the host's own plans never ask for an effect replay refuses (no anomalies),
//   and verify with the projection finds nothing (verdicts, ceilings);
// - after a purge with the projection's closure: replay is still
//   deterministic, every seed in the preview is gone, every other seed is
//   exactly as before (spec section 6), and verify still finds nothing.
import { describe, expect, it } from "vitest";
import { replayLog, verifyProjection } from "../src/alaya/index.js";
import { PURGEABLE, readLog, verifyLog } from "../src/log/index.js";
import { byId, generate } from "./fixtures/alaya/generate.js";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { prng, tempRoot } from "./fixtures/log/helpers.js";
import { CLEAN, cleanAfterPurge, MemLog, NS } from "./fixtures/alaya/memlog.js";
import type { LiveEntry, LogEntry } from "../src/log/index.js";

const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];
const OPS = 90;

describe("replay determinism", () => {
  it.each(SEEDS)("seed %i: scratch, stored lines and incremental replay agree", (seed) => {
    const m = generate({ seed, ops: OPS });
    const hash = replayLog(m.entries).exportHash();
    expect(replayLog(m.entries).exportHash()).toBe(hash);
    expect(m.alaya.exportHash()).toBe(hash);
    const root = tempRoot();
    mkdirSync(join(root, NS), { recursive: true });
    writeFileSync(join(root, NS, "000001.jsonl"), m.segmentText());
    expect(replayLog(readLog(root, NS)).exportHash()).toBe(hash);
    const v = verifyLog(root, NS);
    expect(v.findings).toEqual([]);
  });

  it("the generated logs exercise the rules", () => {
    const all = SEEDS.map((seed) => replayLog(generate({ seed, ops: OPS }).entries));
    const seeds = all.flatMap((a) => a.seeds());
    const verdicts = all.flatMap((a) => a.verdicts());
    expect(seeds.some((s) => s.kind !== "naming" && s.nature.trust === "user")).toBe(true);
    expect(seeds.some((s) => s.nature.status === "fact")).toBe(true);
    expect(seeds.some((s) => s.version > 1)).toBe(true);
    expect(seeds.some((s) => s.state === "invalidated")).toBe(true);
    for (const v of ["accepted", "rejected", "pending"]) expect(verdicts.some((x) => x.recomputed.verdict === v)).toBe(true);
  });
});

describe("honest host", () => {
  it.each(SEEDS)("seed %i: no anomalies, verify with the projection finds nothing", (seed) => {
    const m = generate({ seed, ops: OPS });
    const a = replayLog(m.entries, { audit: true });
    expect(a.anomalies).toEqual([]);
    expect(verifyProjection(m.entries)).toEqual(CLEAN);
  });
});

/** Purge targets in a generated log and check spec section 6; returns how many seeds went and stayed. */
function purgeAndCheck(m: MemLog, targets: number[]): { removed: number; kept: number; gone: string[] } {
  const before = byId(replayLog(m.entries).seeds());
  const { cascade, seeds: gone } = m.purge(targets);
  const named = new Set([...targets, ...cascade]);
  expect(m.entries.filter((e) => e.kind === "tombstone").map((e) => e.seq).sort((x, y) => x - y)).toEqual([...named].sort((x, y) => x - y));
  const a = replayLog(m.entries);
  const hash = a.exportHash();
  expect(replayLog(m.entries).exportHash()).toBe(hash);
  const after = byId(a.seeds());
  for (const id of gone) expect(after.has(id)).toBe(false);
  for (const [id, s] of after) expect(s).toEqual(before.get(id));
  // Exactly the preview's seeds go: the user consented to that list (spec section 6, step 0).
  expect([...before.keys()].filter((id) => !gone.includes(id))).toEqual([...after.keys()]);
  cleanAfterPurge(verifyProjection(m.entries));
  return { removed: before.size - after.size, kept: after.size, gone };
}

describe("after a partial purge", () => {
  const removed: number[] = [];
  const kept: number[] = [];
  it.each(SEEDS)("seed %i: preview seeds disappear, the rest is unchanged, verify finds nothing", (seed) => {
    const m = generate({ seed, ops: OPS });
    const r = prng(seed + 1000);
    const candidates = m.entries.filter((e) => e.kind === "live" && PURGEABLE.has(e.type)).map((e) => e.seq);
    const targets = [...new Set([candidates[Math.floor(r() * candidates.length)] as number, candidates[Math.floor(r() * candidates.length)] as number])].sort((x, y) => x - y);
    const out = purgeAndCheck(m, targets);
    removed.push(out.removed);
    kept.push(out.kept);
  });

  it("the purges removed seeds and kept others", () => {
    expect(removed.reduce((x, y) => x + y, 0)).toBeGreaterThan(0);
    expect(kept.reduce((x, y) => x + y, 0)).toBeGreaterThan(0);
  });

  // Every record of every route-B confirmation chain (request, typed reply, verdict), purged on its own.
  const chains = SEEDS.flatMap((seed) =>
    generate({ seed, ops: OPS })
      .entries.filter((e): e is LiveEntry => e.kind === "live" && e.type === "check" && e.payload.check === "confirm_verdict")
      .flatMap((v) => {
        const p = v.payload as { request: number; reply: number };
        return [p.request, p.reply, v.seq].map((target) => ({ seed, target }));
      }),
  );
  const confirmedGone: string[] = [];
  it.each(chains)("seed $seed: purging confirmation record $target", ({ seed, target }) => {
    confirmedGone.push(...purgeAndCheck(generate({ seed, ops: OPS }), [target]).gone);
  });

  it("confirmation chains were exercised and their seeds were in the previews", () => {
    expect(chains.length).toBeGreaterThan(0);
    expect(confirmedGone.some((id) => /^b\d+\.c\d+$/.test(id))).toBe(true);
  });
});

describe("the generator", () => {
  // Every seed in 0..500 yields a log whose every line passes the strict reader
  // and the schema (MemLog checks each append), with host-assigned create ids
  // that match their change ids. Chunked so no single test runs long.
  const chunks = Array.from({ length: 26 }, (_, c) => Array.from({ length: 20 }, (_, i) => c * 20 + i).filter((s) => s <= 500));
  it.each(chunks.map((seeds) => ({ from: seeds[0] as number, to: seeds.at(-1) as number, seeds })))("seeds $from to $to produce valid logs", ({ seeds }) => {
    for (const seed of seeds) {
      const m = generate({ seed, ops: OPS });
      expect(m.alaya.verdicts().filter((v) => v.recomputed.rule === "create.id"), `seed ${seed}`).toEqual([]);
    }
  });
});

describe("unfinished tombstones with several purges", () => {
  /**
   * Two purges with the projection's closure; then the crash: some records the
   * second purge names are put back live. Host truth is the same log with every
   * tombstone written: verify must report exactly what it reports there, minus
   * the still-live records themselves, and name those in notEvaluated.
   */
  function twoPurges(seed: number, first: number[], second: number[], restore: (named: number[]) => number[]) {
    const m = generate({ seed, ops: OPS });
    m.purge(first);
    const before = m.entries.slice();
    const { cascade } = m.purge(second);
    const named = [...second, ...cascade];
    const truth = verifyProjection(m.entries);
    const back = restore(named);
    for (const q of back) m.entries[q] = before[q] as LogEntry;
    return { report: verifyProjection(m.entries), truth, back: new Set(back) };
  }

  it("regression: seed 1, purge [8, 85] then [33, 41], 48 and 76 restored live: no false cascade_mismatch from the first purge", () => {
    const { report, truth, back } = twoPurges(1, [8, 85], [33, 41], (named) => {
      expect(named).toEqual(expect.arrayContaining([48, 76]));
      return [48, 76];
    });
    expect(back).toEqual(new Set([48, 76]));
    expect(truth.findings).toEqual([]);
    expect(report.findings).toEqual([]);
    expect(report.notEvaluated).toContainEqual(expect.objectContaining({ check: "cascade", reason: expect.stringMatching(/pg2 names records that are still live.*48, 76/) }));
  });

  const exercised: number[] = [];
  const seeds = Array.from({ length: 100 }, (_, i) => i + 1);
  const chunks = Array.from({ length: 5 }, (_, c) => seeds.slice(c * 20, c * 20 + 20));
  it.each(chunks.map((s) => ({ from: s[0] as number, to: s.at(-1) as number, s })))("seeds $from to $to: matches the log with every tombstone written", ({ s }) => {
    for (const seed of s) {
      const r = prng(seed + 7000);
      const probe = generate({ seed, ops: OPS });
      const candidates = probe.entries.filter((e) => e.kind === "live" && PURGEABLE.has(e.type)).map((e) => e.seq);
      const pick = () => candidates[Math.floor(r() * candidates.length)] as number;
      const first = [pick()];
      const second = [...new Set([pick(), pick()])].filter((q) => !first.includes(q));
      if (second.length === 0) continue;
      let firstNamed: number[] = [];
      try {
        // Records the first purge already cleared cannot be targets of the second.
        const p = generate({ seed, ops: OPS });
        firstNamed = [...first, ...p.purge(first).cascade];
      } catch {
        continue;
      }
      const targets = second.filter((q) => !firstNamed.includes(q));
      if (targets.length === 0) continue;
      const { report, truth, back } = twoPurges(seed, first, targets, (named) => named.filter(() => r() < 0.5));
      const strip = (fs: typeof truth.findings) => fs.filter((f) => !back.has(f.seq ?? -1)).map((f) => [f.result, f.seq]);
      expect(strip(report.findings), `seed ${seed}`).toEqual(strip(truth.findings));
      expect(report.ceilings, `seed ${seed}`).toEqual(truth.ceilings);
      if (back.size > 0) {
        expect(report.notEvaluated.some((n) => n.check === "cascade"), `seed ${seed}`).toBe(true);
        exercised.push(seed);
      }
    }
  });

  it("two purges with records put back live were exercised for most seeds", () => {
    expect(exercised.length).toBeGreaterThan(50);
  });
});
