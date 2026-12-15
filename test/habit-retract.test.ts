// AC-9 (spec/README.md section 11.8): a ruleset-1 habit is recomputed from
// its remaining sources after a retraction. Property test over random habits
// (route A or B, sources across sessions, consequence records, unrelated
// observations, outcome totals up to the source count) and random retraction
// subsets in random order: after every retract the projection agrees with an
// oracle written here from the spec text (not with src/rules-v1.ts), the
// strength is the number of live sources, invalid is final, and a full replay,
// a checkpoint restore and the incremental projection agree. Under ruleset 0
// the same log keeps the v0 rule. Seeded PRNG; synthetic data only.
import { describe, expect, it } from "vitest";
import { Alaya, replayLog, toReplayRecord } from "../src/alaya/index.js";
import type { Json } from "../src/jcs.js";
import { canonicalize, payloadCommit } from "../src/jcs.js";
import type { LogEntry, PayloadByType } from "../src/log/index.js";
import { confirmCodeHash, proposalOf, renderConfirmText } from "../src/rules.js";
import type { Change } from "../src/rules.js";
import { MemLog } from "./fixtures/alaya/memlog.js";
import { prng } from "./fixtures/log/helpers.js";

const CODE = "K7M2QX";
const SESSIONS = ["s1", "s2", "s3", "s4"];

interface Obs {
  seq: number;
  session: string;
  mid: string;
}

interface Built {
  m: MemLog;
  seed: string;
  sources: Obs[];
  outcomes: number;
  route: { kind: "A"; quotes: Obs[] } | { kind: "B"; reply: Obs };
  /** Every observation a retraction may pick: sources, consequences, the route B reply, unrelated ones. */
  pool: number[];
}

/** A random habit promoted under `ruleset` (undefined: a v0 log). */
function build(seed: number, ruleset: number | undefined): Built {
  const r = prng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const m = new MemLog(seed);
  m.append("config", { verifiers: ["relevance-check@1"], detectors: ["code-match@1"], importance_threshold: 500, ...(ruleset === undefined ? {} : { ruleset }) } as PayloadByType["config"]);
  const obs = (session: string, content: string): Obs => {
    const seq = m.typed(content, session);
    return { seq, session, mid: `m${seq}` };
  };
  const unrelated = [obs(pick(SESSIONS), "今天下雨了。")];
  const first = m.nextSeq;
  const n = 2 + Math.floor(r() * 5);
  // The first two sources come from different sessions, so the habit passes habit.repeat and route A quotes.
  const sessions = [SESSIONS[0] as string, SESSIONS[1] as string, ...Array.from({ length: n - 2 }, () => pick(SESSIONS))];
  const sources: Obs[] = [];
  const consequences: Obs[] = [];
  for (const [i, s] of sessions.entries()) {
    sources.push(obs(s, `推荐个饮品吧，第${i + 1}次`));
    if (r() < 0.7) consequences.push(obs(s, `这次推荐得怎么样：${i + 1}`));
    if (r() < 0.3) unrelated.push(obs(pick(SESSIONS), `随便说说 ${i}`));
  }
  const outcomes = 1 + Math.floor(r() * n);
  const success = Math.floor(r() * (outcomes + 1));
  const failure = Math.floor(r() * (outcomes - success + 1));
  const trigger = { keyword: "饮品" };
  const content = canonicalize({
    template: "habit/0",
    trigger,
    action: { type: "suggest_item", params: { category: "饮品", item: "绿茶" } },
    outcomes: { success, failure, unknown: outcomes - success - failure },
    sources: sources.map((s) => toReplayRecord(m.entries[s.seq] as LogEntry).ref),
  } as Json);
  const evidence = [...sources, ...consequences].map((o) => o.seq).sort((a, b) => a - b);
  const batch = m.alaya.nextBatchId();
  const base = { op: "create" as const, seed_id: `${batch}.c1`, base_version: null, kind: "habit" as const, content, conditions: [trigger], evidence };
  let route: Built["route"];
  const pool = [...sources, ...consequences, ...unrelated].map((o) => o.seq);
  if (r() < 0.5) {
    const quotes = [sources[0] as Obs, sources[1] as Obs];
    const change = { ...base, quotes: quotes.map((q) => q.seq) };
    const rel = m.relevance(batch, "c1", proposalOf({ change_id: "c1", ...change } as unknown as Change), change.quotes);
    m.switch(m.dream([{ ...change, relevance: rel }], { from: first, base_seeds: [] }));
    route = { kind: "A", quotes };
  } else {
    const d = m.dream([base], { from: first, base_seeds: [] });
    const stored = (m.entries[d] as LogEntry & { payload: PayloadByType["dream"] }).payload.changes[0] as unknown as Change;
    const req = m.append("check", (salt) => ({ check: "confirm_request", batch_id: batch, change_id: "c1", dream: d, proposal_commit: payloadCommit(salt, proposalOf(stored)), text: renderConfirmText(batch, stored, confirmCodeHash(salt, CODE), []) })).seq;
    const reply = m.typed(CODE, "s1", { reply_to: req });
    const verdict = m.append("check", { check: "confirm_verdict", request: req, reply, detector: "code-match@1", label: "confirm" }).seq;
    m.switch(d, [{ change_id: "c1", verdict }]);
    route = { kind: "B", reply: { seq: reply, session: "s1", mid: `m${reply}` } };
    pool.push(reply);
  }
  return { m, seed: `${batch}.c1`, sources, outcomes, route, pool };
}

/** Section 11.8, from the spec text: route still holds, outcomes <= live sources, live sources from two sessions. */
function oracle(b: Built, retracted: ReadonlySet<number>): { stands: boolean; live: number } {
  const live = b.sources.filter((s) => !retracted.has(s.seq));
  let route: boolean;
  if (b.route.kind === "A") {
    const q = b.route.quotes.filter((x) => !retracted.has(x.seq));
    route = q.length >= 2 && q.every((x, i) => q.slice(i + 1).every((y) => x.session !== y.session && x.mid !== y.mid));
  } else route = !retracted.has(b.route.reply.seq);
  const stands = route && b.outcomes <= live.length && new Set(live.map((s) => s.session)).size >= 2;
  return { stands, live: live.length };
}

function shuffle<T>(r: () => number, xs: T[]): T[] {
  for (let i = xs.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [xs[i], xs[j]] = [xs[j] as T, xs[i] as T];
  }
  return xs;
}

/** What the draws covered, checked once all property cases ran. */
const covered = { A: 0, B: 0, invalidated: 0, survived: 0 };

describe("AC-9: retraction recomputes a ruleset-1 habit from its remaining sources", () => {
  it.each(Array.from({ length: 48 }, (_, i) => i + 1))("property, seed %i: random retraction subsets agree with the oracle", (seed) => {
    const b = build(seed, 1);
    covered[b.route.kind] += 1;
    const { m } = b;
    expect(m.alaya.seed(b.seed)).toMatchObject({ kind: "habit", state: "active", version: 1 });
    expect(m.alaya.habitStrength(b.seed)).toEqual({ sources: b.sources.length, live: b.sources.length, stands: true });
    const r = prng(1000 + seed);
    const order = shuffle(r, [...b.pool]).slice(0, 1 + Math.floor(r() * b.pool.length));
    const retracted = new Set<number>();
    let wasValid = true;
    for (const t of order) {
      m.retract(t);
      retracted.add(t);
      const want = oracle(b, retracted);
      const s = m.alaya.seed(b.seed);
      // Invalid is final: retractions only remove support, and the projection never revives the seed.
      const stands: boolean = want.stands && wasValid;
      wasValid = stands;
      expect(s?.state).toBe(stands ? "active" : "invalidated");
      expect(s?.version).toBe(1); // retraction never changes version (section 4)
      expect(m.alaya.habitStrength(b.seed)).toEqual({ sources: b.sources.length, live: want.live, stands: want.stands });
    }
    covered[wasValid ? "survived" : "invalidated"] += 1;
    // Every source retracted: the habit is invalid whatever else holds.
    if (b.sources.every((s) => retracted.has(s.seq))) expect(m.alaya.seed(b.seed)?.state).toBe("invalidated");
    // A full replay and a checkpoint restore agree with the incremental projection.
    const full = replayLog(m.entries);
    expect(full.exportHash()).toBe(m.alaya.exportHash());
    const records = m.entries.map(toReplayRecord);
    const restored = Alaya.restore(records, JSON.parse(JSON.stringify(full.checkpointState())) as ReturnType<Alaya["checkpointState"]>);
    expect(restored.exportHash()).toBe(full.exportHash());
    expect(restored.habitStrength(b.seed)).toEqual(full.habitStrength(b.seed));
  });

  it("the property draws cover both routes, and habits that survive their retractions as well as ones that do not", () => {
    expect(covered.A).toBeGreaterThan(5);
    expect(covered.B).toBeGreaterThan(5);
    expect(covered.invalidated).toBeGreaterThan(5);
    expect(covered.survived).toBeGreaterThan(5);
  });

  it("every source retracted: invalid; a partial retraction that leaves fewer live sources than outcomes: invalid (revoke.count)", () => {
    // Find draws for both cases deterministically.
    let all = false;
    let count = false;
    for (let seed = 1; seed <= 200 && !(all && count); seed++) {
      const b = build(seed, 1);
      if (!all && b.route.kind === "B") {
        for (const s of b.sources) b.m.retract(s.seq);
        expect(b.m.alaya.seed(b.seed)?.state).toBe("invalidated");
        expect(b.m.alaya.habitStrength(b.seed)).toMatchObject({ live: 0, stands: false });
        all = true;
      } else if (!count && b.outcomes === b.sources.length && b.sources.length >= 3) {
        // Retract a source that is not a route A quote: the route and habit.repeat may still hold, the count does not.
        const s = b.sources[b.sources.length - 1] as Obs;
        b.m.retract(s.seq);
        expect(b.m.alaya.habitStrength(b.seed)).toEqual({ sources: b.sources.length, live: b.sources.length - 1, stands: false });
        expect(b.m.alaya.seed(b.seed)?.state).toBe("invalidated");
        count = true;
      }
    }
    expect([all, count]).toEqual([true, true]);
  });

  it("retracting an evidence-only consequence leaves a ruleset-1 habit standing; under ruleset 0 it invalidates (v0 rule)", () => {
    for (const ruleset of [1, undefined]) {
      let seen = false;
      for (let seed = 1; seed <= 100 && !seen; seed++) {
        const b = build(seed, ruleset);
        const evidenceOnly = b.pool.find((x) => !b.sources.some((s) => s.seq === x) && (b.route.kind === "A" || x !== b.route.reply.seq) && (b.m.alaya.seed(b.seed)?.edges ?? []).some((e) => e.ref === toReplayRecord(b.m.entries[x] as LogEntry).ref));
        if (evidenceOnly === undefined) continue;
        b.m.retract(evidenceOnly);
        expect(b.m.alaya.seed(b.seed)?.state).toBe(ruleset === 1 ? "active" : "invalidated");
        seen = true;
      }
      expect(seen).toBe(true);
    }
  });
});
