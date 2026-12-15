// Writer behaviour: layout, lock, torn tails, segment rollover, ts, typed APIs and
// the refusals that keep the log valid.
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { payloadCommit } from "../src/jcs.js";
import { breakLock, citeEntries, LogError, LogWriter, parseCitation, readLog, resolveCitation, verifyLog } from "../src/log/index.js";
import type { DreamChange, DreamPayload, ObservationPayload } from "../src/log/index.js";
import { seededSalt, prng, steppingClock, tempRoot } from "./fixtures/log/helpers.js";

const obs = (content: string, extra: Partial<ObservationPayload> = {}): ObservationPayload => ({
  channel: "user",
  input_mode: "typed",
  session: "s1",
  message_id: `m${content.length}`,
  content,
  ...extra,
});

const code = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (e instanceof LogError) return e.code;
    throw e;
  }
  return "no error";
};

describe("LogWriter", () => {
  it("lays out <ns>/000001.jsonl with seq from 0, prev links and a LOCK while open", () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo");
    expect(existsSync(join(root, "demo", "LOCK"))).toBe(true);
    const a = w.appendConfig({ verifiers: [], detectors: [], importance_threshold: 500 });
    const b = w.appendObservation(obs("我喜欢喝绿茶。"));
    expect([a.seq, b.seq]).toEqual([0, 1]);
    expect(a.header.prev).toBeNull();
    expect(b.header.prev).toBe(a.header.hash);
    expect(b.header.payload_commit).toBe(payloadCommit(b.salt, b.payload as never));
    expect(b.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(b.salt).not.toBe(a.salt);
    w.close();
    expect(readdirSync(join(root, "demo")).sort()).toEqual(["000001.jsonl"]);
    const text = readFileSync(join(root, "demo", "000001.jsonl"), "utf8");
    expect(text.endsWith("\n")).toBe(true);
    expect(text.split("\n")).toHaveLength(3);
  });

  it("refuses a second concurrent writer, and allows one after close", () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo");
    expect(code(() => LogWriter.open(root, "demo"))).toBe("lock.held");
    expect(code(() => LogWriter.open(root, "demo"))).toBe("lock.held");
    w.appendObservation(obs("still the only writer"));
    w.close();
    const w2 = LogWriter.open(root, "demo");
    expect(w2.nextSeq).toBe(1);
    w2.close();
  });

  it("never takes over a stale lock by itself; the host breaks it explicitly", () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo");
    // Simulate a crashed writer: the lock stays behind.
    expect(code(() => LogWriter.open(root, "demo"))).toBe("lock.held");
    const info = breakLock(root, "demo");
    expect(info?.pid).toBe(process.pid);
    // The old writer lost its lock and can no longer append.
    expect(code(() => w.appendObservation(obs("late write")))).toBe("lock.not_held");
    const w2 = LogWriter.open(root, "demo");
    w2.close();
  });

  it("rejects namespaces that are not lowercase slugs", () => {
    const root = tempRoot();
    for (const ns of ["../x", "Demo", "", "a/b", "-x"]) expect(code(() => LogWriter.open(root, ns))).toBe("ns.invalid");
  });

  it("splits segments, keeps seq and the chain continuous across them, and lines are what citations use", () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo", { maxLinesPerSegment: 2 });
    const es = ["一", "二", "三", "四", "五"].map((c, i) => w.appendObservation(obs(`第${c}条消息内容`, { message_id: `m${i}` })));
    w.close();
    expect(es.map((e) => `${e.segment}#${e.line}`)).toEqual(["000001.jsonl#1", "000001.jsonl#2", "000002.jsonl#1", "000002.jsonl#2", "000003.jsonl#1"]);
    const read = readLog(root, "demo");
    expect(read[2]?.header.prev).toBe(read[1]?.header.hash);
    expect(verifyLog(root, "demo").ok).toBe(true);
    const c = citeEntries("demo", read.slice(2, 4));
    expect(c).toMatch(/^demo:000002\.jsonl#L1-L2@[0-9a-f]{8}$/);
    expect(resolveCitation(root, c).result).toBe("ok");
    expect(() => citeEntries("demo", read.slice(1, 3))).toThrow(RangeError);
  });

  it("keeps ts non-decreasing when the wall clock goes back, in fixed-width millisecond UTC", () => {
    const root = tempRoot();
    const times = ["2026-11-20T08:00:05.123Z", "2026-11-20T07:59:00.000Z", "2026-11-20T08:00:06.000Z"];
    const w = LogWriter.open(root, "demo", { clock: () => new Date(times.shift() as string) });
    const ts = [1, 2, 3].map((i) => w.appendObservation(obs(`message ${i}`, { message_id: `m${i}` })).header.ts);
    w.close();
    expect(ts).toEqual(["2026-11-20T08:00:05.123Z", "2026-11-20T08:00:05.123Z", "2026-11-20T08:00:06.000Z"]);
  });

  it("truncates a torn last line on open; lock-free readers ignore it meanwhile", () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo");
    w.appendObservation(obs("committed"));
    w.close();
    const seg = join(root, "demo", "000001.jsonl");
    appendFileSync(seg, '{"header":{"schema_version":1,"seq":1');
    expect(readLog(root, "demo")).toHaveLength(1);
    // An append in progress is not an error for verify either, only a notice.
    expect(verifyLog(root, "demo")).toMatchObject({ ok: true, findings: [], notices: [{ status: "uncommitted_tail", segment: "000001.jsonl", line: 2 }] });
    const w2 = LogWriter.open(root, "demo");
    expect(w2.appendObservation(obs("next")).seq).toBe(1);
    w2.close();
    expect(verifyLog(root, "demo").ok).toBe(true);
  });

  it("removes a segment that held only a torn line", () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo", { maxLinesPerSegment: 1 });
    w.appendObservation(obs("one"));
    w.close();
    writeFileSync(join(root, "demo", "000002.jsonl"), '{"header":');
    const w2 = LogWriter.open(root, "demo", { maxLinesPerSegment: 1 });
    expect(readdirSync(join(root, "demo")).filter((f) => f.endsWith(".jsonl"))).toEqual(["000001.jsonl"]);
    expect(w2.appendObservation(obs("two")).segment).toBe("000002.jsonl");
    w2.close();
  });

  it("an empty last segment (crash between creating it and appending) is a notice, and the next append fills it", () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo", { maxLinesPerSegment: 1 });
    w.appendObservation(obs("one"));
    w.close();
    writeFileSync(join(root, "demo", "000002.jsonl"), "");
    expect(readLog(root, "demo")).toHaveLength(1);
    expect(verifyLog(root, "demo")).toMatchObject({ ok: true, findings: [], notices: [{ status: "empty_last_segment", segment: "000002.jsonl", line: 1 }] });
    const w2 = LogWriter.open(root, "demo", { maxLinesPerSegment: 1 });
    expect(w2.appendObservation(obs("two"))).toMatchObject({ segment: "000002.jsonl", line: 1 });
    w2.close();
    expect(verifyLog(root, "demo")).toMatchObject({ ok: true, notices: [] });
  });

  it("an empty or LF-less segment that is not the last one is still an error", () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo", { maxLinesPerSegment: 1 });
    w.appendObservation(obs("one"));
    w.close();
    writeFileSync(join(root, "demo", "000002.jsonl"), "");
    writeFileSync(join(root, "demo", "000003.jsonl"), "");
    expect(verifyLog(root, "demo").findings).toMatchObject([{ result: "chain_broken", segment: "000002.jsonl", line: 1 }]);
    const seg1 = join(root, "demo", "000001.jsonl");
    writeFileSync(seg1, readFileSync(seg1, "utf8").slice(0, -1));
    expect(verifyLog(root, "demo").findings.map((f) => [f.result, f.segment])).toContainEqual(["malformed_line", "000001.jsonl"]);
  });

  it("refuses to open a log whose chain is broken", () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo");
    w.appendObservation(obs("first message"));
    w.appendObservation(obs("second message"));
    w.close();
    const seg = join(root, "demo", "000001.jsonl");
    writeFileSync(seg, readFileSync(seg, "utf8").replace("first message", "first massage"));
    expect(code(() => LogWriter.open(root, "demo"))).toBe("log.corrupt");
    expect(code(() => readLog(root, "demo"))).toBe("log.corrupt");
    // A failed open leaves no lock behind.
    expect(existsSync(join(root, "demo", "LOCK"))).toBe(false);
  });

  it("validates every record against the schema before writing", () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo");
    const bad: [string, () => unknown][] = [
      ["user observation without message_id", () => w.appendObservation({ channel: "user", session: "s1", content: "hi" })],
      ["fractional importance", () => w.appendPerfume({ input: { content: "x", cites: [0], suggested_kind: "naming" }, activity: { kind: "turn", session: "s1", ceiling: "model" }, computed: { importance: 0.5, importance_fn: "f@1" } })],
      ["derived field smuggled into perfume input", () => w.appendPerfume({ input: { content: "x", cites: [0], suggested_kind: "naming", trust: "user" } as never, activity: { kind: "turn", session: "s1", ceiling: "model" }, computed: { importance: 500, importance_fn: "f@1" } })],
      ["unknown field", () => w.appendConfig({ verifiers: [], detectors: [], importance_threshold: 1, extra: 1 } as never)],
      ["undefined value", () => w.appendObservation({ channel: "web", session: "s1", content: "x", source: undefined } as never)],
      ["lone surrogate", () => w.appendObservation({ channel: "web", session: "s1", content: "\uD800" })],
      ["integer beyond 2^53-1", () => w.appendSwitch({ op: "switch", target: 2 ** 53, applied: [], voided: [] })],
    ];
    for (const [name, f] of bad) expect(`${name}: ${code(f)}`).toBe(`${name}: record.invalid`);
    expect(w.nextSeq).toBe(0);
    w.close();
  });

  it("refuses purge records outside purge(), retracts of anything but an earlier observation or perfume, and non-sequential dream ids", () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo");
    w.appendConfig({ verifiers: [], detectors: [], importance_threshold: 500 });
    w.appendObservation(obs("我喜欢喝绿茶。"));
    expect(code(() => w.appendRetract({ target: 0, reason: "incorrect", requested_by: "user" }))).toBe("retract.target");
    expect(code(() => w.appendRetract({ target: 5, reason: "incorrect", requested_by: "user" }))).toBe("retract.target");
    expect(w.appendRetract({ target: 1, reason: "incorrect", requested_by: "user" }).seq).toBe(2);
    const dream = (batch_id: string, ids: string[]): DreamPayload => ({
      batch_id,
      base_switch: null,
      range: { from_seq: 0, to_seq: 2 },
      model: "fake-model@1",
      ceiling: "model",
      changes: ids.map((id) => ({ change_id: id, op: "create", seed_id: `${batch_id}.${id}`, base_version: null, kind: "naming", content: "x", conditions: [], evidence: [1], verdict: "accepted" })),
    });
    expect(w.nextBatchId()).toBe("b1");
    expect(code(() => w.appendDream(dream("b7", ["c1"])))).toBe("batch.ids");
    expect(code(() => w.appendDream(dream("b1", ["c2"])))).toBe("batch.ids");
    w.appendDream(dream("b1", ["c1", "c2"]));
    expect(w.nextBatchId()).toBe("b2");
    expect(code(() => w.appendDream(dream("b1", ["c1"])))).toBe("batch.ids");
    // Bad ids are written only as a whole-batch rejection (spec section 5).
    const rejected = dream("model-chosen", ["x", "x"]);
    rejected.changes = rejected.changes.map((c) => ({ ...c, verdict: "rejected" as const, rule: "batch.ids" }));
    expect(w.appendDream(rejected).seq).toBe(4);
    expect(w.nextBatchId()).toBe("b3");
    const half = dream("b1", ["c1", "c2"]);
    half.changes = [{ ...(half.changes[0] as DreamChange), verdict: "rejected", rule: "batch.ids" }, half.changes[1] as DreamChange];
    expect(code(() => w.appendDream(half))).toBe("batch.ids");
    // An empty batch has no change to mark rejected: it is written only with the host-assigned id.
    expect(code(() => w.appendDream(dream("model-chosen", [])))).toBe("batch.ids");
    expect(code(() => w.appendDream(dream("b2", [])))).toBe("batch.ids");
    expect(w.appendDream(dream("b3", [])).seq).toBe(5);
    expect(w.nextBatchId()).toBe("b4");
    w.close();
    expect(verifyLog(root, "demo").ok).toBe(true);
  });

  it("computes trace query_digest with the trace record's own salt", () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo", { salt: seededSalt(prng(7)) });
    const request = { mode: "raw", query: "我平时喝什么茶？", session_tags: ["chat"], entities: [] };
    const t = w.appendTrace({ op: "recall", session: "s2", mode: "raw", items: [{ seed_id: "p2", version: 1, outcome: "activated" }] }, request);
    w.close();
    expect(t.type === "trace" && t.payload.query_digest).toBe(payloadCommit(t.salt, request));
  });

  it("rejects malformed citations and resolves missing ones to not_found", () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo", { clock: steppingClock() });
    const e = w.appendObservation(obs("我喜欢喝绿茶。"));
    w.close();
    const good = citeEntries("demo", [e]);
    expect(parseCitation(good)).toMatchObject({ ns: "demo", segment: "000001.jsonl", start: 1, end: 1 });
    for (const bad of ["demo:000001.jsonl#L01-L1@00000000", "demo:000001.jsonl#L2-L1@00000000", "Demo:000001.jsonl#L1-L1@00000000", "demo:../x.jsonl#L1-L1@00000000", "demo:000001.jsonl#L1-L1@0000000G"]) {
      expect(resolveCitation(root, bad).result).toBe("bad_citation");
    }
    expect(resolveCitation(root, good.replace("demo:", "other:")).result).toBe("not_found");
    expect(resolveCitation(root, good.replace("000001", "000002")).result).toBe("not_found");
    expect(resolveCitation(root, good.replace("#L1-L1", "#L1-L2")).result).toBe("not_found");
    expect(resolveCitation(root, "demo:000001.jsonl#L1-L9999999999999999@00000000").result).toBe("not_found");
    expect(resolveCitation(root, "demo:000001.jsonl#L1-L99999999999999999@00000000").result).toBe("bad_citation");
    expect(resolveCitation(root, good.slice(0, -1) + (good.endsWith("0") ? "1" : "0")).result).toBe("mismatch");
  });
});
