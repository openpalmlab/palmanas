// `observe --batch` when a write fails part way (src/cli/README.md): the log's batch write is not atomic, so the
// CLI says how many lines were committed and where to resume. The failure is injected into node:fs writes to a
// segment file, with a small segment size so the batch spans segments. All data is synthetic.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli/main.js";
import { readLog, verifyLog } from "../src/log/index.js";
import { tempRoot } from "./fixtures/log/helpers.js";

const io = vi.hoisted(() => ({
  /** fds of open segment files */
  segments: new Set<number>(),
  /** fail the n-th write (1-based) to a segment file with this code */
  failWrite: null as { n: number; code: string } | null,
  writes: 0,
  /** inject: the rollback (ftruncate) of a failed write fails too */
  failTruncate: false,
}));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    openSync: (path: string, flags: string | number, mode?: number) => {
      const fd = fs.openSync(path, flags, mode);
      if (/[0-9]{6}\.jsonl$/.test(String(path))) io.segments.add(fd);
      return fd;
    },
    closeSync: (fd: number) => {
      io.segments.delete(fd);
      return fs.closeSync(fd);
    },
    ftruncateSync: (fd: number, len?: number) => {
      if (io.failTruncate) throw Object.assign(new Error("EIO: injected"), { code: "EIO" });
      return fs.ftruncateSync(fd, len);
    },
    writeSync: (fd: number, ...rest: unknown[]) => {
      if (io.segments.has(fd)) {
        io.writes++;
        if (io.failWrite && io.writes === io.failWrite.n) throw Object.assign(new Error(`${io.failWrite.code}: injected`), { code: io.failWrite.code });
      }
      return (fs.writeSync as (...a: unknown[]) => number)(fd, ...rest);
    },
  };
});

afterEach(() => {
  io.failWrite = null;
  io.writes = 0;
  io.failTruncate = false;
});

const NS = "demo";
const line = (i: number) => JSON.stringify({ session: "s1", channel: "tool", content: `工具输出 ${i}` });

async function run(argv: string[]): Promise<{ status: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const status = await main(argv, { out: (s) => (out += s), err: (s) => (err += s), stdin: () => "", writer: { maxLinesPerSegment: 10 } });
  return { status, out, err };
}

describe("observe --batch: a write that fails in a later segment", () => {
  it("exits 1, reports the lines committed and the seq to resume from; resuming from there completes the log", async () => {
    const root = tempRoot();
    const at = ["--root", root, "--ns", NS];
    const file = join(root, "obs.jsonl");
    writeFileSync(file, `${Array.from({ length: 25 }, (_, i) => line(i)).join("\n")}\n`);
    // Segment 1 takes lines 1..10 in one write; the write to segment 2 fails.
    io.failWrite = { n: 2, code: "EIO" };
    const r = await run(["observe", ...at, "--batch", file]);
    expect(r.status).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toContain("palmanas observe: --batch failed after 10 of 25 records were written (seqs 0..9); resume from record 11, file line 11, at seq 10; do not resend the whole file\n");
    expect(r.err).toContain("io.failed");
    expect(readLog(root, NS)).toHaveLength(10);
    expect(verifyLog(root, NS)).toMatchObject({ ok: true });

    // The host resumes with the lines not yet written.
    io.failWrite = null;
    writeFileSync(file, `${Array.from({ length: 15 }, (_, i) => line(i + 10)).join("\n")}\n`);
    const resumed = await run(["observe", ...at, "--batch", file]);
    expect(resumed.status, resumed.err).toBe(0);
    expect(JSON.parse(resumed.out)).toEqual({ seqs: Array.from({ length: 15 }, (_, i) => i + 10) });
    const log = readLog(root, NS);
    expect(log.map((e) => e.kind === "live" && e.payload)).toEqual(Array.from({ length: 25 }, (_, i) => ({ session: "s1", channel: "tool", content: `工具输出 ${i}` })));
    expect(verifyLog(root, NS)).toMatchObject({ ok: true });
  });

  it("a write that fails before anything is committed reports 0 lines written", async () => {
    const root = tempRoot();
    const file = join(root, "obs.jsonl");
    writeFileSync(file, `${line(0)}\n${line(1)}\n`);
    io.failWrite = { n: 1, code: "ENOSPC" };
    const r = await run(["observe", "--root", root, "--ns", NS, "--batch", file]);
    expect(r.status).toBe(1);
    expect(r.err).toContain("--batch failed after 0 of 2 records were written; resume from record 1, file line 1, at seq 0;");
    expect(readLog(root, NS)).toHaveLength(0);
  });

  it("with blank lines in the file, the resume point is the physical file line; resuming from it writes no duplicate", async () => {
    const root = tempRoot();
    const at = ["--root", root, "--ns", NS];
    const file = join(root, "obs.jsonl");
    // A blank line after every record: record k (1-based) is on physical line 2k - 1.
    writeFileSync(file, Array.from({ length: 25 }, (_, i) => `${line(i)}\n`).join("\n"));
    io.failWrite = { n: 2, code: "EIO" };
    const r = await run(["observe", ...at, "--batch", file]);
    expect(r.status).toBe(1);
    const m = /resume from record (\d+), file line (\d+), at seq (\d+);/.exec(r.err);
    expect(m?.slice(1)).toEqual(["11", "21", "10"]);
    expect(readLog(root, NS)).toHaveLength(10);

    // The host takes the file from that physical line on, as the message says.
    io.failWrite = null;
    const physical = readFileSync(file, "utf8").split("\n");
    writeFileSync(file, physical.slice(Number(m?.[2]) - 1).join("\n"));
    const resumed = await run(["observe", ...at, "--batch", file]);
    expect(resumed.status, resumed.err).toBe(0);
    expect(JSON.parse(resumed.out)).toEqual({ seqs: Array.from({ length: 15 }, (_, i) => i + 10) });
    const log = readLog(root, NS);
    expect(log.map((e) => e.kind === "live" && e.payload)).toEqual(Array.from({ length: 25 }, (_, i) => ({ session: "s1", channel: "tool", content: `工具输出 ${i}` })));
    expect(verifyLog(root, NS)).toMatchObject({ ok: true });
  });

  it("a failed write that cannot be rolled back (writer.failed) gives no resume point: reopen and read the next seq", async () => {
    const root = tempRoot();
    const file = join(root, "obs.jsonl");
    writeFileSync(file, `${Array.from({ length: 25 }, (_, i) => line(i)).join("\n")}\n`);
    io.failWrite = { n: 2, code: "EIO" };
    io.failTruncate = true;
    const r = await run(["observe", "--root", root, "--ns", NS, "--batch", file]);
    expect(r.status).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toContain("--batch failed and the write could not be rolled back, so how many records were written is uncertain; reopen the namespace, read the log's next seq and compare it with the batch");
    expect(r.err).toContain("writer.failed");
    expect(r.err).not.toContain("resume from");
    io.failTruncate = false;
    expect(readLog(root, NS)).toHaveLength(10);
  });
});
