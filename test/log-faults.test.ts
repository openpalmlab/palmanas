// I/O failures in the middle of a purge (EBUSY / EPERM injected into node:fs).
// Whatever fails, the purge must stay pending, every other write must be
// refused, nothing torn may be left on disk, and retrying must finish the job.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LogError, LogWriter, readLog, verifyLog } from "../src/log/index.js";
import type { ObservationPayload, PurgeRequest } from "../src/log/index.js";
import { tempRoot } from "./fixtures/log/helpers.js";

const faults = vi.hoisted(() => ({
  /** Return an error code to make this writeSync fail, or undefined to let it through. */
  write: undefined as ((data: string) => string | undefined) | undefined,
  /** Return an error code to make this renameSync fail. */
  rename: undefined as ((to: string) => string | undefined) | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const fail = (code: string, syscall: string) => Object.assign(new Error(`${code}: injected ${syscall} failure`), { code, syscall });
  return {
    ...fs,
    writeSync: (fd: number, data: string | NodeJS.ArrayBufferView, ...rest: unknown[]) => {
      const text = typeof data === "string" ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
      const code = faults.write?.(text);
      if (code) throw fail(code, "write");
      return (fs.writeSync as (...a: unknown[]) => number)(fd, data, ...rest);
    },
    renameSync: (from: string, to: string) => {
      const code = faults.rename?.(to);
      if (code) throw fail(code, "rename");
      return fs.renameSync(from, to);
    },
  };
});

afterEach(() => {
  faults.write = undefined;
  faults.rename = undefined;
});

const SECRET = "我的电话号码是五五五一二三四";
const obs = (content: string, i: number): ObservationPayload => ({ channel: "user", input_mode: "typed", session: "s1", message_id: `m${i}`, content });

const code = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (e instanceof LogError) return e.code;
    return `raw ${(e as NodeJS.ErrnoException).code}`;
  }
  return "no error";
};

/** n observations (seq 0..n-1, seq 0 holds SECRET) and a purge request naming all of them (3 parts for n = 600). */
function setup(n: number): { root: string; w: LogWriter; req: PurgeRequest } {
  const root = tempRoot();
  const w = LogWriter.open(root, "demo");
  w.appendObservations(Array.from({ length: n }, (_, i) => obs(i === 0 ? SECRET : `普通消息第${i}条。`, i)));
  return { root, w, req: { targets: [0], cascade: Array.from({ length: n - 1 }, (_, i) => i + 1), reason: "user_request", requested_by: "user" } };
}

const diskText = (root: string) => readFileSync(join(root, "demo", "000001.jsonl"), "utf8");

describe("purge: a continuation record fails to write", () => {
  it("stays pending, refuses other writes, leaves no torn line, and finishes on retry", () => {
    const { root, w, req } = setup(600);
    faults.write = (t) => (t.includes('"part":1') && t.includes('"purge_id":"pg1"') ? "EBUSY" : undefined);
    expect(code(() => w.purge(req))).toBe("io.failed");
    expect(w.pendingPurge).toMatchObject({ stage: "parts", purgeId: "pg1", headSeq: 600, parts: 3 });
    expect(w.pendingPurge?.written.map((p) => p.part)).toEqual([0]);
    expect(code(() => w.appendObservation(obs("must wait", 900)))).toBe("purge.pending");
    expect(code(() => w.appendConfig({ verifiers: [], detectors: [], importance_threshold: 1 }))).toBe("purge.pending");
    expect(diskText(root).endsWith("\n")).toBe(true);
    expect(readLog(root, "demo")).toHaveLength(601);

    faults.write = undefined;
    const chain = w.completePurge();
    expect(chain.map((p) => p.type === "purge" && p.payload.part)).toEqual([0, 1, 2]);
    expect(w.pendingPurge).toBeNull();
    w.appendObservation(obs("after the purge", 901));
    w.close();
    expect(verifyLog(root, "demo").ok).toBe(true);
    expect(diskText(root)).not.toContain(SECRET);
  });

  it("the same purge() call again resumes it", () => {
    const { root, w, req } = setup(600);
    faults.write = (t) => (t.includes('"part":2') ? "EPERM" : undefined);
    expect(code(() => w.purge(req))).toBe("io.failed");
    expect(w.pendingPurge?.written.map((p) => p.part)).toEqual([0, 1]);
    expect(code(() => w.purge({ ...req, targets: [1], cascade: [] }))).toBe("purge.pending");
    faults.write = undefined;
    expect(w.purge(req)).toHaveLength(3);
    w.close();
    expect(verifyLog(root, "demo").ok).toBe(true);
  });

  it("after a reopen the host completes it with the recomputed cascade", () => {
    const { root, w, req } = setup(600);
    faults.write = (t) => (t.includes('"part":1') ? "EBUSY" : undefined);
    expect(code(() => w.purge(req))).toBe("io.failed");
    w.close();
    faults.write = undefined;
    const w2 = LogWriter.open(root, "demo");
    expect(w2.pendingPurge).toMatchObject({ stage: "parts", purgeId: "pg1", parts: 3 });
    expect(code(() => w2.completePurge())).toBe("purge.pending"); // the plan must come from the host now
    expect(w2.completePurge(req.cascade)).toHaveLength(3);
    w2.close();
    expect(verifyLog(root, "demo").ok).toBe(true);
    expect(diskText(root)).not.toContain(SECRET);
  });

  it("a failure before part 0 is written leaves nothing pending", () => {
    const { root, w, req } = setup(3);
    faults.write = (t) => (t.includes('"purge_id"') ? "EBUSY" : undefined);
    expect(code(() => w.purge(req))).toBe("io.failed");
    expect(w.pendingPurge).toBeNull();
    faults.write = undefined;
    w.appendObservation(obs("fine", 9));
    w.close();
    expect(verifyLog(root, "demo").ok).toBe(true);
  });
});

describe("purge: the tombstone rename fails", () => {
  it("retries transient sharing errors and succeeds", () => {
    const { root, w, req } = setup(3);
    let failures = 3;
    faults.rename = () => (failures-- > 0 ? "EBUSY" : undefined);
    expect(w.purge(req)).toHaveLength(1);
    expect(failures).toBeLessThan(0);
    w.close();
    expect(verifyLog(root, "demo").ok).toBe(true);
  });

  it("when it keeps failing: LogError, records stay live in memory and on disk, purge pending, retry of the same purge finishes", () => {
    const { root, w, req } = setup(3);
    faults.rename = () => "EPERM";
    expect(code(() => w.purge(req))).toBe("io.failed");
    expect(w.log().slice(0, 3).map((e) => e.kind)).toEqual(["live", "live", "live"]);
    expect(readLog(root, "demo").slice(0, 3).map((e) => e.kind)).toEqual(["live", "live", "live"]);
    expect(w.pendingPurge).toMatchObject({ stage: "tombstones", purgeId: "pg1" });
    expect(code(() => w.appendObservation(obs("must wait", 9)))).toBe("purge.pending");
    expect(code(() => w.purge(req))).toBe("io.failed"); // still failing, still pending
    expect(w.pendingPurge).not.toBeNull();

    faults.rename = undefined;
    expect(w.purge(req).map((p) => p.seq)).toEqual([3]);
    expect(w.pendingPurge).toBeNull();
    expect(w.log().slice(0, 3).map((e) => e.kind)).toEqual(["tombstone", "tombstone", "tombstone"]);
    w.close();
    expect(verifyLog(root, "demo").ok).toBe(true);
    expect(diskText(root)).not.toContain(SECRET);
  });

  it("on reopen: the writer opens with the purge pending and completePurge() finishes it", () => {
    const { root, w, req } = setup(3);
    faults.rename = () => "EPERM";
    expect(code(() => w.purge(req))).toBe("io.failed");
    w.close();
    const w2 = LogWriter.open(root, "demo"); // recovery's own rename fails too
    expect(w2.pendingPurge).toMatchObject({ stage: "tombstones", purgeId: "pg1" });
    expect(code(() => w2.appendObservation(obs("must wait", 9)))).toBe("purge.pending");
    faults.rename = undefined;
    expect(w2.completePurge()).toHaveLength(1);
    w2.close();
    expect(verifyLog(root, "demo").ok).toBe(true);
    expect(diskText(root)).not.toContain(SECRET);
  });
});
