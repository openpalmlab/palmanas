// Cross-process behaviour with real OS processes: the LOCK file excludes a writer
// in another process, a crashed holder leaves a stale lock that only breakLock
// removes, and a lock-free reader process can read while this process purges.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { breakLock, LogWriter, readLog, verifyLog } from "../src/log/index.js";
import { tempRoot } from "./fixtures/log/helpers.js";

const CHILD = fileURLToPath(new URL("./fixtures/log/child.mjs", import.meta.url));
const NODE_ARGS = ["--experimental-transform-types", "--no-warnings", CHILD];
const TIMEOUT = 60_000;

function runChild(...args: string[]): { status: number | null; json: Record<string, unknown> } {
  const r = spawnSync(process.execPath, [...NODE_ARGS, ...args], { encoding: "utf8", timeout: TIMEOUT });
  const line = r.stdout.trim().split("\n").at(-1) ?? "";
  if (!line) throw new Error(`child produced no output: ${r.stderr}`);
  return { status: r.status, json: JSON.parse(line) as Record<string, unknown> };
}

describe("cross-process lock", () => {
  it(
    "a writer in another process is refused while the lock is held, and admitted after close",
    () => {
      const root = tempRoot();
      const w = LogWriter.open(root, "demo");
      expect(runChild("try-open", root, "demo").json).toEqual({ ok: false, code: "lock.held" });
      w.close();
      expect(runChild("try-open", root, "demo").json).toEqual({ ok: true });
      expect(existsSync(join(root, "demo", "LOCK"))).toBe(false);
    },
    TIMEOUT,
  );

  it(
    "a crashed holder leaves a stale lock; it is never taken over until breakLock, then reopening works",
    () => {
      const root = tempRoot();
      const crashed = runChild("append-and-crash", root, "demo");
      expect(crashed.status).not.toBe(0);
      const pid = crashed.json.pid as number;
      expect(existsSync(join(root, "demo", "LOCK"))).toBe(true);
      expect(() => LogWriter.open(root, "demo")).toThrow(expect.objectContaining({ code: "lock.held" }));
      expect(runChild("try-open", root, "demo").json).toEqual({ ok: false, code: "lock.held" });
      expect(breakLock(root, "demo")?.pid).toBe(pid);
      const w = LogWriter.open(root, "demo");
      expect(w.nextSeq).toBe(1); // the crashed writer's committed record survived
      w.appendObservation({ channel: "tool", session: "s2", content: "after recovery" });
      w.close();
      expect(verifyLog(root, "demo").ok).toBe(true);
    },
    TIMEOUT,
  );
});

describe("an idle writer does not keep segment files open", () => {
  const idleWriter = () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo");
    w.appendObservations([1, 2, 3].map((i) => ({ channel: "tool" as const, session: "s1", content: `message ${i}` })));
    return { w, segment: join(root, "demo", "000001.jsonl") };
  };

  // .NET File.OpenRead and most Win32 readers share only FileShare.Read; a write
  // handle held by the writer would make them fail (spec section 7: readers take no lock).
  it.runIf(process.platform === "win32")(
    "Windows: a reader that opens the tail segment with read-only sharing succeeds",
    () => {
      const { w, segment } = idleWriter();
      const ps = `$f = [System.IO.File]::Open('${segment.replace(/'/g, "''")}', 'Open', 'Read', 'Read'); $f.Dispose(); 'opened'`;
      const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", timeout: TIMEOUT });
      w.close();
      expect(r.stderr).toBe("");
      expect(r.stdout.trim()).toBe("opened");
    },
    TIMEOUT,
  );

  it.runIf(process.platform === "linux")(
    "Linux: this process holds no descriptor on the tail segment",
    () => {
      const { w, segment } = idleWriter();
      const held = readdirSync("/proc/self/fd").filter((fd) => {
        try {
          return readlinkSync(`/proc/self/fd/${fd}`) === segment;
        } catch {
          return false;
        }
      });
      w.close();
      expect(held).toEqual([]);
    },
    TIMEOUT,
  );
});

describe("lock-free reader process during purges", () => {
  it(
    "the reader never fails and every purge completes",
    async () => {
      const root = tempRoot();
      const w = LogWriter.open(root, "demo");
      w.appendObservations(Array.from({ length: 200 }, (_, i) => ({ channel: "tool" as const, session: "s1", content: `message number ${i}` })));
      const stop = join(root, "stop");
      const child = spawn(process.execPath, [...NODE_ARGS, "read-loop", root, "demo", stop], { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
      const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
      await new Promise<void>((resolve, reject) => {
        child.stdout.on("data", (d: Buffer) => {
          stdout += d.toString();
          if (stdout.includes('"ready"')) resolve();
        });
        child.on("close", () => reject(new Error(`reader exited early: ${stderr}`)));
      });
      for (let i = 0; i < 60; i++) w.purge({ targets: [i], cascade: [], reason: "user_request", requested_by: "user" });
      writeFileSync(stop, "");
      expect(await exited).toBe(0);
      w.close();
      const result = JSON.parse(stdout.trim().split("\n").at(-1) as string) as { reads: number; errorCount: number; errors: string[] };
      expect(result.errorCount, result.errors.join("\n")).toBe(0);
      expect(result.reads).toBeGreaterThan(0);
      expect(readLog(root, "demo").filter((e) => e.kind === "tombstone")).toHaveLength(60);
      expect(verifyLog(root, "demo").ok).toBe(true);
    },
    TIMEOUT,
  );
});
