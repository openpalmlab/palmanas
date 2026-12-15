// AC-17 regression for slice S3 (spec/README.md section 11.1): a log without
// any ruleset (a v0 log) replays under the habit distillation and revocation
// code to the same export hash as before it. The log holds what S3 touches:
// route-A habits from one session and from two, a source retracted, an
// evidence-only observation retracted, an update and a rollback of a habit,
// and naming seeds around them. EXPECTED is the export hash of this log on
// main at da7cab2 (before S3), computed there with this same fixture. All data
// is synthetic.
import { describe, expect, it } from "vitest";
import { replayLog } from "../src/alaya/index.js";
import type { Json } from "../src/jcs.js";
import { proposalOf } from "../src/rules.js";
import type { Change } from "../src/rules.js";
import { habitOf, MemLog } from "./fixtures/alaya/memlog.js";

const EXPECTED = "2316d7a763639ca2f99f557699479f249bb8227ab684291e3d0e70069fe8bcd9";

/** A route-A habit change over `evidence`, its sources the first `nSources` of them, quoting q1 and q2. */
function routeAHabit(m: MemLog, evidence: number[], quotes: [number, number], nSources: number, item: string): number {
  const batch = m.alaya.nextBatchId();
  const h = habitOf(m, evidence.slice(0, nSources), { keyword: "饮品" }, item);
  const change = { op: "create" as const, seed_id: `${batch}.c1`, base_version: null, kind: "habit" as const, ...h, evidence, quotes: [...quotes] };
  const rel = m.relevance(batch, "c1", proposalOf({ change_id: "c1", ...change } as unknown as Change), [...quotes]);
  return m.switch(m.dream([{ ...change, relevance: rel }], { from: evidence[0] as number, base_seeds: [] }));
}

function v0Log(): MemLog {
  const m = new MemLog(7);
  m.config();
  const n1 = m.typed("我喜欢喝绿茶。", "s0");
  m.perfume("我喜欢喝绿茶。", [n1]);
  // Habit 1: three sources in three sessions; a source is retracted later (v0: invalidated at once).
  const a = [m.typed("推荐个饮品", "s1"), m.typed("推荐个饮品吧", "s2"), m.typed("来点饮品", "s3")];
  routeAHabit(m, a, [a[0] as number, a[1] as number], 3, "绿茶");
  // Habit 2: two sources from one session plus a quote from another (v0 has no habit.repeat).
  const b = [m.typed("推荐饮品", "s4", { message_id: "x1" }), m.typed("再推荐饮品", "s4", { message_id: "x2" }), m.typed("饮品推荐", "s5")];
  routeAHabit(m, b, [b[1] as number, b[2] as number], 2, "乌龙茶");
  // Habit 3: two sources; an evidence-only observation is retracted (v0: the habit rests on it, so invalidated).
  const c = [m.typed("推荐一款饮品", "s6"), m.typed("推荐一款饮品吧", "s7"), m.typed("谢谢，正合适", "s7")];
  const sw3 = routeAHabit(m, c, [c[0] as number, c[1] as number], 2, "红茶");
  m.retract(a[2] as number);
  m.retract(c[2] as number);
  // A rollback of habit 3's switch, and a naming dream seed with conditions.
  m.rollback(sw3);
  const n2 = m.typed("我在北京工作。", "s8");
  m.switch(m.dream([{ op: "create", seed_id: `${m.alaya.nextBatchId()}.c1`, base_version: null, kind: "naming", content: "我在北京工作。", conditions: [{ keyword: "北京" } as Json], evidence: [n2] }]));
  return m;
}

describe("AC-17: a ruleset-0 log replays to the same export hash", () => {
  it("incremental and full replay give the hash main gave, and the v0 retraction rule still applies", () => {
    const m = v0Log();
    const full = replayLog(m.entries);
    expect(full.exportHash()).toBe(m.alaya.exportHash());
    expect(full.exportHash()).toBe(EXPECTED);
    const habits = full.seeds().filter((s) => s.kind === "habit");
    // Habit 1 lost a source (v0: invalidated); habit 2 stands; habit 3 was rolled back (create -> invalidated).
    expect(habits.map((s) => [s.id, s.state])).toEqual([
      ["b1.c1", "invalidated"],
      ["b2.c1", "active"],
      ["b3.c1", "invalidated"],
    ]);
  });
});
