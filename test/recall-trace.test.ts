// Recall traces written to the log (spec/README.md section 3,
// "Trace"): the record shapes the schema accepts, the salted query digest over
// the sanitized request, the per-namespace rate limit that merges excess traces
// into one count record, purge of traces, verify over the new records, and
// byte-identical logs from an injected clock. All data is synthetic.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { projectionVerifyExtension, replayLog, toReplayRecord } from "../src/alaya/index.js";
import type { Alaya } from "../src/alaya/index.js";
import { payloadCommit } from "../src/jcs.js";
import type { Json } from "../src/jcs.js";
import { LogWriter, verifyLog } from "../src/log/index.js";
import type { LiveEntry, LogEntry, TraceItem, TracePayload } from "../src/log/index.js";
import { lineSchemaError } from "../src/log/schema.js";
import { RecallError, TracedRecall } from "../src/index.js";
import { MAX_COALESCED_ITEMS, TRACE_RATE_LIMIT, TRACE_RATE_WINDOW_MS, TraceCoalescer, traceRequest } from "../src/recall/index.js";
import type { TraceProjection } from "../src/recall/index.js";
import { MemLog, NS } from "./fixtures/alaya/memlog.js";
import { prng, seededSalt, tempRoot } from "./fixtures/log/helpers.js";

interface Ev {
  t: number;
  session?: string;
  items?: TraceItem[];
  flush?: true;
}
interface TraceDoc {
  constants: { rate_limit: number; window_ms: number; max_coalesced_items: number };
  payloads: { name: string; valid: boolean; payload: Json }[];
  digest: { prefix_json: string; repeat: string; times: number; context: { session_tags: string[]; entities: string[]; task_type: string }; request: Json; salt: string; query_digest: string };
  rate_limit: { name: string; events: Ev[]; records: { ts: string; payload: TracePayload }[] }[];
}
const doc = JSON.parse(readFileSync(new URL("../spec/vectors/trace.json", import.meta.url), "utf8")) as TraceDoc;

const T0 = Date.parse("2026-11-21T00:00:00.000Z");
const HEX0 = "0".repeat(64);

/** A clock the test moves by hand. */
function handClock(start = T0) {
  const c = { t: start, now: () => new Date(c.t) };
  return c;
}

/** 16 conditions, each not(any(4 x any(...))) over 58 failing substring keywords: true when evaluated in full. */
function adversarialConditions(): object[] {
  const keyword = (i: number) => ({ keyword: `丁丁${String.fromCodePoint(0x4e10 + i)}` }); // never in the query
  const leaves = Array.from({ length: 58 }, (_, i) => keyword(i));
  const cond = { any: [leaves.slice(0, 16), leaves.slice(16, 32), leaves.slice(32, 48), leaves.slice(48)].map((l) => ({ any: l })) };
  return Array.from({ length: 16 }, () => ({ not: cond }));
}

/**
 * A namespace on disk: a user fact p<k>, and a dream seed whose condition holds from one minute after T0 on (so
 * it shows which `now` the conditions saw); with `hostile`, also a dream seed with adversarial conditions. Built
 * with MemLog, written as the segment file.
 */
function namespace(seed = 7, hostile = false) {
  const m = new MemLog(seed);
  m.config();
  const obs = m.typed("I only drink green tea.", "s1");
  const fact = `p${m.perfume("I only drink green tea.", [obs])}`;
  const batch = m.alaya.nextBatchId();
  const from = new Date(T0 + 60_000).toISOString();
  m.switch(
    m.dream([
      { op: "create", seed_id: `${batch}.c1`, base_version: null, kind: "naming", content: "green tea after the first minute", conditions: [{ all: [{ time: { from } }, { not: { keyword: "zzz" } }] }], evidence: [obs] },
      ...(hostile ? [{ op: "create", seed_id: `${batch}.c2`, base_version: null, kind: "naming", content: "丁丁 hostile", conditions: adversarialConditions(), evidence: [obs] }] : []),
    ] as never),
  );
  const timed = `${batch}.c1`;
  const root = tempRoot();
  mkdirSync(join(root, NS));
  writeFileSync(join(root, NS, "000001.jsonl"), m.segmentText());
  const clock = handClock();
  const writer = LogWriter.open(root, NS, { salt: seededSalt(prng(seed)), clock: clock.now });
  const alaya = replayLog(writer.log());
  return { root, writer, alaya, clock, obs, fact, timed, traced: new TracedRecall(writer, { now: clock.now }) };
}

/**
 * A projection double for rate-limit cases whose seed ids name no real log: it follows the writer's log by
 * citation, as an Alaya does, and has every seed `has` accepts at every version.
 */
function anySeed(has: (id: string) => boolean = () => true): TraceProjection {
  let nextSeq = 0;
  let lastRef: string | undefined;
  return {
    get nextSeq() {
      return nextSeq;
    },
    get lastRef() {
      return lastRef;
    },
    isStale: false,
    apply(r) {
      nextSeq = r.seq + 1;
      lastRef = r.ref;
    },
    seed: (id) => (has(id) ? { version: Number.MAX_SAFE_INTEGER } : undefined),
  };
}

/** An empty namespace on disk and its writer, for coalescer cases that need no seeds. */
function emptyWriter() {
  return LogWriter.open(tempRoot(), NS);
}

const traces = (log: readonly LogEntry[]) => log.filter((e): e is LiveEntry & { type: "trace" } => e.kind === "live" && e.type === "trace");
const segment = (root: string) => readFileSync(join(root, NS, "000001.jsonl"), "utf8");

describe("trace vectors", () => {
  it("constants match the spec", () => {
    expect(doc.constants).toEqual({ rate_limit: TRACE_RATE_LIMIT, window_ms: TRACE_RATE_WINDOW_MS, max_coalesced_items: MAX_COALESCED_ITEMS });
  });

  it.each(doc.payloads)("schema: $name -> valid $valid", ({ payload, valid }) => {
    const line = { header: { schema_version: 1, seq: 0, ts: "2026-11-21T00:00:00.000Z", type: "trace", ns: NS, payload_commit: HEX0, prev: null, hash: HEX0 }, salt: "0".repeat(32), payload };
    expect(lineSchemaError(line) === null).toBe(valid);
  });

  it("query_digest: the sanitized request, salted with the record's own salt", async () => {
    const d = doc.digest;
    const text = (JSON.parse(d.prefix_json) as string) + d.repeat.repeat(d.times);
    const root = tempRoot();
    const writer = LogWriter.open(root, NS, { salt: () => d.salt });
    const alaya = replayLog(writer.log());
    const r = await new TracedRecall(writer, { now: () => new Date(T0) }).recall(alaya, "s1", { text }, d.context);
    // Retrieval used the sanitized text; the digested request below still holds the whole repaired, cut query.
    expect(r.trace.query).toEqual({ repaired: true, truncated: true, sanitized: { rule: "last_sentence", from: 8192, to: 250 } });
    const [e] = r.log.written;
    expect(e?.type === "trace" && e.payload).toEqual({ op: "recall", session: "s1", mode: "raw", query_digest: d.query_digest, items: [] });
    expect(payloadCommit(d.salt, d.request)).toBe(d.query_digest);
    expect(traceRequest("raw", (d.request as { query: string }).query, d.context)).toEqual(d.request);
    // The query text is not in the log: not in any header, not in any payload.
    expect(segment(root)).not.toContain(d.repeat.repeat(8));
    writer.close();
  });

  it.each(doc.rate_limit)("rate limit: $name", ({ events, records }) => {
    // Replays the events through the rate limit, counting one-recall records written so far as TracedRecall counts them in the log.
    // Coalesced records are written by the coalescer through its writer, as TracedRecall's are, filtered against a
    // projection that has every seed the events name.
    const writer = emptyWriter();
    const c = new TraceCoalescer(writer);
    const out: { ts: string; t: number; payload: TracePayload }[] = [];
    const named = new Set(events.flatMap((e) => (e.items ?? []).map((i) => i.seed_id)));
    const live = anySeed((id) => named.has(id));
    const record = (e: LiveEntry | null, t: number) => {
      if (e !== null && e.type === "trace") out.push({ ts: e.header.ts, t, payload: e.payload });
    };
    for (const ev of events) {
      const ts = new Date(ev.t).toISOString();
      if (ev.flush) {
        record(c.drain(live, new Date(ev.t)), ev.t);
        continue;
      }
      const recent = out.filter((r) => r.payload.coalesced === undefined && r.t > ev.t - TRACE_RATE_WINDOW_MS).length;
      const d = c.offer(ts, ev.items ?? [], recent, ev.t, live);
      record(d.flush, ev.t);
      if (d.write) out.push({ ts, t: ev.t, payload: { op: "recall", session: ev.session as string, mode: "raw", items: ev.items ?? [] } });
    }
    writer.close();
    expect(out.map(({ ts, payload }) => ({ ts, payload }))).toEqual(records);
  });
});

describe("TracedRecall: one trace per recall", () => {
  it("writes ids, versions and outcomes only, with the clock's instant as both now and ts", async () => {
    const { root, writer, alaya, clock, fact, timed, traced } = namespace();
    const before = writer.nextSeq;
    const r = await traced.recall(alaya, "s9", { text: "green tea" }, { session_tags: ["home"] });
    expect(r.items.map((i) => i.seed_id)).toEqual([fact]);
    expect(r.log.held).toBe(false);
    expect(r.log.written).toHaveLength(1);
    const e = r.log.written[0] as LiveEntry & { type: "trace" };
    expect(e.seq).toBe(before);
    expect(e.header.ts).toBe("2026-11-21T00:00:00.000Z");
    expect(Object.keys(e.payload).sort()).toEqual(["items", "mode", "op", "query_digest", "session"]);
    expect(e.payload).toMatchObject({ op: "recall", session: "s9", mode: "raw" });
    expect(e.payload.items).toEqual(r.trace.items);
    expect(e.payload.items.find((i) => i.seed_id === timed)?.outcome).toBe("hit_not_activated");
    expect(e.payload.query_digest).toBe(payloadCommit(e.salt, { mode: "raw", query: "green tea", session_tags: ["home"], entities: [] }));
    // The projection followed the writer: it has seen the trace.
    expect(alaya.nextSeq).toBe(writer.nextSeq);

    // One minute later the time-conditioned seed activates: the conditions saw the clock's instant.
    clock.t = T0 + 60_000;
    const later = await traced.recall(alaya, "s9", { text: "green tea" }, {});
    expect(later.trace.items.find((i) => i.seed_id === timed)?.outcome).toBe("activated");
    expect(later.log.written[0]?.header.ts).toBe("2026-11-21T00:01:00.000Z");

    // A clock behind the log: now and ts are the last record's ts (ts never goes backwards).
    clock.t = T0;
    const back = await traced.recall(alaya, "s9", { text: "green tea" }, {});
    expect(back.log.written[0]?.header.ts).toBe("2026-11-21T00:01:00.000Z");
    expect(back.trace.items.find((i) => i.seed_id === timed)?.outcome).toBe("activated");
    // Trace lines carry ids only: no seed content, no query text.
    const traceLines = segment(root).split("\n").filter((l) => l.includes('"type":"trace"'));
    expect(traceLines).toHaveLength(3);
    for (const l of traceLines) expect(l).not.toMatch(/green|tea/);
    writer.close();
  });

  it("records budget_exhausted and seed_cap_exceeded in the log", async () => {
    const { writer, alaya, fact, timed, traced } = namespace(7, true);
    // Budget 1: the fact has no conditions (no work, activated); the timed seed's condition needs more than one unit.
    const small = await traced.recall(alaya, "s1", { text: "green tea" }, {}, { budget: 1 });
    const e = small.log.written[0] as LiveEntry & { type: "trace" };
    expect(e.payload.items).toEqual([
      { seed_id: fact, version: 1, outcome: "activated" },
      { seed_id: timed, version: 1, outcome: "budget_exhausted" },
    ]);
    // Default budget, a long CJK query: the adversarial seed is stopped at the per-seed cap.
    const big = await traced.recall(alaya, "s1", { text: "丁".repeat(8192) }, {});
    const f = big.log.written[0] as LiveEntry & { type: "trace" };
    expect(f.payload.items.map((i) => i.outcome)).toContain("seed_cap_exceeded");
    expect(f.payload.items).toEqual(big.trace.items);
    writer.close();
  });

  it("refuses a context with now, another namespace or a bad session, and writes nothing", async () => {
    const { writer, alaya, traced } = namespace();
    const n = writer.nextSeq;
    await expect(traced.recall(alaya, "s1", { text: "tea" }, { now: "2026-11-21T00:00:00.000Z" } as never)).rejects.toMatchObject({ code: "bad_context", path: "/now" });
    await expect(traced.recall(alaya, "s1", { text: "tea" }, { ns: "other" })).rejects.toMatchObject({ code: "bad_context", path: "/ns" });
    await expect(traced.recall(alaya, "bad session", { text: "tea" }, {})).rejects.toBeInstanceOf(RecallError);
    await expect(traced.recall(alaya, "s1", { text: 3 } as never, {})).rejects.toMatchObject({ code: "bad_query" });
    expect(writer.nextSeq).toBe(n);
    writer.close();
  });
});

describe("TracedRecall: per-namespace rate limit", () => {
  /** 70 recalls 0.5 s apart, one at 70 s, one at 91 s (as the flood vector). */
  async function flood(seed = 7) {
    const ns = namespace(seed);
    const { alaya, clock, traced } = ns;
    const results = [];
    for (let i = 0; i < 70; i++) {
      clock.t = T0 + 500 * i;
      results.push(await traced.recall(alaya, `s${(i % 2) + 1}`, { text: "green tea" }, {}));
    }
    clock.t = T0 + 70_000;
    results.push(await traced.recall(alaya, "s1", { text: "green tea" }, {}));
    clock.t = T0 + 91_000;
    results.push(await traced.recall(alaya, "s1", { text: "green tea" }, {}));
    return { ...ns, results };
  }

  it("writes 60 traces per window, merges the rest into one count record, and writes it a window later", async () => {
    const { writer, results, traced } = await flood();
    expect(results.slice(0, 60).every((r) => !r.log.held && r.log.written.length === 1)).toBe(true);
    expect(results.slice(60, 70).every((r) => r.log.held && r.log.written.length === 0)).toBe(true);
    expect(results[70]?.log).toMatchObject({ held: false });
    expect(results[70]?.log.written).toHaveLength(1);
    expect(traced.held).toBe(0);
    const last = results[71]?.log.written ?? [];
    expect(last).toHaveLength(2);
    const [co, own] = last as (LiveEntry & { type: "trace" })[];
    const items = results[60]?.trace.items.map((i) => ({ seed_id: i.seed_id, version: i.version, outcome: i.outcome, count: 10 }));
    expect(co?.payload).toEqual({ op: "recall", mode: "raw", items, coalesced: { count: 10, from_ts: "2026-11-21T00:00:30.000Z", to_ts: "2026-11-21T00:00:34.500Z" } });
    expect(co?.header.ts).toBe("2026-11-21T00:01:31.000Z");
    expect(own?.payload.session).toBe("s1");
    // 72 recalls, 63 trace records: 62 one-recall records and one count record standing for 10.
    const all = traces(writer.log());
    expect(all).toHaveLength(63);
    expect(all.filter((e) => e.payload.coalesced !== undefined)).toHaveLength(1);
    writer.close();
  });

  it("flush writes held traces; the count survives a restart because it is read from the log", async () => {
    const ns = namespace();
    const { root, alaya, clock, traced } = ns;
    let writer = ns.writer;
    for (let i = 0; i < 62; i++) await traced.recall(alaya, "s1", { text: "green tea" }, {});
    expect(traced.held).toBe(2);
    const f = traced.flush(alaya) as LiveEntry & { type: "trace" };
    expect(f.payload.coalesced).toMatchObject({ count: 2 });
    expect(traced.flush(alaya)).toBeNull();
    writer.close();
    // A new process: the 60 traces of this window are still counted.
    writer = LogWriter.open(root, NS, { clock: clock.now });
    const again = new TracedRecall(writer, { now: clock.now });
    const r = await again.recall(replayLog(writer.log()), "s1", { text: "green tea" }, {});
    expect(r.log.held).toBe(true);
    writer.close();
  });

  it("caps a count record at 256 items and counts the rest as dropped", () => {
    const writer = emptyWriter();
    const c = new TraceCoalescer(writer);
    const ts = "2026-11-21T00:00:00.000Z";
    const items = (from: number) => Array.from({ length: 200 }, (_, k) => ({ seed_id: `p${from + k}`, version: 1, outcome: "activated" as const }));
    const live = anySeed();
    const t = Date.parse(ts);
    expect(c.offer(ts, items(0), TRACE_RATE_LIMIT, t, live)).toEqual({ flush: null, write: false });
    c.offer(ts, items(0), TRACE_RATE_LIMIT, t, live);
    c.offer(ts, items(1000), TRACE_RATE_LIMIT, t, live);
    const e = c.drain(live, new Date(t)) as LiveEntry & { type: "trace" };
    writer.close();
    const p = e.payload;
    expect(c.held).toBe(0);
    expect(p.items).toHaveLength(MAX_COALESCED_ITEMS);
    expect(p.items[0]).toEqual({ seed_id: "p0", version: 1, outcome: "activated", count: 2 });
    expect(p.items.at(-1)?.seed_id).toBe("p1055");
    expect(p.coalesced).toEqual({ count: 3, from_ts: ts, to_ts: ts, dropped: 144 });
  });
});

describe("TracedRecall: purge, verify, determinism", () => {
  it("verify accepts the new records, and a purge of the fact's source clears every trace that names it", async () => {
    const { root, writer, alaya, obs, fact, traced } = await (async () => {
      const ns = namespace();
      for (let i = 0; i < 62; i++) await ns.traced.recall(ns.alaya, "s1", { text: "green tea" }, {});
      ns.traced.flush(ns.alaya);
      return ns;
    })();
    const named = traces(writer.log()).filter((e) => e.payload.items.some((i) => i.seed_id === fact));
    expect(named).toHaveLength(61);
    let report = verifyLog(root, NS, { extensions: [projectionVerifyExtension] });
    expect(report.findings).toEqual([]);
    expect(report.notEvaluated).toEqual([]);

    const plan = alaya.purgeCascade([obs]);
    if ("error" in plan) throw new Error(plan.error);
    for (const e of named) expect(plan.cascade).toContain(e.seq);
    writer.purge({ targets: [obs], cascade: plan.cascade, reason: "user_request", requested_by: "user" });
    for (const e of named) expect(writer.log()[e.seq]?.kind).toBe("tombstone");
    const text = segment(root);
    for (const e of named) {
      if (e.payload.query_digest !== undefined) expect(text).not.toContain(e.payload.query_digest);
    }
    expect(text).not.toContain("I only drink green tea.");
    report = verifyLog(root, NS, { extensions: [projectionVerifyExtension] });
    expect(report.findings).toEqual([]);

    // Recall after the purge: a fresh replay; the old projection is stale and is refused.
    const fresh: Alaya = replayLog(writer.log());
    await expect(traced.recall(alaya, "s1", { text: "green tea" }, {})).rejects.toThrow(/stale/);
    const r = await traced.recall(fresh, "s1", { text: "green tea" }, {});
    expect(r.items.map((i) => i.seed_id)).not.toContain(fact);
    writer.close();
  });

  it("the same clock and salts give byte-identical logs", async () => {
    const run = async () => {
      const ns = namespace(11);
      for (let i = 0; i < 65; i++) {
        ns.clock.t = T0 + 250 * i;
        await ns.traced.recall(ns.alaya, "s1", { text: i % 2 ? "green tea" : "tea after the first minute" }, {});
      }
      ns.clock.t = T0 + 120_000;
      await ns.traced.recall(ns.alaya, "s2", { text: "green tea" }, {});
      ns.writer.close();
      return segment(ns.root);
    };
    const a = await run();
    expect(await run()).toBe(a);
    expect(a.split("\n").filter((l) => l.includes('"coalesced"'))).toHaveLength(1);
  });
});

// Purge and held (coalesced) traces.
describe("TracedRecall: purge reaches held traces", () => {
  /** 62 recalls in one window (2 held), then a purge of the fact's source observation. */
  async function heldThenPurged() {
    const ns = namespace();
    for (let i = 0; i < 62; i++) await ns.traced.recall(ns.alaya, "s1", { text: "green tea" }, {});
    expect(ns.traced.held).toBe(2);
    const plan = ns.alaya.purgeCascade([ns.obs]);
    if ("error" in plan) throw new Error(plan.error);
    ns.writer.purge({ targets: [ns.obs], cascade: plan.cascade, reason: "user_request", requested_by: "user" });
    expect(verifyLog(ns.root, NS, { extensions: [projectionVerifyExtension] }).findings).toEqual([]);
    return ns;
  }
  const clean = (root: string) => expect(verifyLog(root, NS, { extensions: [projectionVerifyExtension] }).findings).toEqual([]);

  it("flush after a purge leaves the purged seeds out; a stale projection is refused and nothing is lost", async () => {
    const { root, writer, alaya, fact, timed, traced } = await heldThenPurged();
    const n = writer.nextSeq;
    expect(() => traced.flush(alaya)).toThrow(/stale/);
    expect(writer.nextSeq).toBe(n);
    expect(traced.held).toBe(2);
    const fresh = replayLog(writer.log());
    const e = traced.flush(fresh) as LiveEntry & { type: "trace" };
    expect(e.payload.coalesced).toMatchObject({ count: 2 });
    const ids = e.payload.items.map((i) => i.seed_id);
    expect(ids).not.toContain(fact);
    expect(ids).not.toContain(timed);
    for (const id of ids) expect(fresh.seed(id)).toBeDefined();
    clean(root);
  });

  it("the next recall a window later writes the held batch without the purged seeds", async () => {
    const { root, writer, alaya, clock, fact, traced } = await heldThenPurged();
    await expect(traced.recall(alaya, "s1", { text: "green tea" }, {})).rejects.toThrow(/stale/);
    expect(traced.held).toBe(2);
    clock.t = T0 + 61_000;
    const r = await traced.recall(replayLog(writer.log()), "s1", { text: "green tea" }, {});
    const [co] = r.log.written as (LiveEntry & { type: "trace" })[];
    expect(co?.payload.coalesced).toMatchObject({ count: 2 });
    expect(co?.payload.items.map((i) => i.seed_id)).not.toContain(fact);
    clean(root);
  });

  it("a purge that lands while retrieval runs fails the recall and writes no trace", async () => {
    const { root, writer, alaya, obs, traced } = namespace();
    const purging = {
      name: "purging@1",
      retrieve: (input: { seeds: { seed_id?: string; id: string }[] }) => {
        const plan = alaya.purgeCascade([obs]);
        if ("error" in plan) throw new Error(plan.error);
        writer.purge({ targets: [obs], cascade: plan.cascade, reason: "user_request", requested_by: "user" });
        return input.seeds.map((s) => ({ seed_id: s.id, score: 1 }));
      },
    };
    const n = writer.nextSeq;
    await expect(traced.recall(alaya, "s1", { text: "green tea" }, {}, { retriever: purging as never })).rejects.toThrow(/purge landed/);
    expect(traces(writer.log()).filter((e) => e.seq >= n)).toEqual([]);
    clean(root);
  });
});

describe("TracedRecall: robustness", () => {
  it("from_ts / to_ts are the earliest and latest held ts, and the batch is due a window after the earliest clock reading", () => {
    const writer = emptyWriter();
    const c = new TraceCoalescer(writer);
    const live = anySeed();
    const t = (ms: number) => new Date(T0 + ms).toISOString();
    c.offer(t(2000), [], TRACE_RATE_LIMIT, T0 + 2000, live);
    c.offer(t(1000), [], TRACE_RATE_LIMIT, T0 + 1000, live); // a recall that started earlier and finished later
    expect(c.due(T0 + 60_999)).toBe(false);
    expect(c.due(T0 + 61_000)).toBe(true);
    const e = c.drain(live, new Date(T0 + 61_000));
    writer.close();
    expect(e?.type === "trace" && e.payload.coalesced).toEqual({ count: 2, from_ts: t(1000), to_ts: t(2000) });
  });

  it("refuses a projection of another log, even a shorter one, and writes nothing", async () => {
    const { writer, traced } = namespace();
    const other = new MemLog(99);
    other.config();
    other.typed("Something else entirely.", "s1");
    const foreign = replayLog(other.entries);
    expect(foreign.nextSeq).toBeLessThan(writer.nextSeq);
    const n = writer.nextSeq;
    await expect(traced.recall(foreign, "s1", { text: "green tea" }, {})).rejects.toThrow(/not a projection of this writer's log/);
    expect(foreign.nextSeq).toBe(2);
    expect(writer.nextSeq).toBe(n);
    writer.close();
  });

  it("when the trace cannot be written, recall throws and the held traces are kept", async () => {
    const { writer, alaya, clock, traced } = namespace();
    for (let i = 0; i < 62; i++) await traced.recall(alaya, "s1", { text: "green tea" }, {});
    writer.close();
    clock.t = T0 + 61_000;
    await expect(traced.recall(alaya, "s1", { text: "green tea" }, {})).rejects.toMatchObject({ code: "lock.not_held" });
    expect(traced.held).toBe(2);
    expect(() => traced.flush(alaya)).toThrow();
    expect(traced.held).toBe(2);
  });

  it("a future-dated record freezes ts and now, but the rate limit keeps running on the clock", async () => {
    const { writer, alaya, clock, traced } = namespace();
    const future = new Date(T0 + 86_400_000);
    writer.appendTrace({ op: "recall", session: "host", items: [] }, undefined, future);
    const n = writer.nextSeq;
    for (let i = 0; i < 130; i++) {
      clock.t = T0 + 1000 * i;
      const r = await traced.recall(alaya, "s1", { text: "green tea" }, {});
      for (const e of r.log.written) expect(e.header.ts).toBe(future.toISOString());
    }
    const added = traces(writer.log()).filter((e) => e.seq >= n);
    // 59 one-recall records (the future-dated one counts in every window until the clock passes it), then held;
    // a clock window after the first held one (i = 59) the batch is written, at i = 119.
    expect(added.filter((e) => e.payload.coalesced === undefined)).toHaveLength(59);
    const co = added.filter((e) => e.payload.coalesced !== undefined);
    expect(co).toHaveLength(1);
    expect(co[0]?.payload.coalesced?.count).toBe(60);
    expect(traced.held).toBe(11);
    writer.close();
  });
});

// A host that drives the coalescer itself, before it calls TracedRecall or alongside it.
describe("TraceCoalescer: a host calling it directly", () => {
  const held = (seed_id: string): TraceItem[] => [{ seed_id, version: 1, outcome: "activated" }];
  const iso = (ms: number) => new Date(ms).toISOString();
  const t1 = T0 + TRACE_RATE_WINDOW_MS;

  /** A coalescer over the namespace fixture holding one trace (items `items`), then a purge of the fact's source. */
  function heldThenPurged(items: (fact: string) => TraceItem[]) {
    const ns = namespace();
    const c = new TraceCoalescer(ns.writer);
    c.offer(iso(T0), items(ns.fact), TRACE_RATE_LIMIT, T0, ns.alaya);
    expect(c.held).toBe(1);
    const plan = ns.alaya.purgeCascade([ns.obs]);
    if ("error" in plan) throw new Error(plan.error);
    ns.writer.purge({ targets: [ns.obs], cascade: plan.cascade, reason: "user_request", requested_by: "user" });
    return { ...ns, c, purgedAt: ns.writer.nextSeq };
  }

  it("keeps the held count when writing the due coalesced record fails", () => {
    const { writer, alaya, fact } = namespace();
    const c = new TraceCoalescer(writer);
    c.offer(iso(T0), held(fact), TRACE_RATE_LIMIT, T0, alaya);
    expect(c.held).toBe(1);
    const append = vi.spyOn(writer, "appendTrace").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    let thrown: unknown;
    try {
      c.offer(iso(t1), held(fact), 0, t1, alaya);
    } catch (e) {
      thrown = e;
    }
    // The batch is still held: the failed write lost nothing.
    expect(c.held).toBe(1);
    expect(append).toHaveBeenCalledTimes(1);
    expect(thrown).toBeInstanceOf(Error);
    append.mockRestore();
    // A later write that succeeds carries the count.
    const d = c.offer(iso(t1), held(fact), 0, t1, alaya);
    expect(d.write).toBe(true);
    expect(c.held).toBe(0);
    const co = traces(writer.log()).filter((e) => e.payload.coalesced !== undefined);
    expect(co.map((e) => e.payload.coalesced?.count)).toEqual([1]);
    expect(d.flush).toBe(co[0]);
    writer.close();
  });

  it("does not write held items for seeds a purge removed (a fresh replay)", () => {
    const { writer, fact, c, purgedAt } = heldThenPurged(held);
    const fresh = replayLog(writer.log());
    expect(fresh.seed(fact)).toBeUndefined();
    const d = c.offer(iso(t1), [], 0, t1, fresh);
    const after = traces(writer.log()).filter((e) => e.seq >= purgedAt);
    expect(after.map((e) => e.payload.items.map((i) => i.seed_id))).toEqual([[]]);
    expect(after[0]?.payload.coalesced?.count).toBe(1);
    expect(d.flush).toBe(after[0]);
    writer.close();
  });

  it("refuses the same projection instance the host held it with, not synced past the purge, and writes nothing", () => {
    const { writer, alaya, fact, c, purgedAt } = heldThenPurged(held);
    // The host's own instance has not seen the purge record: it is behind, not stale, and still has the fact.
    expect(alaya.isStale).toBe(false);
    expect(alaya.seed(fact)).toBeDefined();
    expect(() => c.offer(iso(t1), [], 0, t1, alaya)).toThrow(/stale/);
    expect(writer.nextSeq).toBe(purgedAt);
    expect(c.held).toBe(1);
    expect(() => c.drain(alaya, new Date(t1))).toThrow(/stale/);
    expect(writer.nextSeq).toBe(purgedAt);
    // With a fresh replay the record is written, without the fact.
    const e = c.drain(replayLog(writer.log()), new Date(t1)) as LiveEntry & { type: "trace" };
    expect(e.payload.items).toEqual([]);
    expect(traces(writer.log()).filter((x) => x.seq >= purgedAt && x.payload.items.some((i) => i.seed_id === fact))).toEqual([]);
    writer.close();
  });

  it("refuses a stale projection even when no held item names a seed", () => {
    const { writer, alaya, c, purgedAt } = heldThenPurged(() => []);
    for (let q = alaya.nextSeq; q < writer.log().length; q++) alaya.apply(toReplayRecord(writer.log()[q] as LogEntry));
    expect(alaya.isStale).toBe(true);
    expect(() => c.offer(iso(t1), [], 0, t1, alaya)).toThrow(/stale/);
    expect(writer.nextSeq).toBe(purgedAt);
    expect(c.held).toBe(1);
    writer.close();
  });

  it("refuses a projection of another namespace's log, and writes nothing", () => {
    const { writer, alaya, fact } = namespace();
    const c = new TraceCoalescer(writer);
    c.offer(iso(T0), held(fact), TRACE_RATE_LIMIT, T0, alaya);
    const other = new MemLog(99);
    other.config();
    other.typed("Something else entirely.", "s1");
    const foreign = replayLog(other.entries);
    expect(foreign.nextSeq).toBeGreaterThan(0);
    const n = writer.nextSeq;
    expect(() => c.offer(iso(t1), [], 0, t1, foreign)).toThrow(/not a projection of this writer's log/);
    expect(() => c.drain(foreign, new Date(t1))).toThrow(/not a projection of this writer's log/);
    expect(writer.nextSeq).toBe(n);
    expect(c.held).toBe(1);
    writer.close();
  });

  it("exposes no way to read or clear the held batch except by writing it", () => {
    const writer = emptyWriter();
    const c = new TraceCoalescer(writer) as unknown as Record<string, unknown>;
    for (const name of ["peek", "take", "clear", "hold", "pending"]) expect(c[name]).toBeUndefined();
    writer.close();
  });
});
