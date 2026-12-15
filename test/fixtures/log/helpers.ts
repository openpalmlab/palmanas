// Shared helpers for the log-layer tests. All data is synthetic and generated at
// test time; temporary namespaces live under the OS temp directory.
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { canonicalize } from "../../../src/jcs.js";
import type { Json } from "../../../src/jcs.js";
import { buildRecord, serializeLine } from "../../../src/log/line.js";
import { loadNamespace } from "../../../src/log/reader.js";
import type { PayloadByType, RecordType } from "../../../src/log/types.js";

const roots: string[] = [];

/** A fresh, empty log root, removed after the test. */
export function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "palmanas-log-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

/** Deterministic PRNG (mulberry32) so property tests are reproducible. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Salt source from a PRNG: 32 lowercase hex characters per call. */
export function seededSalt(rand: () => number): () => string {
  return () => Array.from({ length: 32 }, () => Math.floor(rand() * 16).toString(16)).join("");
}

/**
 * Append a hand-built record with a valid header (seq, prev, hash, commit) behind
 * the writer's back, to produce logs the writer itself refuses to write.
 */
export function forgeAppend<T extends RecordType>(root: string, ns: string, type: T, payload: PayloadByType[T]): void {
  const log = loadNamespace(root, ns);
  const last = log.entries.at(-1);
  const rec = buildRecord({ ns, seq: log.entries.length, ts: last?.header.ts ?? "2026-11-20T08:00:00.000Z", type, prev: last?.header.hash ?? null, salt: "ab".repeat(16), payload });
  const segment = log.segments.at(-1)?.name ?? "000001.jsonl";
  appendFileSync(join(root, ns, segment), serializeLine(rec as unknown as { [k: string]: Json }));
}

/** Replace line `line` (1-based) of a segment with the given object. */
export function replaceLine(root: string, ns: string, segment: string, line: number, obj: { [k: string]: Json }): void {
  const path = join(root, ns, segment);
  const lines = readFileSync(path, "utf8").split("\n");
  lines[line - 1] = canonicalize(obj);
  writeFileSync(path, lines.join("\n"));
}

/** A clock that advances one second per call from a fixed start. */
export function steppingClock(startIso = "2026-11-20T08:00:00.000Z"): () => Date {
  let t = Date.parse(startIso);
  return () => new Date((t += 1000));
}
