// Measurable I/O bounds of the writer (counted through node:fs), so a change
// that makes appends or purges do per-record work again fails here rather than
// as a timeout on a slow runner. On windows-latest one fsync costs about 6 ms.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LogError, LogWriter, readLog, verifyLog } from "../src/log/index.js";
import type { ObservationPayload } from "../src/log/index.js";
import { tempRoot } from "./fixtures/log/helpers.js";

const io = vi.hoisted(() => ({
  fsync: 0,
  rename: 0,
  /** paths opened for writing */
  opened: [] as string[],
  /** fd -> path of segment files currently open */
  open: new Map<number, string>(),
  /** inject: fail the n-th write (1-based) with this code */
  failWrite: null as { n: number; code: string } | null,
  writes: 0,
}));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    fsyncSync: (fd: number) => {
      io.fsync++;
      return fs.fsyncSync(fd);
    },
    renameSync: (from: string, to: string) => {
      io.rename++;
      return fs.renameSync(from, to);
    },
    openSync: (path: string, flags: string | number, mode?: number) => {
      const fd = fs.openSync(path, flags, mode);
      if (flags !== "r" && flags !== undefined) io.opened.push(String(path));
      if (/[0-9]{6}\.jsonl$/.test(String(path))) io.open.set(fd, String(path));
      return fd;
    },
    closeSync: (fd: number) => {
      io.open.delete(fd);
      return fs.closeSync(fd);
    },
    writeSync: (fd: number, ...rest: unknown[]) => {
      io.writes++;
      if (io.failWrite && io.writes === io.failWrite.n) throw Object.assign(new Error(`${io.failWrite.code}: injected`), { code: io.failWrite.code });
      return (fs.writeSync as (...a: unknown[]) => number)(fd, ...rest);
    },
  };
});

const reset = () => {
  io.fsync = 0;
  io.rename = 0;
  io.opened = [];
  io.open.clear();
  io.writes = 0;
  io.failWrite = null;
};
beforeEach(reset);
afterEach(reset);

const obs = (i: number): ObservationPayload => ({ channel: "user", input_mode: "typed", session: "s1", message_id: `m${i}`, content: `普通消息第${i}条。` });
const segmentFiles = (paths: string[]) => paths.filter((p) => /[0-9]{6}\.jsonl$/.test(p));

describe("append I/O", () => {
  it("one write and one fsync per record for single appends; no segment handle stays open between appends", () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo", { maxLinesPerSegment: 50 });
    reset();
    for (let i = 0; i < 120; i++) {
      w.appendObservation(obs(i));
      expect(io.open.size).toBe(0);
    }
    expect(io.fsync).toBe(120);
    expect(io.writes).toBe(120);
    expect(segmentFiles(io.opened)).toHaveLength(120);
    w.close();
    expect(verifyLog(root, "demo").ok).toBe(true);
  });

  it("a batch costs one write and one fsync per segment it touches", () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo", { maxLinesPerSegment: 100 });
    w.appendObservation(obs(0)); // the batch starts part-way into segment 1
    reset();
    const out = w.appendObservations(Array.from({ length: 600 }, (_, i) => obs(i + 1)));
    expect(out.map((e) => e.seq)).toEqual(Array.from({ length: 600 }, (_, i) => i + 1));
    expect(io.fsync).toBe(7); // segments 000001..000007
    expect(io.writes).toBe(7);
    expect(segmentFiles(io.opened)).toHaveLength(7);
    expect(io.open.size).toBe(0);
    w.close();
    const log = readLog(root, "demo");
    expect(log).toHaveLength(601);
    const at = (e: { segment: string; line: number }) => `${e.segment}#${e.line}`;
    expect(log.slice(1).map(at)).toEqual(out.map(at));
    expect(log.slice(1).map((e) => e.header)).toEqual(out.map((e) => e.header));
    expect(log[100]).toMatchObject({ segment: "000002.jsonl", line: 1 });
    expect(verifyLog(root, "demo").ok).toBe(true);
  });

  it("validates the whole batch before writing anything", () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo");
    reset();
    const bad = [obs(1), { channel: "user", session: "s1", content: "no message_id" } as ObservationPayload, obs(3)];
    expect(() => w.appendObservations(bad)).toThrow(expect.objectContaining({ code: "record.invalid" }));
    expect(io.writes).toBe(0);
    expect(w.nextSeq).toBe(0);
    w.close();
  });

  it("if a later segment's write fails, earlier segments stay committed and nothing torn is left", () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo", { maxLinesPerSegment: 10 });
    reset();
    io.failWrite = { n: 2, code: "EBUSY" };
    let err: unknown;
    try {
      w.appendObservations(Array.from({ length: 25 }, (_, i) => obs(i)));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(LogError);
    expect((err as LogError).code).toBe("io.failed");
    expect(w.nextSeq).toBe(10);
    io.failWrite = null;
    w.appendObservations(Array.from({ length: 15 }, (_, i) => obs(i + 10)));
    w.close();
    expect(readLog(root, "demo")).toHaveLength(25);
    expect(verifyLog(root, "demo")).toMatchObject({ ok: true, notices: [] });
    expect(readFileSync(join(root, "demo", "000002.jsonl"), "utf8").endsWith("\n")).toBe(true);
  });
});

describe("purge I/O", () => {
  it("rewrites each touched segment once: renames = segments, fsyncs = writes = parts + segments", () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo", { maxLinesPerSegment: 100 });
    w.appendObservations(Array.from({ length: 600 }, (_, i) => obs(i)));
    reset();
    const chain = w.purge({ targets: [0], cascade: Array.from({ length: 599 }, (_, i) => i + 1), reason: "legal", requested_by: "host" });
    expect(chain).toHaveLength(3); // 599 cascade entries -> 3 parts
    expect(io.rename).toBe(6); // 600 tombstones over 6 segments
    expect(io.opened.filter((p) => p.endsWith(".tmp"))).toHaveLength(6);
    expect(io.fsync).toBe(3 + 6);
    expect(io.writes).toBe(3 + 6); // one write per part and per rewritten segment, not two per line
    w.close();
    expect(readLog(root, "demo").filter((e) => e.kind === "tombstone")).toHaveLength(600);
    expect(verifyLog(root, "demo").ok).toBe(true);
  });
});
