// Purge: payload and salt go, headers and the chain stay; continuation records;
// crash recovery; and the verify results that guard tombstones and chains.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { lineObject } from "../src/log/line.js";
import { LogError, LogWriter, readLog, resolveCitation, citeEntries, verifyLog } from "../src/log/index.js";
import type { LiveEntry, LogEntry, ObservationPayload } from "../src/log/index.js";
import { forgeAppend, replaceLine, tempRoot } from "./fixtures/log/helpers.js";

const SECRET = "我的电话号码是五五五一二三四";

const obs = (content: string, i: number): ObservationPayload => ({ channel: "user", input_mode: "typed", session: "s1", message_id: `m${i}`, content });

const code = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (e instanceof LogError) return e.code;
    throw e;
  }
  return "no error";
};

function segmentText(root: string): string {
  return readLog(root, "demo")
    .map((e) => e.segment)
    .filter((s, i, a) => a.indexOf(s) === i)
    .map((s) => readFileSync(join(root, "demo", s), "utf8"))
    .join("");
}

/** config, n observations (seq 1..n), one perfume citing seq 1. */
function seed(root: string, n: number, opts: { maxLinesPerSegment?: number } = {}): LogWriter {
  const w = LogWriter.open(root, "demo", opts);
  w.appendConfig({ verifiers: [], detectors: [], importance_threshold: 500 });
  // One batch (one fsync per segment): building large logs one fsync per record
  // takes seconds on Windows runners (about 6 ms per fsync on windows-latest).
  w.appendObservations(Array.from({ length: n }, (_, k) => obs(k === 0 ? SECRET : `普通消息第${k + 1}条。`, k + 1)));
  w.appendPerfume({
    input: { content: SECRET, cites: [1], suggested_kind: "naming" },
    activity: { kind: "turn", session: "s1", sources: [1], recalled: [], ceiling: "user" },
    computed: { importance: 700, importance_fn: "fixed@1" },
  });
  return w;
}

describe("purge", () => {
  it("removes payload and salt, keeps every header, and the log still verifies", () => {
    const root = tempRoot();
    const w = seed(root, 3);
    const before = readLog(root, "demo");
    const cite = citeEntries("demo", before.slice(1, 2));
    const [part] = w.purge({ targets: [1], cascade: [4], reason: "user_request", requested_by: "user" });
    w.close();
    expect(part?.payload).toEqual({ purge_id: "pg1", part: 0, parts: 1, targets: [1], cascade: [4], reason: "user_request", requested_by: "user" });
    const after = readLog(root, "demo");
    expect(after.map((e) => e.header)).toEqual([...before.map((e) => e.header), part?.header]);
    expect(after.filter((e) => e.kind === "tombstone").map((e) => [e.seq, (e as { purgedBy: number }).purgedBy])).toEqual([
      [1, 5],
      [4, 5],
    ]);
    expect(lineObject(after[1] as LogEntry)).toEqual({ header: before[1]?.header, purged: { by: 5 } });
    expect(segmentText(root)).not.toContain(SECRET);
    expect(segmentText(root)).not.toContain((before[1] as LiveEntry).salt);
    expect(verifyLog(root, "demo")).toMatchObject({ ok: true, findings: [] });
    expect(resolveCitation(root, cite)).toMatchObject({ result: "purged", purged_lines: [2] });
  });

  it("splits a cascade over 256 entries into continuation records; each tombstone names the part that lists it", () => {
    const root = tempRoot();
    const w = seed(root, 600, { maxLinesPerSegment: 100 });
    const cascade = Array.from({ length: 599 }, (_, i) => i + 2);
    const parts = w.purge({ targets: [1], cascade, reason: "legal", requested_by: "host" });
    w.close();
    expect(parts.map((p) => p.type === "purge" && [p.payload.part, p.payload.cascade.length])).toEqual([
      [0, 256],
      [1, 256],
      [2, 87],
    ]);
    expect(parts.map((p) => p.seq)).toEqual([602, 603, 604]);
    const log = readLog(root, "demo");
    const by = (s: number) => (log[s] as { purgedBy: number }).purgedBy;
    expect([by(1), by(2), by(257), by(258), by(513), by(514), by(600)]).toEqual([602, 602, 602, 603, 603, 604, 604]);
    expect(log[601]?.kind).toBe("live");
    expect(verifyLog(root, "demo").ok).toBe(true);
  });

  it("refuses targets and cascades the spec forbids", () => {
    const root = tempRoot();
    const w = seed(root, 3);
    w.appendRetract({ target: 2, reason: "incorrect", requested_by: "user" }); // seq 5
    const req = (targets: number[], cascade: number[] = []) => ({ targets, cascade, reason: "user_request" as const, requested_by: "user" as const });
    expect(code(() => w.purge(req([])))).toBe("purge.target");
    expect(code(() => w.purge(req([0])))).toBe("purge.target"); // config
    expect(code(() => w.purge(req([5])))).toBe("purge.target"); // retract
    expect(code(() => w.purge(req([99])))).toBe("purge.target");
    expect(code(() => w.purge(req([1, 1])))).toBe("purge.target");
    expect(code(() => w.purge(req([1], [3, 2])))).toBe("purge.cascade");
    expect(code(() => w.purge(req([1], [1])))).toBe("purge.cascade");
    expect(code(() => w.purge(req([1], [5])))).toBe("purge.cascade");
    w.purge(req([1]));
    expect(code(() => w.purge(req([1])))).toBe("purge.target"); // already purged
    expect(code(() => w.purge(req([6])))).toBe("purge.target"); // a purge record
    expect(w.nextPurgeId()).toBe("pg2");
    w.close();
    expect(verifyLog(root, "demo").ok).toBe(true);
  });

  it("crash after the chain but before tombstones: the next writer completes them on open", () => {
    const root = tempRoot();
    const w = seed(root, 3);
    const seg = join(root, "demo", "000001.jsonl");
    const live = readFileSync(seg, "utf8");
    w.purge({ targets: [1], cascade: [4], reason: "user_request", requested_by: "user" });
    w.close();
    // Undo the tombstones but keep the purge record: the state a crash between steps 1 and 2 leaves.
    const purgeLine = readFileSync(seg, "utf8").split("\n")[5];
    writeFileSync(seg, `${live}${purgeLine}\n`);
    expect(verifyLog(root, "demo").findings.map((f) => [f.result, f.line])).toEqual([
      ["incomplete_purge", 2],
      ["incomplete_purge", 5],
    ]);
    const w2 = LogWriter.open(root, "demo");
    expect(w2.pendingPurge).toBeNull();
    w2.close();
    expect(verifyLog(root, "demo").ok).toBe(true);
    expect(segmentText(root)).not.toContain(SECRET);
  });

  it("crash inside a chain: writes are blocked until the host completes it with the recomputed cascade", () => {
    const root = tempRoot();
    const w = seed(root, 300);
    const seg = join(root, "demo", "000001.jsonl");
    const live = readFileSync(seg, "utf8");
    const cascade = Array.from({ length: 300 }, (_, i) => i + 2);
    w.purge({ targets: [1], cascade, reason: "user_request", requested_by: "user" });
    w.close();
    const lines = readFileSync(seg, "utf8").split("\n");
    writeFileSync(seg, `${live}${lines[302]}\n`); // only part 0 survived the crash
    expect(verifyLog(root, "demo").findings.filter((f) => f.line === 303)).toMatchObject([{ result: "incomplete_purge", detail: expect.stringContaining("1 of 2 parts") }]);

    const w2 = LogWriter.open(root, "demo");
    expect(w2.pendingPurge).toMatchObject({ purgeId: "pg1", headSeq: 302, parts: 2, targets: [1] });
    expect(code(() => w2.appendObservation(obs("blocked", 999)))).toBe("purge.pending");
    expect(code(() => w2.purge({ targets: [2], cascade: [], reason: "user_request", requested_by: "user" }))).toBe("purge.pending");
    // A recomputed cascade that disagrees with what part 0 already lists is refused.
    expect(code(() => w2.completePurge(cascade.slice(1)))).toBe("purge.unrecoverable");
    // Same parts so far, but naming a record that does not exist.
    expect(code(() => w2.completePurge([...cascade, 999]))).toBe("purge.cascade");
    expect(w2.pendingPurge).not.toBeNull();
    const chain = w2.completePurge(cascade);
    expect(chain.map((p) => p.type === "purge" && p.payload.part)).toEqual([0, 1]);
    expect(w2.pendingPurge).toBeNull();
    w2.appendObservation(obs("unblocked", 1000));
    w2.close();
    expect(verifyLog(root, "demo").ok).toBe(true);
    expect(segmentText(root)).not.toContain(SECRET);
  });

  it("a cut chain followed by other records cannot be completed contiguously: the writer will not open", () => {
    const root = tempRoot();
    const w = seed(root, 2);
    w.close();
    forgeAppend(root, "demo", "purge", { purge_id: "pg1", part: 0, parts: 2, targets: [1], cascade: [], reason: "user_request", requested_by: "user" });
    forgeAppend(root, "demo", "observation", obs("written after the crash", 9));
    expect(code(() => LogWriter.open(root, "demo"))).toBe("purge.unrecoverable");
  });

  it("a cut chain whose named records already have tombstones is unrecoverable (spec section 6, step 3)", () => {
    const root = tempRoot();
    const w = seed(root, 300);
    const seg = join(root, "demo", "000001.jsonl");
    w.purge({ targets: [1], cascade: Array.from({ length: 300 }, (_, i) => i + 2), reason: "user_request", requested_by: "user" });
    w.close();
    // Drop part 1 but keep the tombstones: tombstones were written before the chain was complete.
    const lines = readFileSync(seg, "utf8").split("\n");
    writeFileSync(seg, `${lines.slice(0, 303).join("\n")}\n`);
    expect(code(() => LogWriter.open(root, "demo"))).toBe("purge.unrecoverable");
    expect(readLog(root, "demo")).toHaveLength(303); // still readable
  });

  it("recovery looks at the last chain before writing tombstones of earlier chains", () => {
    const root = tempRoot();
    const w = seed(root, 300);
    const seg = join(root, "demo", "000001.jsonl");
    const live = readFileSync(seg, "utf8");
    w.purge({ targets: [1], cascade: [], reason: "user_request", requested_by: "user" }); // pg1 at seq 302
    const pg1 = readFileSync(seg, "utf8").split("\n")[302];
    w.purge({ targets: [2], cascade: Array.from({ length: 299 }, (_, i) => i + 3), reason: "user_request", requested_by: "user" }); // pg2 at 303, 304
    w.close();
    const pg2head = readFileSync(seg, "utf8").split("\n")[303];
    // Crash state: pg1 complete without its tombstone, pg2 cut after part 0.
    writeFileSync(seg, `${live}${pg1}\n${pg2head}\n`);
    const w2 = LogWriter.open(root, "demo");
    expect(w2.pendingPurge).toMatchObject({ stage: "parts", purgeId: "pg2" });
    expect(readLog(root, "demo")[1]?.kind).toBe("live"); // pg1's tombstone waits until step 3 is done
    w2.completePurge(Array.from({ length: 299 }, (_, i) => i + 3));
    w2.close();
    expect(verifyLog(root, "demo").ok).toBe(true);
    expect(readLog(root, "demo").filter((e) => e.kind === "tombstone")).toHaveLength(301); // seq 1 (pg1), 2 and 3..301 (pg2)
  });
});

describe("verify: tombstones and purge chains", () => {
  it("reports a tombstone that no later purge names as unauthorized_tombstone at its line", () => {
    const root = tempRoot();
    const w = seed(root, 3);
    w.purge({ targets: [2], cascade: [], reason: "user_request", requested_by: "user" }); // seq 5, names only 2
    w.close();
    const log = readLog(root, "demo");
    replaceLine(root, "demo", "000001.jsonl", 2, { header: log[1]?.header as never, purged: { by: 5 } });
    expect(verifyLog(root, "demo").findings).toMatchObject([{ result: "unauthorized_tombstone", segment: "000001.jsonl", line: 2, seq: 1 }]);
    replaceLine(root, "demo", "000001.jsonl", 2, { header: log[1]?.header as never, purged: { by: 0 } });
    expect(verifyLog(root, "demo").findings).toMatchObject([{ result: "unauthorized_tombstone", line: 2 }]);
  });

  it("reports missing and extra purge parts and a reused purge_id as incomplete_purge", () => {
    const root = tempRoot();
    const w = seed(root, 2);
    w.close();
    forgeAppend(root, "demo", "purge", { purge_id: "pg9", part: 1, cascade: [] }); // continuation without part 0
    expect(verifyLog(root, "demo").findings).toMatchObject([{ result: "incomplete_purge", line: 5, detail: expect.stringContaining("out of place") }]);

    const root2 = tempRoot();
    const w2 = seed(root2, 2);
    w2.purge({ targets: [1], cascade: [], reason: "user_request", requested_by: "user" });
    w2.purge({ targets: [2], cascade: [], reason: "user_request", requested_by: "user" });
    w2.close();
    const log = readLog(root2, "demo");
    expect(log.map((e) => e.type === "purge" && e.kind === "live" && e.payload.purge_id)).toContain("pg2");
    forgeAppend(root2, "demo", "purge", { purge_id: "pg1", part: 0, parts: 1, targets: [3], cascade: [], reason: "user_request", requested_by: "user" });
    const f = verifyLog(root2, "demo").findings;
    expect(f.map((x) => x.result)).toEqual(["incomplete_purge", "incomplete_purge"]);
    expect(f.map((x) => x.detail).join(" ")).toContain("used by an earlier chain");
  });

  it("reports retracts of anything but an earlier observation or perfume, and dream ids that are not b<n> / c1..", () => {
    const root = tempRoot();
    const w = seed(root, 1);
    w.close();
    forgeAppend(root, "demo", "retract", { target: 0, reason: "policy", requested_by: "host" }); // a config
    const dream = (batch_id: string) => ({
      batch_id,
      base_switch: null,
      range: { from_seq: 0, to_seq: 1 },
      model: "fake-model@1",
      ceiling: "model" as const,
      changes: [{ change_id: "c1", op: "invalidate" as const, seed_id: "p2", base_version: 1, target_content: "x", evidence: [1], verdict: "accepted" as const }],
    });
    forgeAppend(root, "demo", "dream", dream("b1"));
    forgeAppend(root, "demo", "dream", dream("b1"));
    forgeAppend(root, "demo", "dream", dream("model-chosen-id"));
    // A batch with bad ids that the writer rejected as a whole is not an error.
    const rejected = dream("model-chosen-id");
    forgeAppend(root, "demo", "dream", { ...rejected, changes: rejected.changes.map((c) => ({ ...c, verdict: "rejected" as const, rule: "batch.ids" })) });
    // A retract of itself or of a later record.
    forgeAppend(root, "demo", "retract", { target: 9, reason: "policy", requested_by: "host" });
    expect(verifyLog(root, "demo").findings.map((x) => [x.result, x.line])).toEqual([
      ["bad_retract_target", 4],
      ["duplicate_batch", 6],
      ["duplicate_batch", 7],
      ["bad_retract_target", 9],
    ]);
  });

  it("reports an empty dream batch whose id is not the host-assigned one", () => {
    const root = tempRoot();
    const w = seed(root, 1);
    w.close();
    const empty = (batch_id: string) => ({ batch_id, base_switch: null, range: { from_seq: 0, to_seq: 1 }, model: "fake-model@1", ceiling: "model" as const, changes: [] });
    forgeAppend(root, "demo", "dream", empty("model-chosen-id"));
    forgeAppend(root, "demo", "dream", empty("b2"));
    forgeAppend(root, "demo", "dream", empty("b2"));
    expect(verifyLog(root, "demo").findings.map((x) => [x.result, x.line])).toEqual([
      ["duplicate_batch", 4],
      ["duplicate_batch", 6],
    ]);
  });

  it("runs projection extensions and merges their findings by location", () => {
    const root = tempRoot();
    const w = seed(root, 1);
    w.close();
    const report = verifyLog(root, "demo", {
      extensions: [{ name: "fake", run: (entries) => [{ result: "verdict_mismatch", segment: "000001.jsonl", line: 1, detail: `${entries.length} entries seen` }] }],
    });
    expect(report.findings).toEqual([{ result: "verdict_mismatch", segment: "000001.jsonl", line: 1, detail: "3 entries seen" }]);
  });
});
