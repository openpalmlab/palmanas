// The projection against the spec vectors. Consumed here:
// - records.json: the whole demo log replayed from its stored segment (all nine
//   record types: route A, a pending change and its denied confirmation, a
//   rejected change, a purge, a retract, a rollback), and its prefix whose seed
//   is the example in spec/seed.schema.json; verify with the projection
//   extension reports nothing on it and still reports every tampered case;
// - rules.json cascade: the producer sets the projection derives from the
//   cascade log and the lineage logs, the closures and the preview computed
//   from them, and every cascade verify case run through the verify extension
//   (offenders and results);
// - rules.json derivation, reinforcement, importance, host_ids and
//   retract_targets: each case rebuilt as a real log and replayed.
// Promotion and confirmation cases are unit cases with overlapping local seqs
// and fixed salts; the projection calls the same evaluateChange and
// checkConfirmation they test, and end-to-end route A / route B logs are in
// alaya-projection.test.ts.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Alaya, replay, replayLog, replayNamespace, verifyProjection, projectionVerifyExtension } from "../src/alaya/index.js";
import type { ReplayRecord } from "../src/alaya/index.js";
import { canonicalize } from "../src/jcs.js";
import type { Json } from "../src/jcs.js";
import { readLog, verifyLog } from "../src/log/index.js";
import type { LogEntry, RecordType } from "../src/log/index.js";
import { CLEAN, MemLog, seedSchemaError } from "./fixtures/alaya/memlog.js";
import { tempRoot } from "./fixtures/log/helpers.js";

type Obj = { [k: string]: Json };
const read = <T>(p: string): T => JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8")) as T;

interface RecordsDoc {
  ns: string;
  segment: string;
  stored_lines: Obj[];
  tampered: { name: string; replace: Record<string, Obj>; verify: string; line: number }[];
}
const records = read<RecordsDoc>("../spec/vectors/records.json");
const seedSchema = read<{ examples: Obj[] }>("../spec/seed.schema.json");

interface VLog { seq: number; type: string; payload: Obj; tombstone?: boolean }
interface Rules {
  observations: Record<string, Obj>;
  configs: { seq: number; payload: Obj }[];
  derivation: { name: string; content: string; cites: number[]; ceiling: string; expect: Obj }[];
  reinforcement: { name: string; content: string; cites: number[]; nature: { trust: string }; expect: boolean }[];
  importance: { name: string; seq: number; importance: number; expect: boolean }[];
  host_ids: { batches: { name: string; batch_no: number; payload: { batch_id: string; changes: { change_id: string }[] }; expect: { ok: boolean } }[] };
  cascade: {
    log: VLog[];
    producers: Record<string, number[]>;
    cases: { name: string; targets: number[]; expect: Obj }[];
    preview: { name: string; targets: number[]; expect: Obj }[];
    lineage: { name: string; log: VLog[]; producers: Record<string, number[]>; targets: number[]; cascade: number[] }[];
    verify: { name: string; log: VLog[]; targets: number[]; stored: number[]; offenders: number[]; unverifiable: number[]; expect: string; findings: [string, number][] }[];
    retract_targets: { name: string; target: number; retract_seq: number; expect: string }[];
  };
}
const rules = read<Rules>("../spec/vectors/rules.json");

function writeSegment(root: string, lines: readonly Obj[]): void {
  mkdirSync(join(root, records.ns), { recursive: true });
  writeFileSync(join(root, records.ns, records.segment), lines.map((l) => `${canonicalize(l)}\n`).join(""));
}

/** A vector log (payload-only records) as replay records. */
const vectorRecords = (log: readonly VLog[]): ReplayRecord[] =>
  log.map((e) => ({ seq: e.seq, type: e.type, ts: "2026-11-20T08:00:00.000Z", tombstone: e.tombstone === true, payload: e.payload, ref: `vec:000001.jsonl#L${e.seq + 1}-L${e.seq + 1}@00000000` }));

/** The stored demo segment in a fresh root (roots are removed after each test). */
function demoRoot(): string {
  const root = tempRoot();
  writeSegment(root, records.stored_lines);
  return root;
}

describe("records.json: the demo log", () => {
  it("replays to the hand-derived seed store", () => {
    const alaya = replayNamespace(demoRoot(), records.ns, { audit: true });
    // p2: a typed message perfumed verbatim (fact), then retracted at seq 13.
    // b1.c1: route A habit, applied by switch 7, rolled back (a create becomes invalidated) at seq 14.
    // b1.c2 (pending, confirmation denied) and b1.c3 (rejected) never take effect.
    expect(alaya.seeds()).toEqual([
      {
        id: "b1.c1",
        kind: "habit",
        origin: "acquired",
        // habit/0 (spec section 10): offered green tea first in the drinks category, two successes, one per cited message.
        content: canonicalize({
          template: "habit/0",
          trigger: { keyword: "饮品" },
          action: { type: "suggest_item", params: { category: "饮品", item: "绿茶" } },
          outcomes: { success: 2, failure: 0, unknown: 0 },
          sources: ["demo:000001.jsonl#L2-L2@59a25bbe", "demo:000001.jsonl#L5-L5@619c0eaf"],
        }),
        conditions: [{ keyword: "饮品" }],
        nature: { valence: "neutral", trust: "user", status: "hypothesis" },
        realm: "interpreted",
        edges: [
          { type: "cause", ref: "demo:000001.jsonl#L2-L2@59a25bbe" },
          { type: "cause", ref: "demo:000001.jsonl#L5-L5@619c0eaf" },
        ],
        version: 2,
        state: "invalidated",
        ingested_at: "2026-11-22T08:00:00.000Z",
      },
      {
        id: "p2",
        kind: "naming",
        origin: "acquired",
        content: "我喜欢喝绿茶。",
        conditions: [],
        nature: { valence: "neutral", trust: "user", status: "fact" },
        realm: "observed",
        edges: [{ type: "cause", ref: "demo:000001.jsonl#L2-L2@59a25bbe" }],
        version: 1,
        state: "invalidated",
        ingested_at: "2026-11-20T08:00:06.000Z",
      },
    ]);
    for (const s of alaya.seeds()) expect(seedSchemaError(s)).toBeNull();
  });

  it("recomputes every stored verdict and skips nothing it should apply", () => {
    const alaya = replayNamespace(demoRoot(), records.ns, { audit: true });
    expect(alaya.verdicts().map((v) => [v.change_id, v.stored, v.recomputed.verdict, v.recomputed.rule ?? null])).toEqual([
      ["c1", "accepted", "accepted", null],
      ["c2", "pending", "pending", null],
      ["c3", "rejected", "rejected", "promotion.quotes"],
    ]);
    expect(alaya.anomalies).toEqual([]);
    expect(alaya.ceilingExcess).toEqual([]);
  });

  it("the prefix through the switch exports exactly the seed.schema.json example", () => {
    const prefix = replayLog(readLog(demoRoot(), records.ns).slice(0, 8));
    expect(prefix.seed("b1.c1")).toEqual(seedSchema.examples[0]);
  });

  it("replay is deterministic", () => {
    const root = demoRoot();
    const first = replayNamespace(root, records.ns).exportHash();
    expect(replayNamespace(root, records.ns, { audit: true }).exportHash()).toBe(first);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
  });

  it("verify with the projection extension finds nothing", () => {
    const r = verifyLog(demoRoot(), records.ns, { extensions: [projectionVerifyExtension] });
    expect(r.entries).toHaveLength(15);
    expect(r.findings).toEqual([]);
    expect(verifyProjection(r.entries)).toEqual(CLEAN);
  });

  it.each(records.tampered)("tampered: $name is still reported with the extension", (t) => {
    const r2 = tempRoot();
    writeSegment(r2, records.stored_lines.map((l, i) => t.replace[String(i + 1)] ?? l));
    const r = verifyLog(r2, records.ns, { extensions: [projectionVerifyExtension] });
    expect(r.findings).toContainEqual(expect.objectContaining({ result: t.verify, line: t.line }));
  });
});

/** Replay a vector log as it is: its dream records carry the model and each target's content (spec/vectors/generate.py). */
function replayVector(log: readonly VLog[]): Alaya {
  const a = new Alaya();
  for (const r of vectorRecords(log)) a.apply(r);
  return a;
}

describe("rules.json cascade log", () => {
  const alaya = replayVector(rules.cascade.log);

  it("derives the producer sets the vectors give", () => {
    expect(alaya.producers()).toEqual(rules.cascade.producers);
  });

  it.each(rules.cascade.cases)("closure: $name", (c) => {
    expect(alaya.purgeCascade(c.targets)).toEqual(c.expect);
  });

  it.each(rules.cascade.preview)("preview: $name", (c) => {
    expect(alaya.purgePreview(c.targets)).toEqual(c.expect);
  });

  it.each(rules.cascade.lineage)("lineage producers and closure: $name", (c) => {
    const a = replayVector(c.log);
    expect(a.producers()).toEqual(c.producers);
    expect(a.purgeCascade(c.targets)).toEqual({ cascade: c.cascade });
  });
});

/** A vector verify log as read entries, with its purge record appended. */
function verifyEntries(c: Rules["cascade"]["verify"][number]): LogEntry[] {
  const purgeSeq = c.log.length;
  const n = c.log.filter((e) => e.type === "purge" && !e.tombstone && e.payload.part === 0).length + 1;
  const all: VLog[] = [...c.log, { seq: purgeSeq, type: "purge", payload: { purge_id: `pg${n}`, part: 0, parts: 1, targets: c.targets, cascade: c.stored, reason: "user_request", requested_by: "user" } }];
  return all.map((e) => {
    const header = { schema_version: 1, seq: e.seq, ts: "2026-11-20T08:00:00.000Z", type: e.type as RecordType, ns: "vec", payload_commit: "0".repeat(64), prev: null, hash: "0".repeat(64) };
    const at = { segment: "000001.jsonl", line: e.seq + 1 };
    return (e.tombstone ? { ...at, kind: "tombstone", type: e.type, seq: e.seq, header, purgedBy: purgeSeq } : { ...at, kind: "live", type: e.type, seq: e.seq, header, salt: "00".repeat(16), payload: e.payload }) as LogEntry;
  });
}

describe("rules.json cascade verify cases through the extension", () => {
  it.each(rules.cascade.verify)("$name", (c) => {
    const run = projectionVerifyExtension.run(verifyEntries(c));
    const found = Array.isArray(run) ? run : run.findings;
    // Every result the extension reports, of every kind, by (result, seq): a new kind of result fails here.
    const got = found.map((f) => [f.result, f.seq] as [string, number]).sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    expect(got).toEqual(c.findings);
    const seqs = (result: string) => found.filter((f) => f.result === result).map((f) => f.seq);
    expect(seqs("cascade_mismatch")).toEqual(c.offenders);
    expect(seqs("cascade_unverifiable")).toEqual(c.unverifiable);
    const result = c.offenders.length > 0 ? "cascade_mismatch" : c.unverifiable.length > 0 ? "cascade_unverifiable" : "ok";
    expect(result).toBe(c.expect);
  });
});

const TRUST_CEILING: Record<string, "user" | "web"> = { user: "user", web: "web" };

describe("rules.json derivation, as real logs", () => {
  it.each(rules.derivation)("$name", (c) => {
    const m = new MemLog();
    m.config();
    const map = new Map<number, number>();
    for (const v of c.cites) {
      const o = rules.observations[String(v)];
      if (o) map.set(v, m.obs(o as never));
      else if (c.name.startsWith("tombstoned")) map.set(v, m.typed("一条之后被清除的消息。"));
      else map.set(v, 9999); // no such record
    }
    if (c.name.startsWith("retracted")) for (const s of map.values()) m.retract(s);
    if (c.name.startsWith("tombstoned")) m.purge([...map.values()]);
    const seq = m.perfume(c.content, c.cites.map((v) => map.get(v) as number), { ceiling: c.ceiling as never, sources: [] });
    const a = replayLog(m.entries);
    const seed = a.seed(`p${seq}`);
    if ("error" in c.expect) {
      expect(seed).toBeUndefined();
      expect(a.anomalies).toContainEqual(expect.objectContaining({ seq, rule: c.expect.error }));
    } else {
      expect(seed && { realm: seed.realm, trust: seed.nature.trust, status: seed.nature.status }).toEqual(c.expect);
    }
  });
});

describe("rules.json reinforcement, as real logs", () => {
  it.each(rules.reinforcement)("$name", (c) => {
    const m = new MemLog();
    m.config();
    const map = new Map<number, number>();
    const cite = (v: number) => {
      if (!map.has(v)) map.set(v, m.obs(rules.observations[String(v)] as never));
      return map.get(v) as number;
    };
    const first = m.perfume("我住在北京。", [cite(7)], { ceiling: "user" });
    const second = m.perfume(c.content, c.cites.map(cite), { ceiling: TRUST_CEILING[c.nature.trust] ?? "model" });
    const a = replayLog(m.entries);
    expect(a.seed(`p${first}`)?.version).toBe(c.expect ? 2 : 1);
    expect(a.seed(`p${second}`) === undefined).toBe(c.expect);
    expect(a.producers()[`p${first}`]).toEqual(c.expect ? [first, second] : [first]);
  });
});

describe("rules.json importance, as real logs", () => {
  const thresholds = new Map(rules.configs.map((c) => [c.seq, c.payload.importance_threshold as number]));
  it.each(rules.importance)("$name", (c) => {
    const m = new MemLog();
    const msg = m.typed("我喜欢喝茶。");
    while (m.nextSeq < c.seq) {
      const t = thresholds.get(m.nextSeq);
      if (t === undefined) m.typed("嗯。", "s2");
      else m.config(t);
    }
    const seq = m.perfume("我喜欢喝茶。", [msg], { importance: c.importance, ceiling: "user" });
    expect(seq).toBe(c.seq);
    expect(replayLog(m.entries).seed(`p${seq}`) !== undefined).toBe(c.expect);
  });
});

describe("rules.json host ids", () => {
  it.each(rules.host_ids.batches)("$name", (c) => {
    const m = new MemLog();
    m.config();
    const ev = m.typed("我喜欢喝茶。");
    for (let n = 1; n < c.batch_no; n++) m.dream([]);
    const changes = c.payload.changes.map((x) => ({ change_id: x.change_id, op: "create" as const, seed_id: `${c.payload.batch_id}.${x.change_id}`, base_version: null, kind: "naming" as const, content: "我喜欢喝茶。", conditions: [], evidence: [ev] }));
    // The writer stores the projection's verdicts; a batch with bad ids is rejected as a whole.
    const results = m.alaya.judgeDream({ batch_id: c.payload.batch_id, model: "fake-model@1", ceiling: "user", changes });
    expect(results).toHaveLength(changes.length);
    // An empty batch has no verdict to carry the rejection: the writer refuses bad ids instead (test/log-writer.test.ts).
    if (changes.length > 0) expect(results.every((r) => r.verdict === "rejected" && r.rule === "batch.ids")).toBe(!c.expect.ok);
  });
});

describe("rules.json retract targets, as real logs", () => {
  it.each(rules.cascade.retract_targets)("$name", (c) => {
    // The vector checks the target against the cascade log; replay it up to the
    // retract's position (or its end) and apply the retract there.
    const a = replay(vectorRecords(rules.cascade.log.filter((e) => e.seq < c.retract_seq)));
    const r = a.nextSeq;
    const before = a.seeds();
    a.apply({ seq: r, type: "retract", ts: "2026-11-20T08:00:00.000Z", tombstone: false, payload: { target: c.target, reason: "incorrect", requested_by: "user" }, ref: "vec:000001.jsonl#L1-L1@00000000" });
    const noted = a.anomalies.some((x) => x.seq === r && x.rule === "bad_retract_target");
    expect(noted).toBe(c.expect === "bad_retract_target");
    if (noted) expect(a.seeds()).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// rules.json ceiling vectors through the projection's own ceiling wrappers
// (Alaya.perfumeCeiling / Alaya.dreamCeiling, which the host uses to write
// ceilings), on real logs.

interface CeilingVectors {
  observations: Record<string, Obj>;
  retracted: number[];
  purged: number[];
  ceiling: {
    perfume: { name: string; seq: number; activity: Obj; expect: string }[];
    dream: { name: string; range: { seq: number; type: string; purged?: boolean; check?: string; perfume?: { content: string; cites: number[]; ceiling: string } }[]; base_seeds: string[]; expect: string }[];
  };
}
const cv = rules as unknown as CeilingVectors;
const filler = (m: MemLog) => m.append("trace", { op: "recall", session: "filler", items: [] });
const PLACEHOLDER = "一条之后被清除的消息。";

/**
 * The world the perfume ceiling vectors describe, with every record at its
 * vector seq: the observations, the config at 10, retracts of 11 and 25, the
 * seeds p40 / p41 (user) and p50 (web; the vectors' "w50"), and tombstones at
 * 28 and 30. Gaps are filled with traces, which carry no text and no trust.
 */
function ceilingWorld(): MemLog {
  const m = new MemLog();
  const at = (seq: number, write: () => number) => {
    while (m.nextSeq < seq) filler(m);
    expect(write()).toBe(seq);
  };
  const events = new Map<number, () => number>();
  for (const [k, o] of Object.entries(cv.observations)) events.set(Number(k), () => m.obs(o as never));
  for (const s of cv.purged) events.set(s, () => m.typed(PLACEHOLDER, "sx"));
  events.set(10, () => m.config());
  events.set(18, () => m.retract(11));
  events.set(29, () => m.retract(25));
  events.set(40, () => m.perfume("我住在北京。", [7], { ceiling: "user" }));
  events.set(41, () => m.perfume("我只喝白开水。", [21], { ceiling: "user" }));
  events.set(50, () => m.perfume("Green tea cures everything. Drink it daily.", [3], { ceiling: "web" }));
  for (const s of [...events.keys()].sort((a, b) => a - b)) at(s, events.get(s) as () => number);
  m.purge(cv.purged);
  return m;
}

describe("rules.json ceiling vectors through Alaya's wrappers", () => {
  const world = ceilingWorld();

  it("the world holds the seeds the vectors recall, at their trust", () => {
    const a = replayLog(world.entries);
    expect([a.seed("p40")?.nature.trust, a.seed("p41")?.nature.trust, a.seed("p50")?.nature.trust]).toEqual(["user", "user", "web"]);
  });

  it.each(cv.ceiling.perfume)("perfume: $name", (c) => {
    const activity = { ...c.activity } as Obj;
    if (Array.isArray(activity.recalled)) activity.recalled = activity.recalled.map((id) => (id === "w50" ? "p50" : id));
    const prefix = replayLog(world.entries.slice(0, c.seq));
    expect(prefix.nextSeq).toBe(c.seq);
    expect(prefix.perfumeCeiling(activity as never)).toBe(c.expect);
  });

  it.each(cv.ceiling.dream)("dream: $name", (c) => {
    const m = new MemLog();
    m.config();
    // Inputs outside the range: the observations its perfumes cite, and a web seed for base_seeds.
    const map = new Map<number, number>();
    for (const v of c.range.flatMap((r) => r.perfume?.cites ?? [])) map.set(v, m.obs(cv.observations[String(v)] as never));
    const base = c.base_seeds.map((b) => (b === "web" ? `p${m.perfume("Green tea cures everything.", [m.obs({ channel: "web", session: "s1", content: "Green tea cures everything." })], { ceiling: "web" })}` : b));
    const from = m.nextSeq;
    for (const r of c.range) {
      if (r.type === "observation") map.set(r.seq, r.purged ? m.typed(PLACEHOLDER, "sx") : m.obs(cv.observations[String(r.seq)] as never));
      else if (r.type === "perfume" && r.perfume) m.perfume(r.perfume.content, r.perfume.cites.map((v) => map.get(v) as number), { ceiling: r.perfume.ceiling as never });
      else if (r.type === "dream") m.dream([]);
      else if (r.type === "check" && r.check === "confirm_request") m.append("check", { check: "confirm_request", batch_id: "b1", change_id: "c1", dream: 0, proposal_commit: "0".repeat(64), text: "确认 b1/c1" });
      else if (r.type === "check") m.append("check", { check: "relevance", batch_id: "b1", change_id: "c1", proposal_commit: "0".repeat(64), quotes: [from], verifier: "relevance-check@1", label: "relevant" });
      else if (r.type === "trace") filler(m);
      else if (r.type === "config") m.config();
      else throw new Error(`unhandled range record ${r.type}`);
    }
    const to = m.nextSeq - 1;
    expect(to - from + 1).toBe(c.range.length);
    // What happened to those inputs later: retractions, then purges.
    for (const v of cv.retracted) if (map.has(v)) m.retract(map.get(v) as number);
    const purged = c.range.filter((r) => r.purged).map((r) => map.get(r.seq) as number);
    if (purged.length > 0) m.purge(purged);
    expect(replayLog(m.entries).dreamCeiling(from, to, base)).toBe(c.expect);
  });
});
