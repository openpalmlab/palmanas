// Dream runner hardening before a real, external model is attached: nothing a
// purge is about to erase is sent to the backend, the backend input has a byte
// limit that refuses instead of truncating, and the log-moved check also covers
// what parsing the output does. Synthetic data only.
import { afterEach, describe, expect, it, vi } from "vitest";
import { projectionVerifyExtension, replayLog } from "../src/alaya/index.js";
import { DEFAULT_MAX_INPUT_BYTES, FakeDreamBackend, runDream } from "../src/dream/index.js";
import type { DreamInput } from "../src/dream/index.js";
import { LogWriter, verifyLog } from "../src/log/index.js";
import type { PurgeRequest } from "../src/log/index.js";
import { tempRoot } from "./fixtures/log/helpers.js";

const faults = vi.hoisted(() => ({
  /** Return an error code to make this renameSync fail, or undefined to let it through. */
  rename: undefined as ((to: string) => string | undefined) | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    renameSync: (from: string, to: string) => {
      const code = faults.rename?.(to);
      if (code) throw Object.assign(new Error(`${code}: injected rename failure`), { code, syscall: "rename" });
      return fs.renameSync(from, to);
    },
  };
});

const NS = "demo";
const MODEL = "fake-dream@1";
const SECRET = "网页：用户的银行卡号是 6222 0000 1111";
const writers: LogWriter[] = [];
afterEach(() => {
  faults.rename = undefined;
  for (const w of writers.splice(0)) w.close();
});

function open(): { root: string; w: LogWriter } {
  const root = tempRoot();
  const w = LogWriter.open(root, NS);
  writers.push(w);
  w.appendConfig({ verifiers: ["relevance-check@1"], detectors: ["code-match@1"], importance_threshold: 500 });
  return { root, w };
}
const typed = (w: LogWriter, content: string) => w.appendObservation({ channel: "user", input_mode: "typed", session: "s1", message_id: `m${w.nextSeq}`, content }).seq;
const web = (w: LogWriter, content: string) => w.appendObservation({ channel: "web", session: "s1", content }).seq;
const fake = (script: (input: DreamInput, call: number) => unknown) => new FakeDreamBackend(MODEL, script);
const proj = (w: LogWriter) => replayLog(w.log());
const state = (w: LogWriter) => ({ next: w.nextSeq, hash: proj(w).exportHash() });
const sentToBackend = (b: FakeDreamBackend) => JSON.stringify(b.calls);

/** A purge of `target` whose tombstone rename keeps failing: the purge stays pending, the record stays live in memory. */
function stuckPurge(w: LogWriter, target: number): void {
  const c = proj(w).purgeCascade([target]);
  if ("error" in c) throw new Error(c.error);
  const req: PurgeRequest = { targets: [target], cascade: c.cascade, reason: "user_request", requested_by: "user" };
  faults.rename = () => "EPERM";
  expect(() => w.purge(req)).toThrow();
  expect(w.pendingPurge).not.toBeNull();
}

describe("an unfinished purge: nothing it is about to erase reaches the backend", () => {
  it("a run while a purge is pending is refused before any backend call", async () => {
    const { root, w } = open();
    typed(w, "我喜欢喝绿茶");
    const secret = web(w, SECRET);
    stuckPurge(w, secret);
    const before = w.nextSeq; // no projection while a purge is pending: it is stale until replayed after the purge finishes
    // Replay itself already refuses this log (the purge record names a live record): no base, no input could be built.
    expect(() => proj(w).seeds()).toThrow(/stale after a purge/);
    const backend = fake(() => ({ proposals: [] }));
    await expect(runDream(w, backend)).rejects.toMatchObject({ code: "purge.pending" });
    await expect(runDream(w, backend, { range: { from_seq: 0, to_seq: w.nextSeq - 1 } })).rejects.toMatchObject({ code: "purge.pending" });
    expect(backend.calls).toHaveLength(0);
    expect(sentToBackend(backend)).not.toContain("6222");
    expect(w.nextSeq).toBe(before);

    // Once the purge is finished the run goes ahead and sees a tombstone, not the text.
    faults.rename = undefined;
    w.completePurge();
    const later = fake(() => ({ proposals: [] }));
    expect((await runDream(w, later)).status).toBe("written");
    expect(sentToBackend(later)).not.toContain("6222");
    expect(verifyLog(root, NS, { extensions: [projectionVerifyExtension] }).ok).toBe(true);
  });

  it("a log that already has a dream record: the pending purge is still reported as purge.pending, before any write", async () => {
    const { w } = open();
    typed(w, "我喜欢喝绿茶");
    expect((await runDream(w, fake(() => ({ proposals: [] })))).status).toBe("written");
    const secret = web(w, SECRET);
    stuckPurge(w, secret);
    const before = w.nextSeq;
    const backend = fake(() => ({ proposals: [] }));
    await expect(runDream(w, backend)).rejects.toMatchObject({ code: "purge.pending" });
    expect(backend.calls).toHaveLength(0);
    expect(w.nextSeq).toBe(before);
  });

  it("a purge that gets stuck while the backend runs: the redo is refused and the text is sent no second time", async () => {
    const { w } = open();
    typed(w, "我喜欢喝绿茶");
    const secret = web(w, SECRET);
    const backend = fake((_input, call) => {
      if (call === 1) stuckPurge(w, secret);
      return { proposals: [] };
    });
    await expect(runDream(w, backend)).rejects.toMatchObject({ code: "purge.pending" });
    expect(backend.calls).toHaveLength(1); // the first call predates the purge; the redo never reached the backend
    expect(w.log().filter((e) => e.type === "dream" || e.type === "switch")).toEqual([]);
  });
});

describe("backend input size", () => {
  it("input over the limit is refused with nothing sent and nothing truncated; narrowing the range fits", async () => {
    const { root, w } = open();
    for (let i = 0; i < 40; i++) typed(w, `第${i}条消息：${"茶".repeat(100)}`);
    const before = state(w);
    const backend = fake(() => ({ proposals: [] }));
    await expect(runDream(w, backend, { maxInputBytes: 4000 })).rejects.toMatchObject({ code: "input.too_large" });
    expect(backend.calls).toHaveLength(0);
    expect(state(w)).toEqual(before);
    // The caller segments by explicit range (the first records only).
    const r = await runDream(w, backend, { maxInputBytes: 4000, range: { from_seq: 0, to_seq: 5 } });
    expect(r.status).toBe("written");
    expect(r.rounds[0]?.range).toEqual({ from_seq: 0, to_seq: 5 });
    expect(Buffer.byteLength(JSON.stringify(backend.calls[0]))).toBeLessThanOrEqual(4000);
    expect(verifyLog(root, NS, { extensions: [projectionVerifyExtension] }).ok).toBe(true);
  });

  it("the limit counts UTF-8 bytes, not characters", async () => {
    const { w } = open();
    typed(w, "茶".repeat(300)); // 300 characters, 900 bytes
    const backend = fake(() => ({ proposals: [] }));
    await expect(runDream(w, backend, { maxInputBytes: 900 })).rejects.toMatchObject({ code: "input.too_large" });
    expect(backend.calls).toHaveLength(0);
  });

  it("has a default limit that applies without an option", async () => {
    const { w } = open();
    for (let i = 0; i < 40; i++) typed(w, "茶".repeat(3000)); // about 360 KB of content
    const backend = fake(() => ({ proposals: [] }));
    expect(DEFAULT_MAX_INPUT_BYTES).toBeGreaterThan(0);
    await expect(runDream(w, backend)).rejects.toMatchObject({ code: "input.too_large" });
    expect(backend.calls).toHaveLength(0);
  });

  it("a limit that is not a positive integer is refused", async () => {
    const { w } = open();
    typed(w, "你好");
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(runDream(w, fake(() => ({ proposals: [] })), { maxInputBytes: bad })).rejects.toMatchObject({ code: "input.invalid" });
    }
  });
});

describe("the log-moved check comes after the output is parsed", () => {
  it("a record written while the output is being read (a getter on the raw output) still makes the round redo", async () => {
    const { w } = open();
    typed(w, "我喜欢喝绿茶");
    const late = { seq: -1 };
    const backend = fake((_input, call) => {
      if (call > 1) return { proposals: [] };
      return {
        get proposals() {
          late.seq = typed(w, "读输出期间写入的消息");
          return [];
        },
      };
    });
    const report = await runDream(w, backend);
    expect(backend.calls).toHaveLength(2);
    expect(report.status).toBe("written");
    expect(report.rounds[0]?.range.to_seq).toBeGreaterThanOrEqual(late.seq);
  });
});

describe("what a redo costs (measured)", () => {
  it("a change rejected by a rule such as evidence.invalid does not trigger a second backend call", async () => {
    const { w } = open();
    typed(w, "我喜欢喝绿茶");
    const backend = fake(() => ({ proposals: [{ op: "create", kind: "naming", content: "凭空捏造的证据", evidence: [999] }] }));
    const report = await runDream(w, backend);
    expect(backend.calls).toHaveLength(1);
    expect(report.status).toBe("written");
    expect(report.rounds[0]?.rejected).toEqual([{ change_id: "c1", rule: "evidence.invalid" }]);
  });
});
