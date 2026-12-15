// Single-writer lock (spec/README.md section 7): exclusive create of <ns>/LOCK holding
// pid, host name and acquisition time. Stale locks are never taken over
// automatically; the host removes one explicitly with breakLock once it has made
// sure no writer is alive.
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { LogError } from "./errors.js";
import { LOCK_FILE, nsDir } from "./layout.js";

export interface LockInfo {
  pid: number;
  host: string;
  acquired: string;
  token: string;
}

export interface HeldLock {
  readonly path: string;
  readonly info: LockInfo;
}

export function acquireLock(root: string, ns: string, now: Date): HeldLock {
  const dir = nsDir(root, ns);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, LOCK_FILE);
  const info: LockInfo = { pid: process.pid, host: hostname(), acquired: now.toISOString(), token: randomBytes(16).toString("hex") };
  let fd: number;
  try {
    fd = openSync(path, "wx");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new LogError("lock.held", `namespace ${ns} is locked by ${describe(path)}`);
    throw e;
  }
  try {
    writeSync(fd, `${JSON.stringify(info)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return { path, info };
}

/** Throws unless the lock file still holds this writer's token. */
export function assertHeld(lock: HeldLock): void {
  if (readLock(lock.path)?.token !== lock.info.token) throw new LogError("lock.not_held", "the namespace lock is no longer held by this writer");
}

export function releaseLock(lock: HeldLock): void {
  if (readLock(lock.path)?.token === lock.info.token) unlinkSync(lock.path);
}

/** Host-only: remove a lock left by a writer that is known to be gone. */
export function breakLock(root: string, ns: string): LockInfo | null {
  const path = join(nsDir(root, ns), LOCK_FILE);
  const info = readLock(path);
  if (existsSync(path)) unlinkSync(path);
  return info;
}

function readLock(path: string): LockInfo | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as LockInfo;
  } catch {
    return null;
  }
}

function describe(path: string): string {
  const info = readLock(path);
  return info ? `pid ${info.pid} since ${info.acquired}` : "an unreadable lock file";
}
