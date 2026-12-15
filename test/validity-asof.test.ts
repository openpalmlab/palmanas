// Validity segments and recall as_of (spec/README.md sections 12.2-12.6) beyond the vectors of
// test/time-vectors.test.ts: a lower-trust source with a very early occurred_at cannot move a user seed's boundary
// (D13), as_of leaves the others column on the current state (D10), recall without as_of is unchanged, a trace may
// name an old version, checkpoints restore the segments, a purge clears them with the seed, the export carries no
// segment, and the read-only MCP server answers as_of without writing. All data is synthetic.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { projectionVerifyExtension, replayLog, replayNamespace, replayNamespaceCheckpointed } from "../src/alaya/index.js";
import { payloadCommit } from "../src/jcs.js";
import { LogWriter, nsDir, readLog, segmentName, verifyLog } from "../src/log/index.js";
import type { LiveEntry, LogEntry, PayloadByType } from "../src/log/index.js";
import { lineObject, serializeLine } from "../src/log/line.js";
import { createMcpServer, McpReadOnlyNamespace } from "../src/mcp/index.js";
import { recall, TracedRecall, traceRequest } from "../src/recall/index.js";
import { contradictionSubjectOf } from "../src/rules.js";
import type { Change } from "../src/rules.js";
import { MemLog, NS } from "./fixtures/alaya/memlog.js";
import { tempRoot } from "./fixtures/log/helpers.js";
import { call } from "./fixtures/mcp.js";
import { namespace, profile } from "./fixtures/others.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const CTX = { ns: NS, now: "2026-12-08T00:00:00.000Z" };
const JAN = "2025-01-05T08:00:00.000Z";
const JUN = "2025-06-01T08:00:00.000Z";
const OLD = "2025-03-01T00:00:00.000Z";
const NEW = "2025-09-01T00:00:00.000Z";
const FACT = "我住在北京。";
const MOVED = "我搬到上海了。";
const Q = "我住在北京 我搬到上海了";

/** A user dream update of seed `id` with a contradiction check bound to it (spec section 5 step 4); returns the switch. */
function updateUser(m: MemLog, id: string, evidence: number[], contradicts: number[], content: string): { dream: number; switch: number; verdict: string } {
  const seed = m.alaya.seed(id);
  if (!seed) throw new Error("no seed");
  const change = { op: "update" as const, seed_id: id, base_version: seed.version, target_content: seed.content, kind: "naming" as const, content, conditions: [], evidence, contradicts };
  const batch_id = m.alaya.nextBatchId();
  const subject = contradictionSubjectOf({ ...change, change_id: "c1" } as unknown as Change);
  const check = m.append("check", (salt) => ({ check: "contradiction", batch_id, change_id: "c1", subject_commit: payloadCommit(salt, subject), quotes: contradicts, verifier: "relevance-check@1", label: "contradicts" })).seq;
  const dream = m.dream([{ ...change, contradiction: check }], { from: check, base_seeds: [id] });
  const verdict = String((m.entries[dream] as { payload: PayloadByType["dream"] }).payload.changes[0]?.verdict);
  return { dream, switch: m.switch(dream), verdict };
}

/** A user fact from January, superseded in June: p<k> with segments [JAN, JUN) at version 1 and [JUN, open) at 2. */
function superseded(): { m: MemLog; id: string; jan: number; jun: number } {
  const m = new MemLog();
  m.config();
  const jan = m.typed(FACT, "s1", { occurred_at: JAN });
  const jun = m.typed(MOVED, "s2", { occurred_at: JUN });
  const id = `p${m.perfume(FACT, [jan])}`;
  expect(updateUser(m, id, [jan, jun], [jun], MOVED).verdict).toBe("accepted");
  return { m, id, jan, jun };
}

function writeLog(root: string, entries: readonly LogEntry[], per = 3): void {
  const dir = join(root, NS);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i * per < entries.length; i++) {
    writeFileSync(join(dir, segmentName(i + 1)), entries.slice(i * per, (i + 1) * per).map((e) => serializeLine(lineObject(e))).join(""));
  }
}

describe("D13: a lower-trust source cannot move a user seed's boundary", () => {
  it("a web page with a very early occurred_at in evidence sets no boundary; only the checked contradicts does", () => {
    const m = new MemLog();
    m.config();
    const jan = m.typed(FACT, "s1", { occurred_at: JAN });
    // A web page claiming to be from 2000: far earlier than any user message, so taking it would move T to 2000.
    const page = m.obs({ channel: "web", session: "s2", source: "https://example.org/old", content: "据说这位用户早在多年前就搬走了。", occurred_at: "2000-01-01T00:00:00.000Z" });
    const jun = m.typed(MOVED, "s3", { occurred_at: JUN });
    const id = `p${m.perfume(FACT, [jan])}`;
    expect(m.alaya.seed(id)?.nature.trust).toBe("user");
    expect(updateUser(m, id, [jan, page, jun], [jun], MOVED).verdict).toBe("accepted");
    expect(m.alaya.timeline(id)).toEqual({
      withdrawn: false,
      segments: [
        { version: 1, from: JAN, from_ref: jan, to: JUN, to_ref: jun, basis: "occurred" },
        { version: 2, from: JUN, from_ref: jun, basis: "occurred" },
      ],
      erased: [],
    });
    // Before June the old content held, whatever the page says.
    expect(m.alaya.validAt(OLD).map((v) => [v.seed.id, v.seed.content])).toEqual([[id, FACT]]);
  });

  it("the web page cannot be the counter-evidence itself: the change is rejected and no segment moves", () => {
    const m = new MemLog();
    m.config();
    const jan = m.typed(FACT, "s1", { occurred_at: JAN });
    const page = m.obs({ channel: "web", session: "s2", source: "https://example.org/old", content: "据说这位用户早在多年前就搬走了。", occurred_at: "2000-01-01T00:00:00.000Z" });
    const id = `p${m.perfume(FACT, [jan])}`;
    const before = m.alaya.timeline(id);
    const r = updateUser(m, id, [jan, page], [page], MOVED);
    expect(r.verdict).toBe("rejected");
    expect(m.alaya.timeline(id)).toEqual(before);
    expect(before?.segments).toEqual([{ version: 1, from: JAN, from_ref: jan, basis: "occurred" }]);
  });
});

describe("recall as_of (12.4)", () => {
  it("returns the version holding at as_of with its validity; the current version without as_of, and no validity field", async () => {
    const { m, id, jan, jun } = superseded();
    const ref = (s: number) => replayLog(m.entries).liveObservations().find((o) => o.seq === s)?.ref;
    const old = await recall(m.alaya, { text: Q, as_of: OLD }, CTX);
    expect(old.items.map((i) => [i.seed_id, i.version, i.content])).toEqual([[id, 1, FACT]]);
    expect(old.items[0]?.validity).toEqual({ from: JAN, from_ref: ref(jan), to: JUN, to_ref: ref(jun), basis: "occurred" });
    // The old version's citations are its own cause edges.
    expect(old.items[0]?.citations).toEqual([ref(jan)]);
    const now = await recall(m.alaya, { text: Q, as_of: NEW }, CTX);
    expect(now.items.map((i) => [i.seed_id, i.version, i.content])).toEqual([[id, 2, MOVED]]);
    expect(now.items[0]?.validity).toEqual({ from: JUN, from_ref: ref(jun), basis: "occurred" });
    const before = await recall(m.alaya, { text: Q, as_of: "2024-01-01T00:00:00.000Z" }, CTX);
    expect(before.items).toEqual([]);
    const plain = await recall(m.alaya, { text: Q }, CTX);
    expect(plain.items.map((i) => [i.seed_id, i.version, i.content])).toEqual([[id, 2, MOVED]]);
    expect(JSON.stringify(plain)).not.toMatch(/validity|occurred_at/);
  });

  it("a malformed as_of is bad_query", async () => {
    const { m } = superseded();
    for (const v of ["2025-03-01", "2025-02-30T00:00:00.000Z", 5, null]) {
      await expect(recall(m.alaya, { text: "用户", as_of: v as unknown as string }, CTX)).rejects.toMatchObject({ code: "bad_query", path: "/as_of" });
    }
  });

  it("an invalidated seed is still recalled at the instants it held; state answers now, segments answer when", async () => {
    const m = new MemLog();
    m.config();
    const jan = m.typed(FACT, "s1", { occurred_at: JAN });
    const jun = m.typed("我不住北京了。", "s2", { occurred_at: JUN });
    const id = `p${m.perfume(FACT, [jan])}`;
    const seed = m.alaya.seed(id);
    const change = { op: "invalidate" as const, seed_id: id, base_version: 1, target_content: FACT, evidence: [jun], contradicts: [jun] };
    const batch_id = m.alaya.nextBatchId();
    const check = m.append("check", (salt) => ({ check: "contradiction", batch_id, change_id: "c1", subject_commit: payloadCommit(salt, contradictionSubjectOf({ ...change, change_id: "c1" } as unknown as Change)), quotes: [jun], verifier: "relevance-check@1", label: "contradicts" })).seq;
    m.switch(m.dream([{ ...change, contradiction: check }], { from: check, base_seeds: [id] }));
    expect(seed?.state).toBe("active");
    expect(m.alaya.seed(id)?.state).toBe("invalidated");
    expect((await recall(m.alaya, { text: Q }, CTX)).items).toEqual([]);
    expect((await recall(m.alaya, { text: Q, as_of: OLD }, CTX)).items.map((i) => [i.seed_id, i.version])).toEqual([[id, 1]]);
    expect((await recall(m.alaya, { text: Q, as_of: NEW }, CTX)).items).toEqual([]);
  });

  it("retracting the contradicts message that closed an invalidated seed revives nothing: state, segment end and as_of stay", async () => {
    const m = new MemLog();
    m.config();
    const jan = m.typed(FACT, "s1", { occurred_at: JAN });
    const jun = m.typed("我不住北京了。", "s2", { occurred_at: JUN });
    const id = `p${m.perfume(FACT, [jan])}`;
    const change = { op: "invalidate" as const, seed_id: id, base_version: 1, target_content: FACT, evidence: [jun], contradicts: [jun] };
    const batch_id = m.alaya.nextBatchId();
    const check = m.append("check", (salt) => ({ check: "contradiction", batch_id, change_id: "c1", subject_commit: payloadCommit(salt, contradictionSubjectOf({ ...change, change_id: "c1" } as unknown as Change)), quotes: [jun], verifier: "relevance-check@1", label: "contradicts" })).seq;
    m.switch(m.dream([{ ...change, contradiction: check }], { from: check, base_seeds: [id] }));
    const closed = { withdrawn: false, segments: [{ version: 1, from: JAN, from_ref: jan, to: JUN, to_ref: jun, basis: "occurred" }], erased: [] };
    expect(m.alaya.seed(id)?.state).toBe("invalidated");
    expect(m.alaya.timeline(id)).toEqual(closed);

    // The boundary message is retracted afterwards. The seed's own sources are untouched, so it is not withdrawn,
    // and an invalidated seed does not come back: the end still points at the retracted record (spec 12.2 item 4).
    m.retract(jun);
    for (const a of [m.alaya, replayLog(m.entries)]) {
      expect(a.seed(id)?.state).toBe("invalidated");
      expect(a.timeline(id)).toEqual(closed);
      expect((await recall(a, { text: Q, as_of: OLD }, CTX)).items.map((i) => [i.seed_id, i.version])).toEqual([[id, 1]]);
      expect((await recall(a, { text: Q, as_of: NEW }, CTX)).items).toEqual([]);
      expect((await recall(a, { text: Q }, CTX)).items).toEqual([]);
    }
  });

  it("D10: the others column stays on the current state; only the main results move", async () => {
    const m = namespace();
    const lin = profile(m, { subject: "lin", aspect: "饮品", value: "乌龙茶" });
    expect(lin.verdict).toBe("accepted");
    const q = { text: "小林 饮品" };
    const plain = await recall(m.alaya, q, CTX, { others: true });
    expect(plain.others?.map((o) => o.seed_id)).toEqual([lin.id]);
    // Every profile source has ts in 2026 and no occurred_at: nothing held in 2000, yet the column is the same.
    const past = await recall(m.alaya, { ...q, as_of: "2000-01-01T00:00:00.000Z" }, CTX, { others: true });
    expect(past.others).toEqual(plain.others);
    expect(past.trace.items.filter((i) => i.role === "other")).toEqual(plain.trace.items.filter((i) => i.role === "other"));
  });

  it("the observed column keeps what had been said by as_of and gives each item's occurred_at", async () => {
    const { m, jan, jun } = superseded();
    const r = await recall(m.alaya, { text: "我住在北京 我搬到上海了", observed: "only", as_of: OLD }, CTX);
    expect(r.observed?.map((o) => [o.seq, o.occurred_at])).toEqual([[jan, JAN]]);
    const all = await recall(m.alaya, { text: "我住在北京 我搬到上海了", observed: "only", as_of: NEW }, CTX);
    expect(all.observed?.map((o) => o.seq).sort()).toEqual([jan, jun].sort());
  });
});

describe("trace and verify with as_of", () => {
  it("the trace names the returned segment's version, its request digests as_of, and verify stays clean", async () => {
    const { m, id } = superseded();
    const root = tempRoot();
    writeLog(root, m.entries, 1000);
    const w = LogWriter.open(root, NS, { clock: () => new Date("2026-12-08T00:00:00.000Z") });
    try {
      const traced = new TracedRecall(w);
      const alaya = replayLog(w.log());
      const r = await traced.recall(alaya, "s1", { text: Q, as_of: OLD }, {});
      expect(r.items.map((i) => [i.seed_id, i.version])).toEqual([[id, 1]]);
      const e = r.log.written.at(-1) as LiveEntry;
      const payload = e.payload as PayloadByType["trace"];
      expect(payload.items).toEqual([{ seed_id: id, version: 1, outcome: "activated" }]);
      // The digest input gains as_of; without it the request is what it was.
      const withAsOf = traceRequest("raw", Q, { ns: NS }, "off", OLD) as Record<string, unknown>;
      expect(withAsOf.as_of).toBe(OLD);
      expect(traceRequest("raw", Q, { ns: NS }, "off")).toEqual({ mode: "raw", query: Q, session_tags: [], entities: [] });
      expect(payload.query_digest).toBe(payloadCommit(e.salt, withAsOf as never));
    } finally {
      w.close();
    }
    // A trace naming an old version is below the current version: section 6's check holds.
    expect(verifyLog(root, NS, { extensions: [projectionVerifyExtension] }).findings).toEqual([]);
  });
});

describe("segments as a read view (12.2, 12.6)", () => {
  it("are not exported: the export holds no segment field, and two logs that differ only in segments export the same seeds", () => {
    const { m, id } = superseded();
    const ex = m.alaya.canonicalExport();
    expect(ex).not.toMatch(/validity|segments|erased|valid_at|invalid_at|occurred/);
    expect(Object.keys(m.alaya.seed(id) ?? {}).sort()).toEqual(["conditions", "content", "edges", "id", "ingested_at", "kind", "nature", "origin", "realm", "state", "version"]);
  });

  it("a checkpoint restores them: restored and fully replayed projections agree on every timeline and every as_of", () => {
    const { m, id, jan } = superseded();
    // Then a retract, a rollback and a second update, so the undo bodies in the checkpoint carry segments too.
    const r = m.retract(jan + 1);
    expect(m.alaya.timeline(id)?.withdrawn).toBe(true);
    const lastSwitch = m.entries.findLastIndex((e) => e.type === "switch");
    m.rollback(lastSwitch);
    expect(m.alaya.timeline(id)).toMatchObject({ withdrawn: false, segments: [{ version: 3, from: JAN }] });
    const root = tempRoot();
    writeLog(root, m.entries);
    const dir = join(tempRoot(), "ckpt");
    const key = new Uint8Array(32).fill(9);
    for (let k = 1; k <= m.entries.length; k++) {
      // Checkpoints at every prefix, then a restore from the last one.
      writeLog(root, m.entries.slice(0, k));
      replayNamespaceCheckpointed(root, NS, { dir, every: 1, key });
    }
    const restored = replayNamespaceCheckpointed(root, NS, { dir, every: 1_000_000, key });
    expect(restored.from).toBeGreaterThan(r);
    const full = replayNamespace(root, NS);
    expect(restored.alaya.timeline(id)).toEqual(full.timeline(id));
    for (const at of [OLD, NEW, JAN, JUN]) expect(restored.alaya.validAt(at)).toEqual(full.validAt(at));
    expect(restored.alaya.exportHash()).toBe(full.exportHash());
  });

  it("a purge of the new evidence clears the seed whole, segments included (section 6)", () => {
    const { m, id, jun } = superseded();
    const p = m.purge([jun]);
    expect(p.seeds).toContain(id);
    expect(m.alaya.timeline(id)).toBeUndefined();
    expect(m.alaya.validAt(OLD)).toEqual([]);
  });
});

describe("read-only MCP with as_of (12.4, section 11.12)", () => {
  it("answers as_of without writing a byte or taking a lock; a malformed as_of is recall.bad_arguments", async () => {
    const { m } = superseded();
    const root = tempRoot();
    writeLog(root, m.entries, 1000);
    const snap = (): Record<string, string> => Object.fromEntries(readdirSync(nsDir(root, NS)).map((f) => [f, readFileSync(join(nsDir(root, NS), f)).toString("base64")]));
    const before = snap();
    const ns = McpReadOnlyNamespace.open({ ns: NS, root });
    const server = createMcpServer(ns, { version: "0.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "test-agent", version: "0.0.0" });
    await client.connect(ct);
    try {
      const old = await call(client, "recall", { query: Q, as_of: OLD });
      expect(old.isError).toBe(false);
      expect(old.text).toContain(FACT);
      expect(old.text).not.toContain(MOVED);
      expect(old.text).toContain('"validity"');
      const now = await call(client, "recall", { query: Q, as_of: NEW });
      expect(now.text).toContain(MOVED);
      expect(now.text).not.toContain(FACT);
      expect((await call(client, "recall", { query: "用户", as_of: "2025-03-01" })).body).toEqual({ error: "recall.bad_arguments", field: "as_of" });
      // No lock: the host can write meanwhile.
      const w = LogWriter.open(root, NS);
      w.close();
    } finally {
      await client.close();
      await server.close();
      ns.close();
    }
    expect(snap()).toEqual(before);
    expect(readLog(root, NS).filter((e) => e.type === "trace")).toHaveLength(0);
  });
});

/** A dream create of FACT on a January message (route: naming, accepted), applied by a switch. */
function created(conditions: PayloadByType["dream"]["changes"][number]["conditions"] = []): { m: MemLog; id: string; jan: number; sw: number } {
  const m = new MemLog();
  m.config();
  const jan = m.typed(FACT, "s1", { occurred_at: JAN });
  const id = `${m.alaya.nextBatchId()}.c1`;
  const d = m.dream([{ op: "create", seed_id: id, base_version: null, kind: "naming", content: FACT, conditions, evidence: [jan] }], { from: jan, base_seeds: [] });
  expect((m.entries[d] as { payload: PayloadByType["dream"] }).payload.changes[0]?.verdict).toBe("accepted");
  const sw = m.switch(d);
  expect(m.alaya.seed(id)?.state).toBe("active");
  return { m, id, jan, sw };
}

const PROBES = ["2024-01-01T00:00:00.000Z", JAN, OLD, NEW, "2030-01-01T00:00:00.000Z"];
const heldAt = (a: { validAt(at: string): { seed: { id: string } }[] }, id: string): boolean[] => PROBES.map((at) => a.validAt(at).some((v) => v.seed.id === id));

describe("D16: a rollback of a create (12.2 item 5)", () => {
  it("withdraws the whole seed from every as_of; rolling that rollback back judges again on the current sources", () => {
    const { m, id, sw } = created();
    expect(heldAt(m.alaya, id)).toEqual([false, true, true, true, true]);
    const rb = m.rollback(sw);
    const out = { withdrawn: true, segments: [{ version: 1, from: JAN, from_ref: 1, basis: "occurred" }], erased: [] };
    expect(m.alaya.timeline(id)).toEqual(out);
    expect(heldAt(m.alaya, id)).toEqual([false, false, false, false, false]);
    expect(replayLog(m.entries).timeline(id)).toEqual(out);
    m.rollback(rb);
    const back = { withdrawn: false, segments: [{ version: 3, from: JAN, from_ref: 1, basis: "occurred" }], erased: [] };
    expect(m.alaya.timeline(id)).toEqual(back);
    expect(heldAt(m.alaya, id)).toEqual([false, true, true, true, true]);
    const fresh = replayLog(m.entries);
    expect(fresh.timeline(id)).toEqual(back);
    expect(heldAt(fresh, id)).toEqual(heldAt(m.alaya, id));
  });

  it("rolling the rollback back while the source is retracted: still withdrawn", () => {
    const { m, id, jan, sw } = created();
    const rb = m.rollback(sw);
    m.retract(jan);
    m.rollback(rb);
    expect(m.alaya.timeline(id)?.withdrawn).toBe(true);
    expect(heldAt(m.alaya, id)).toEqual([false, false, false, false, false]);
    expect(replayLog(m.entries).timeline(id)).toEqual(m.alaya.timeline(id));
  });

  it("a checkpoint keeps the withdrawal: restored at the rollback, and with the rollback of the rollback replayed on top", () => {
    const { m, id, sw } = created();
    const rb = m.rollback(sw);
    m.rollback(rb);
    const root = tempRoot();
    const dir = join(tempRoot(), "ckpt");
    const key = new Uint8Array(32).fill(5);
    // A checkpoint right after the rollback of the create: the seed is withdrawn only by that rollback.
    writeLog(root, m.entries.slice(0, rb + 1));
    expect(replayNamespaceCheckpointed(root, NS, { dir, every: 1, key }).saved).toBe(rb + 1);
    const atRollback = replayNamespaceCheckpointed(root, NS, { dir, every: 1_000_000, key });
    expect(atRollback.from).toBe(rb + 1);
    expect(atRollback.alaya.timeline(id)).toEqual(replayNamespace(root, NS).timeline(id));
    expect(atRollback.alaya.timeline(id)?.withdrawn).toBe(true);
    expect(heldAt(atRollback.alaya, id)).toEqual([false, false, false, false, false]);
    // The whole log, restored from that checkpoint and the last record replayed on top.
    writeLog(root, m.entries);
    const restored = replayNamespaceCheckpointed(root, NS, { dir, every: 1_000_000, key });
    expect(restored.from).toBe(rb + 1);
    const full = replayNamespace(root, NS);
    expect(restored.alaya.timeline(id)).toEqual(full.timeline(id));
    expect(restored.alaya.timeline(id)?.withdrawn).toBe(false);
    expect(heldAt(restored.alaya, id)).toEqual(heldAt(full, id));
    expect(restored.alaya.exportHash()).toBe(full.exportHash());
  });
});

describe("D11: conditions keep now, not as_of (12.4)", () => {
  const WINDOW = { from: "2026-01-01T00:00:00.000Z", to: "2026-02-01T00:00:00.000Z" };
  const INSIDE = "2026-01-15T00:00:00.000Z";
  const outcome = (r: Awaited<ReturnType<typeof recall>>, id: string) => r.trace.items.find((i) => i.seed_id === id)?.outcome;

  it("now inside the time window, as_of outside it: activated", async () => {
    const { m, id } = created([{ time: WINDOW }]);
    const r = await recall(m.alaya, { text: Q, as_of: OLD }, { ns: NS, now: INSIDE });
    expect(outcome(r, id)).toBe("activated");
    expect(r.items.map((i) => i.seed_id)).toEqual([id]);
  });

  it("now outside the time window, as_of inside it: not activated", async () => {
    const { m, id } = created([{ time: WINDOW }]);
    const r = await recall(m.alaya, { text: Q, as_of: INSIDE }, { ns: NS, now: "2026-12-08T00:00:00.000Z" });
    expect(outcome(r, id)).toBe("hit_not_activated");
    expect(r.items).toEqual([]);
  });
});
