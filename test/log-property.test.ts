// Property tests with a seeded PRNG (reproducible, no extra dependencies):
// - the same random append sequence gives the same canonical export digest,
//   however the log is split into segments, and after reading it back;
// - any single-byte change in a segment is reported by verify at that segment and line.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { LogWriter, logDigest, readLog, verifyLog } from "../src/log/index.js";
import type { PurgeRequest } from "../src/log/index.js";
import { PURGEABLE } from "../src/log/index.js";
import { prng, seededSalt, steppingClock, tempRoot } from "./fixtures/log/helpers.js";

// Free text without control characters, on purpose. Known blind spot: JCS writes
// control characters as \u00XX escapes, and changing the case of a hex digit in
// such an escape ("\u001f" -> "\u001F") is a single-byte edit that leaves the
// parsed value, and so every hash and commit, unchanged; verify cannot see it.
// The "any single-byte tamper is located" property below holds only for input
// without such escapes. Closing the gap (requiring every stored line to be its
// record's JCS form) is a spec decision tracked separately.
const WORDS = ["绿茶", "咖啡", "tea", "Ünïcødé", "😀", "北京", "path/to/file", 'quote"s', "back\\slash", "数字 42", "。"];

// Builds A and B of the determinism property only show that two segmentations of
// the same operations give the same bytes; fsync cannot change those bytes, and
// neither log is read across a crash. So both run with fsync turned off here,
// through this file's node:fs mock, and so does the build under the tamper
// property, which only reads and rewrites the finished segment files; the salting
// check keeps real fsync. That fsync is called once per append is asserted in
// test/log-io-bounds.test.ts. (B was switched off
// because on windows-latest one fsync took 5.1 ms on average, and each seed
// made about 130 of them, nearly all in A: two thirds of the case's time, and a
// timeout on runs where the runner's disk is several times slower.
// The tamper build made 47 per seed, 270-280 ms of about 1.5 s on windows-latest,
// the only part of that case whose cost depends on the disk's sync latency, and
// the case exceeded 5 s on runs with a slow disk.)
const durability = vi.hoisted(() => ({ fsync: true, skipped: 0 }));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    fsyncSync: (fd: number) => {
      if (durability.fsync) return fs.fsyncSync(fd);
      durability.skipped++;
    },
  };
});

/** Run f with fsync turned off (see above); always turned back on. */
function withoutFsync<T>(f: () => T): T {
  durability.fsync = false;
  try {
    return f();
  } finally {
    durability.fsync = true;
  }
}

type Op = (w: LogWriter) => void;

/** Operations replayed with fresh salts in the salting check (see the determinism test). */
const SALT_PREFIX_OPS = 12;

/** A random but reproducible sequence of writer operations covering every record type. */
function randomOps(seed: number, count: number): Op[] {
  const r = prng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const text = () => Array.from({ length: 1 + Math.floor(r() * 6) }, () => pick(WORDS)).join(" ");
  const ops: Op[] = [(w) => void w.appendConfig({ verifiers: ["relevance-check@1"], detectors: ["code-match@1"], importance_threshold: 500 })];
  for (let i = 0; i < count; i++) {
    const k = r();
    ops.push((w) => {
      const log = w.log();
      const ofType = (t: string) => log.filter((e) => e.type === t && e.kind === "live").map((e) => e.seq);
      const observations = ofType("observation");
      if (k < 0.35 || observations.length === 0) {
        const channel = pick(["user", "tool", "file", "web", "model"] as const);
        w.appendObservation(channel === "user" ? { channel, input_mode: "typed", session: "s1", message_id: `m${log.length}`, content: text() } : { channel, session: "s1", content: text() });
      } else if (k < 0.5) {
        const cite = pick(observations);
        w.appendPerfume({
          input: { content: text(), cites: [cite], suggested_kind: "naming" },
          activity: { kind: "turn", session: "s1", sources: [cite], recalled: [], ceiling: "model" },
          computed: { importance: Math.floor(r() * 1001), importance_fn: "fixed@1" },
        });
      } else if (k < 0.6) {
        w.appendTrace({ op: "recall", session: "s1", mode: "raw", items: [{ seed_id: `p${pick(observations)}`, version: 1, outcome: "activated" }] }, { query: text() });
      } else if (k < 0.67) {
        w.appendRetract({ target: pick(observations), reason: "incorrect", requested_by: "user" });
      } else if (k < 0.74) {
        w.appendCheck({ check: "confirm_verdict", request: pick(observations), reply: pick(observations), detector: "code-match@1", label: "deny" });
      } else if (k < 0.8) {
        const batch_id = w.nextBatchId();
        w.appendDream({
          batch_id,
          base_switch: null,
          range: { from_seq: 0, to_seq: log.length - 1 },
          model: "fake-model@1",
          ceiling: "model",
          changes: [{ change_id: "c1", op: "create", seed_id: `${batch_id}.c1`, base_version: null, kind: "naming", content: text(), conditions: [], evidence: [pick(observations)], verdict: "accepted" }],
        });
      } else if (k < 0.85) {
        const dreams = ofType("dream");
        if (dreams.length > 0) w.appendSwitch({ op: "switch", target: pick(dreams), applied: ["c1"], voided: [] });
        else w.appendConfig({ verifiers: [], detectors: [], importance_threshold: 100 });
      } else if (k < 0.9) {
        w.appendConfig({ verifiers: [], detectors: ["code-match@1"], importance_threshold: Math.floor(r() * 1001) });
      } else {
        const purgeable = log.filter((e) => e.kind === "live" && PURGEABLE.has(e.type)).map((e) => e.seq);
        if (purgeable.length < 2) return;
        const target = pick(purgeable);
        const cascade = purgeable.filter((s) => s !== target && r() < 0.2).sort((a, b) => a - b);
        const req: PurgeRequest = { targets: [target], cascade, reason: "user_request", requested_by: "user" };
        w.purge(req);
      }
    });
  }
  return ops;
}

function build(root: string, seed: number, count: number, maxLinesPerSegment: number): string {
  const w = LogWriter.open(root, "prop", { salt: seededSalt(prng(seed ^ 0x5a17)), clock: steppingClock(), maxLinesPerSegment });
  for (const op of randomOps(seed, count)) op(w);
  const digest = logDigest(w.log());
  w.close();
  return digest;
}

describe("property: replay determinism", () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])("seed %i: same sequence, any segmentation, read back -> same canonical export digest", (seed) => {
    const a = tempRoot();
    const b = tempRoot();
    durability.skipped = 0;
    const da = withoutFsync(() => build(a, seed, 80, 3));
    expect(durability.skipped).toBeGreaterThan(80); // A really ran without fsync
    durability.skipped = 0;
    const db = withoutFsync(() => build(b, seed, 80, 1000));
    expect(durability.skipped).toBeGreaterThan(80); // B really ran without fsync
    expect(durability.fsync).toBe(true);
    expect(db).toBe(da);
    expect(logDigest(readLog(a, "prop"))).toBe(da);
    expect(logDigest(readLog(b, "prop"))).toBe(da);
    expect(readdirSync(join(a, "prop")).length).toBeGreaterThan(10);
    expect(verifyLog(a, "prop").ok).toBe(true);
    expect(verifyLog(b, "prop").ok).toBe(true);
    // A different salt stream gives a different log: commits are salted. The same
    // operations replayed with CSPRNG salts produce the same record types and
    // timestamps, but every payload_commit and hash differs, so the digest differs.
    // A prefix of the sequence shows this record by record (it used to rebuild all
    // 80 operations with real fsync: see the note on B above).
    const c = tempRoot();
    const w = LogWriter.open(c, "prop", { clock: steppingClock(), maxLinesPerSegment: 3 });
    for (const op of randomOps(seed, 80).slice(0, SALT_PREFIX_OPS)) op(w);
    const salted = w.log();
    const original = readLog(a, "prop").slice(0, salted.length);
    expect(salted.length).toBeGreaterThan(SALT_PREFIX_OPS / 2);
    expect(salted.map((e) => [e.type, e.header.ts])).toEqual(original.map((e) => [e.type, e.header.ts]));
    salted.forEach((e, i) => {
      expect(e.header.payload_commit).not.toBe(original[i]?.header.payload_commit);
      expect(e.header.hash).not.toBe(original[i]?.header.hash);
    });
    expect(logDigest(salted)).not.toBe(logDigest(original));
    w.close();
  });
});

describe("property: any single-byte tamper is located by verify", () => {
  it.each([11, 12, 13])("seed %i", (seed) => {
    const root = tempRoot();
    durability.skipped = 0;
    withoutFsync(() => build(root, seed, 40, 7));
    expect(durability.skipped).toBeGreaterThan(40); // the build really ran without fsync
    expect(durability.fsync).toBe(true);
    const dir = join(root, "prop");
    const segments = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
    expect(readLog(root, "prop").some((e) => e.kind === "tombstone")).toBe(true);
    const r = prng(seed);
    let trials = 0;
    for (const segment of segments) {
      const path = join(dir, segment);
      const original = readFileSync(path);
      // Line start offsets, to know which line a byte belongs to.
      const starts = [0];
      original.forEach((b, i) => {
        if (b === 0x0a && i + 1 < original.length) starts.push(i + 1);
      });
      for (let t = 0; t < 40; t++) {
        const pos = Math.floor(r() * original.length);
        const tampered = Buffer.from(original);
        let v = Math.floor(r() * 256);
        if (v === tampered[pos]) v = (v + 1) % 256;
        tampered[pos] = v;
        writeFileSync(path, tampered);
        const line = starts.filter((s) => s <= pos).length;
        const report = verifyLog(root, "prop");
        const lastLf = segment === segments.at(-1) && pos === original.length - 1;
        if (lastLf) {
          // Without its final LF the last record looks exactly like an append in
          // progress (spec section 7); verify reports it as a notice, not an error.
          // Cutting the chain's tail is a declared non-goal (spec section 8).
          expect(report.notices, `${segment} byte ${pos} -> ${v}`).toMatchObject([{ status: "uncommitted_tail", segment, line }]);
        } else {
          expect(report.ok, `${segment} byte ${pos} -> ${v}`).toBe(false);
          expect(
            report.findings.some((f) => f.segment === segment && f.line === line),
            `${segment} byte ${pos} -> ${v}: ${JSON.stringify(report.findings)}`,
          ).toBe(true);
        }
        trials++;
      }
      writeFileSync(path, original);
    }
    expect(trials).toBeGreaterThan(100);
    expect(verifyLog(root, "prop").ok).toBe(true);
  });
});
