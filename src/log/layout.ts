// Directory layout (spec/README.md section 1): <root>/<ns>/000001.jsonl, 000002.jsonl, ...
// plus the writer's LOCK file. Nothing else in a namespace directory is a segment.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { LogError } from "./errors.js";

export const NS_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const SEGMENT_PATTERN = /^[0-9]{6}\.jsonl$/;
export const LOCK_FILE = "LOCK";
export const MAX_SEGMENT = 999999;

export function assertNs(ns: string): void {
  if (!NS_PATTERN.test(ns)) throw new LogError("ns.invalid", `namespace must match ${NS_PATTERN.source}`);
}

export function nsDir(root: string, ns: string): string {
  assertNs(ns);
  return join(root, ns);
}

export function segmentName(n: number): string {
  if (!Number.isInteger(n) || n < 1 || n > MAX_SEGMENT) throw new LogError("segment.full", `segment number ${n} out of range`);
  return `${String(n).padStart(6, "0")}.jsonl`;
}

export function segmentNumber(name: string): number {
  return Number(name.slice(0, 6));
}

/** Segment files of a namespace in order; [] when the namespace does not exist. */
export function listSegments(root: string, ns: string): string[] {
  const dir = nsDir(root, ns);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => SEGMENT_PATTERN.test(f))
    .sort();
}
