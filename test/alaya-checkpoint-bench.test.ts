// Replay time with and without a checkpoint over a generated log (synthetic data). The checkpoint covers all but
// the last 64 records. CI runs a small log and checks only that both replays agree; the timings are printed. For
// the numbers in the PR, run with PALMANAS_CHECKPOINT_BENCH_OPS set (e.g. 6000). No timing is asserted: CI
// machines, Windows in particular, are too noisy for that.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { replayNamespace, replayNamespaceCheckpointed } from "../src/alaya/index.js";
import { segmentName } from "../src/log/index.js";
import type { LogEntry } from "../src/log/index.js";
import { lineObject, serializeLine } from "../src/log/line.js";
import { generate } from "./fixtures/alaya/generate.js";
import { NS } from "./fixtures/alaya/memlog.js";
import { tempRoot } from "./fixtures/log/helpers.js";

const OPS = Number(process.env.PALMANAS_CHECKPOINT_BENCH_OPS ?? 400);
const TAIL = 64;

function writeLog(root: string, entries: readonly LogEntry[], per: number): void {
  const dir = join(root, NS);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i * per < entries.length; i++) writeFileSync(join(dir, segmentName(i + 1)), entries.slice(i * per, (i + 1) * per).map((e) => serializeLine(lineObject(e))).join(""));
}

function median(fn: () => void, runs = 3): number {
  const ts: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    fn();
    ts.push(performance.now() - t);
  }
  return ts.sort((a, b) => a - b)[Math.floor(runs / 2)] as number;
}

describe("checkpoint replay time", () => {
  it(`generated log of ${OPS} ops: replay from a checkpoint agrees with a full replay`, () => {
    const m = generate({ seed: 1, ops: OPS });
    const n = m.nextSeq;
    const root = tempRoot();
    const opts = { dir: join(tempRoot(), "ckpt"), every: 1, key: Buffer.from("synthetic-bench-key-0123456789ab") };
    const per = Math.max(64, Math.ceil(n / 4)); // four segments
    writeLog(root, m.entries.slice(0, n - TAIL), per);
    const t = performance.now();
    expect(replayNamespaceCheckpointed(root, NS, opts).saved).toBe(n - TAIL);
    const write = performance.now() - t;
    writeLog(root, m.entries, per);
    const want = replayNamespace(root, NS).exportHash();
    const read = { ...opts, every: Number.MAX_SAFE_INTEGER }; // time the load only, write no new checkpoint
    const out = replayNamespaceCheckpointed(root, NS, read);
    expect(out.from).toBe(n - TAIL);
    expect(out.alaya.exportHash()).toBe(want);
    const full = median(() => replayNamespace(root, NS));
    const ckpt = median(() => replayNamespaceCheckpointed(root, NS, read));
    const seeds = out.alaya.seeds().length;
    console.log(`records ${n}, seeds ${seeds}, checkpoint at ${n - TAIL}: full replay ${full.toFixed(0)} ms, from checkpoint ${ckpt.toFixed(0)} ms (${(full / ckpt).toFixed(1)}x), full replay + checkpoint write ${write.toFixed(0)} ms`);
  });
});
