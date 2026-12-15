// Projection checkpoints (src/alaya/checkpoint.ts). All data is synthetic.
// - Property: over random honest logs with retracts, dreams, switches,
//   rollbacks and purges, restoring at any cut and applying the rest gives
//   the same derived state and export hash as a replay from scratch, in memory
//   and on disk (several segments).
// - A damaged, truncated or forged checkpoint, or one whose log prefix
//   changed, is deleted and the replay falls back to a full one.
// - After a purge, no checkpoint file holds the purged text.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Alaya, CHECKPOINT_FORMAT, pruneCheckpoints, replay, replayLog, replayNamespace, replayNamespaceCheckpointed, toReplayRecord } from "../src/alaya/index.js";
import type { CheckpointOptions } from "../src/alaya/index.js";
import { createHash, createHmac } from "node:crypto";
import { replayFromLogBytes } from "../src/alaya/checkpoint.js";
import { payloadCommit } from "../src/jcs.js";
import { PURGEABLE, segmentName } from "../src/log/index.js";
import type { LogEntry, PayloadByType } from "../src/log/index.js";
import { lineObject, serializeLine } from "../src/log/line.js";
import { contradictionSubjectOf } from "../src/rules.js";
import { generate } from "./fixtures/alaya/generate.js";
import { MemLog, NS } from "./fixtures/alaya/memlog.js";
import { prng, tempRoot } from "./fixtures/log/helpers.js";
import { namespace, profile } from "./fixtures/others.js";

const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];
const OPS = 90;
/** Synthetic test key; a host keeps its key out of the checkpoint directory. */
const KEY = Buffer.from("synthetic-test-key-0123456789abcdef");

/** Write entries as segment files of `per` lines each, replacing the namespace. */
function writeLog(root: string, entries: readonly LogEntry[], per = 37): void {
  const dir = join(root, NS);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i * per < entries.length; i++) {
    writeFileSync(join(dir, segmentName(i + 1)), entries.slice(i * per, (i + 1) * per).map((e) => serializeLine(lineObject(e))).join(""));
  }
}

function logText(root: string): string {
  const dir = join(root, NS);
  return readdirSync(dir)
    .sort()
    .map((f) => readFileSync(join(dir, f), "utf8"))
    .join("");
}

function checkpointFiles(dir: string): string[] {
  try {
    return readdirSync(join(dir, NS)).sort();
  } catch {
    return [];
  }
}

/** Every string value in a JSON value. */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (v !== null && typeof v === "object") for (const x of Object.values(v)) strings(x, out);
  return out;
}

/**
 * A generated log, then a purge with the projection's closure, then more records, then a second purge. `history`
 * holds the log as it stood at each step (a purge rewrites earlier lines into tombstones).
 */
function withPurges(seed: number): { m: MemLog; history: LogEntry[][] } {
  const m = generate({ seed, ops: OPS });
  const history: LogEntry[][] = [];
  const snap = () => history.push(m.entries.slice());
  const r = prng(seed + 4242);
  const purgeSome = () => {
    const live = m.entries.filter((e) => e.kind === "live" && PURGEABLE.has(e.type)).map((e) => e.seq);
    const t = live[Math.floor(r() * live.length)];
    if (t !== undefined) m.purge([t]);
  };
  const n = m.nextSeq;
  for (const k of [Math.floor(n / 4), Math.floor(n / 2), n]) history.push(m.entries.slice(0, k));
  purgeSome();
  snap();
  for (let i = 0; i < 6; i++) {
    const o = m.typed(`后来的消息${i}`);
    m.perfume(`用户说了后来的消息${i}`, [o]);
  }
  snap();
  purgeSome();
  snap();
  m.typed("最后一条。");
  snap();
  return { m, history };
}

describe("restore at any cut (property)", () => {
  it.each(SEEDS)("seed %i: restore + rest = replay from scratch (state, export hash, anomalies)", (seed) => {
    const { m } = withPurges(seed);
    const records = m.entries.map(toReplayRecord);
    const full = replay(records);
    const audit = replay(records, { audit: true });
    expect(m.entries.some((e) => e.kind === "tombstone")).toBe(true);
    const r = prng(seed + 99);
    const cuts = [1, records.length, ...Array.from({ length: 6 }, () => 1 + Math.floor(r() * (records.length - 1)))];
    for (const n of cuts) {
      for (const [opts, want] of [
        [{}, full],
        [{ audit: true }, audit],
      ] as const) {
        const head = replay(records.slice(0, n), opts);
        const state = JSON.parse(JSON.stringify(head.checkpointState())) as ReturnType<Alaya["checkpointState"]>;
        const a = Alaya.restore(records.slice(0, n), state, opts);
        for (const rec of records.slice(n)) a.apply(rec);
        expect(a.exportHash(), `seed ${seed} cut ${n}`).toBe(want.exportHash());
        expect(a.checkpointState(), `seed ${seed} cut ${n}`).toEqual(want.checkpointState());
        expect(a.anomalies).toEqual(want.anomalies);
        expect(a.ceilingExcess).toEqual(want.ceilingExcess);
        expect(a.verdicts()).toEqual(want.verdicts());
        expect(a.producers()).toEqual(want.producers());
      }
    }
  });

  it("a stale projection gives no state", () => {
    const m = new MemLog();
    m.config();
    const o = m.typed("我喜欢喝茶。");
    m.perfume("用户喜欢喝茶", [o]);
    const before = m.entries.slice();
    m.purge([o]);
    // Apply the purge record to a projection that saw the observation live.
    const a = replayLog(before);
    a.apply(toReplayRecord(m.entries[before.length] as LogEntry));
    expect(a.isStale).toBe(true);
    expect(() => a.checkpointState()).toThrow(/stale/);
  });
});

describe("on disk (property)", () => {
  it.each(SEEDS)("seed %i: a checkpointed replay agrees with replayNamespace at every step, purges included", (seed) => {
    const { history } = withPurges(seed);
    const root = tempRoot();
    const opts: CheckpointOptions = { dir: join(tempRoot(), "ckpt"), every: 1, keep: 3, key: KEY };
    let restored = 0;
    for (const entries of history) {
      writeLog(root, entries);
      const out = replayNamespaceCheckpointed(root, NS, opts);
      const want = replayNamespace(root, NS);
      expect(out.alaya.exportHash(), `seed ${seed} at ${entries.length}`).toBe(want.exportHash());
      expect(out.alaya.checkpointState()).toEqual(want.checkpointState());
      if (out.from > 0) restored++;
      if (out.from < entries.length) expect(out.saved).toBe(entries.length);
    }
    expect(restored).toBeGreaterThan(0);
    const again = replayNamespaceCheckpointed(root, NS, opts);
    expect(again.from).toBe(history.at(-1)?.length);
    expect(again.alaya.exportHash()).toBe(replayNamespace(root, NS).exportHash());
  });
});

/** A small log with one unique text, a checkpoint over all of it, and the paths. */
function small(opts: Partial<CheckpointOptions> = {}) {
  const m = new MemLog(3);
  m.config();
  const secret = m.typed("我的暗号是 ZEBRA-4471");
  m.perfume("我的暗号是 ZEBRA-4471", [secret]);
  const tea = m.typed("我喜欢喝茶。");
  m.perfume("用户喜欢喝茶", [tea]);
  const root = tempRoot();
  const o: CheckpointOptions = { dir: join(tempRoot(), "ckpt"), every: 1, key: KEY, ...opts };
  writeLog(root, m.entries, 3);
  const first = replayNamespaceCheckpointed(root, NS, o);
  expect(first.saved).toBe(m.nextSeq);
  const [file] = checkpointFiles(o.dir);
  return { m, root, opts: o, secret, path: join(o.dir, NS, file as string) };
}

describe("damage falls back to a full replay", () => {
  const variants: [string, (text: string) => string, RegExp][] = [
    ["a changed byte in the body", (t) => t.replace("用户喜欢喝茶", "用户喜欢喝酒"), /digest mismatch/],
    ["a truncated file", (t) => t.slice(0, Math.floor(t.length / 2)), /truncated|digest mismatch/],
    ["an empty file", () => "", /truncated/],
    ["a forged seed with a recomputed digest but another format", (t) => resign(t.replace(CHECKPOINT_FORMAT, "palmanas-alaya-checkpoint/0")), /format/],
  ];
  it.each(variants)("%s", (_, edit, reason) => {
    const { m, root, opts, path } = small();
    writeFileSync(path, edit(readFileSync(path, "utf8")));
    m.typed("新的一条。");
    writeLog(root, m.entries, 3);
    const out = replayNamespaceCheckpointed(root, NS, opts);
    expect(out.from).toBe(0);
    expect(out.discarded).toEqual([{ file: expect.stringMatching(/\.ckpt$/), reason: expect.stringMatching(reason) }]);
    expect(out.alaya.exportHash()).toBe(replayNamespace(root, NS).exportHash());
    // The damaged file is gone; the replay wrote a fresh one.
    expect(checkpointFiles(opts.dir)).toEqual([`${String(m.nextSeq).padStart(12, "0")}.ckpt`]);
  });

  it("a checkpoint of the format before spec v1.1 is discarded: a profile the v1.1 step 7 rejects is not restored", () => {
    expect(CHECKPOINT_FORMAT).toBe("palmanas-alaya-checkpoint/6");
    // An accepted profile of 小林, then a profile of 阿明 on messages that name only 小林: other.named rejects
    // the second (spec 11.4), which /2 code accepted.
    const m = namespace();
    const lin = profile(m, { subject: "lin", aspect: "饮品", value: "乌龙茶" });
    const r = profile(m, { subject: "ming", aspect: "饮品", value: "乌龙茶", text: "小林的饮品是乌龙茶。" });
    expect(r.rule).toBe("other.named");
    const root = tempRoot();
    const o: CheckpointOptions = { dir: join(tempRoot(), "ckpt"), every: 1, key: KEY };
    writeLog(root, m.entries, 5);
    expect(replayNamespaceCheckpointed(root, NS, o).saved).toBe(m.nextSeq);
    const [file] = checkpointFiles(o.dir);
    const path = join(o.dir, NS, file as string);
    const original = readFileSync(path, "utf8");
    // The checkpoint as /2 code would have written it: the rejected change's seed active, a profile of ming.
    const plant = (format: string): string => {
      const [, meta, body] = original.split("\n");
      const mt = JSON.parse(meta as string) as { format: string };
      const bd = JSON.parse(body as string) as { state: { seeds: { id: string; content: string }[] } };
      const source = bd.state.seeds.find((x) => x.id === lin.id);
      if (!source) throw new Error("no profile in the checkpoint");
      const content = source.content.replace('"subject":"lin"', '"subject":"ming"');
      expect(content).not.toBe(source.content);
      bd.state.seeds.push({ ...source, id: r.id, content });
      return resign(`-\n${JSON.stringify({ ...mt, format })}\n${JSON.stringify(bd)}\n`);
    };
    // Control: under the current format the planted seed is restored, so the assertion below can fail.
    writeFileSync(path, plant(CHECKPOINT_FORMAT));
    const restored = replayNamespaceCheckpointed(root, NS, { ...o, every: 1_000_000 });
    expect(restored.from).toBe(m.nextSeq);
    expect(restored.alaya.seed(r.id)?.state).toBe("active");
    // Under the previous format string the file is discarded and the log replayed: the profile is not there.
    writeFileSync(path, plant("palmanas-alaya-checkpoint/2"));
    m.typed("新的一条。");
    writeLog(root, m.entries, 5);
    const out = replayNamespaceCheckpointed(root, NS, o);
    expect(out.from).toBe(0);
    expect(out.discarded).toEqual([{ file: expect.stringMatching(/\.ckpt$/), reason: expect.stringMatching(/format/) }]);
    expect(out.alaya.seed(r.id)).toBeUndefined();
    expect(out.alaya.seed(lin.id)?.state).toBe("active");
    expect(out.alaya.exportHash()).toBe(replayNamespace(root, NS).exportHash());
  });

  it("a checkpoint of the format before the step 4 rule for user seeds is discarded: a fact /3 code invalidated comes back", () => {
    expect(CHECKPOINT_FORMAT).toBe("palmanas-alaya-checkpoint/6");
    // Ruleset 1: a user fact, then a batch whose ceiling is web invalidates it on a newer typed message and a
    // contradiction check. /3 code accepted that at once; spec section 5 step 4 leaves it pending, and a record that
    // stored `accepted` is re-judged on replay (section 11.1), so the fact stays active.
    const m = new MemLog();
    m.append("config", { verifiers: ["relevance-check@1"], detectors: ["code-match@1"], importance_threshold: 500, ruleset: 1 } as PayloadByType["config"]);
    const u1 = m.typed("我住在北京。");
    m.switch(m.dream([{ op: "create", seed_id: "b1.c1", base_version: null, kind: "naming", content: "我住在北京。", conditions: [], evidence: [u1] }]));
    const page = m.obs({ channel: "web", session: "s1", source: "https://example.org/moved", content: "据说这位用户已经搬到上海。" });
    const u2 = m.typed("我其实不住在北京。", "s2");
    const change = { change_id: "c1", op: "invalidate" as const, seed_id: "b1.c1", base_version: 1, target_content: "我住在北京。", evidence: [u2], contradicts: [u2] };
    const check = m.append("check", (salt) => ({ check: "contradiction", batch_id: "b2", change_id: "c1", subject_commit: payloadCommit(salt, contradictionSubjectOf(change)), quotes: [u2], verifier: "relevance-check@1", label: "contradicts" })).seq;
    const ceiling = m.alaya.dreamCeiling(page, check, ["b1.c1"]);
    expect(ceiling).toBe("web");
    const dream = m.append("dream", { batch_id: "b2", base_switch: null, range: { from_seq: page, to_seq: check }, model: "fake-model@1", ceiling, base_seeds: ["b1.c1"], changes: [{ ...change, contradiction: check, verdict: "accepted" }] }).seq;
    m.append("switch", { op: "switch", target: dream, applied: ["c1"], voided: [] });
    expect(m.alaya.seed("b1.c1")).toMatchObject({ state: "active", version: 1 });
    const root = tempRoot();
    const o: CheckpointOptions = { dir: join(tempRoot(), "ckpt"), every: 1, key: KEY };
    writeLog(root, m.entries, 5);
    expect(replayNamespaceCheckpointed(root, NS, o).saved).toBe(m.nextSeq);
    const [file] = checkpointFiles(o.dir);
    const path = join(o.dir, NS, file as string);
    const original = readFileSync(path, "utf8");
    // The checkpoint as /3 code would have written it: the fact invalidated by that switch (version 2).
    const plant = (format: string): string => {
      const [, meta, body] = original.split("\n");
      const mt = JSON.parse(meta as string) as { format: string };
      const bd = JSON.parse(body as string) as { state: { seeds: { id: string; active: boolean; version: number }[] } };
      const fact = bd.state.seeds.find((x) => x.id === "b1.c1");
      if (!fact) throw new Error("no fact in the checkpoint");
      Object.assign(fact, { active: false, version: 2 });
      return resign(`-\n${JSON.stringify({ ...mt, format })}\n${JSON.stringify(bd)}\n`);
    };
    // Control: under the current format the planted state is restored, so the assertion below can fail.
    writeFileSync(path, plant(CHECKPOINT_FORMAT));
    const restored = replayNamespaceCheckpointed(root, NS, { ...o, every: 1_000_000 });
    expect(restored.from).toBe(m.nextSeq);
    expect(restored.alaya.seed("b1.c1")?.state).toBe("invalidated");
    // Under the previous format string the file is discarded and the log replayed: the fact is active again.
    writeFileSync(path, plant("palmanas-alaya-checkpoint/3"));
    m.typed("新的一条。");
    writeLog(root, m.entries, 5);
    const out = replayNamespaceCheckpointed(root, NS, o);
    expect(out.from).toBe(0);
    expect(out.discarded).toEqual([{ file: expect.stringMatching(/\.ckpt$/), reason: expect.stringMatching(/format/) }]);
    expect(out.alaya.seed("b1.c1")).toMatchObject({ state: "active", version: 1 });
    expect(out.alaya.exportHash()).toBe(replayNamespace(root, NS).exportHash());
  });

  it("a file re-signed with plain sha256 (a forged projection) is refused", () => {
    const { root, opts, path } = small();
    writeFileSync(path, resign(readFileSync(path, "utf8").replace("用户喜欢喝茶", "用户喜欢喝酒"), false));
    const out = replayNamespaceCheckpointed(root, NS, opts);
    expect(out.from).toBe(0);
    expect(out.discarded[0]?.reason).toBe("digest mismatch");
    expect(out.alaya.seeds().map((s) => s.content)).toContain("用户喜欢喝茶");
  });

  it("a checkpoint written under other options is kept but not used", () => {
    const { root, opts } = small();
    const out = replayNamespaceCheckpointed(root, NS, { ...opts, audit: true, every: 1000 });
    expect(out.from).toBe(0);
    expect(out.discarded).toEqual([]);
    expect(replayNamespaceCheckpointed(root, NS, opts).from).toBeGreaterThan(0);
  });

  it("a changed log prefix: the checkpoint goes and the replay throws exactly what replayNamespace throws", () => {
    const { m, root, opts } = small();
    const seg = join(root, NS, "000001.jsonl");
    writeFileSync(seg, readFileSync(seg, "utf8").replace("ZEBRA-4471", "ZEBRA-4472"));
    expect(() => replayNamespace(root, NS)).toThrow(/payload_commit/);
    expect(() => replayNamespaceCheckpointed(root, NS, opts)).toThrow(/payload_commit/);
    expect(checkpointFiles(opts.dir)).toEqual([]);
    expect(m.nextSeq).toBeGreaterThan(0);
  });

  it("a log cut back below the checkpoint", () => {
    const { m, root, opts } = small();
    writeLog(root, m.entries.slice(0, 3), 3);
    const out = replayNamespaceCheckpointed(root, NS, opts);
    expect(out.from).toBe(0);
    expect(out.discarded[0]?.reason).toMatch(/segment/);
    expect(out.alaya.exportHash()).toBe(replayNamespace(root, NS).exportHash());
  });
});

/** Re-sign a checkpoint file's content: with the test key, or with plain sha256 (what anyone can do without the key). */
function resign(text: string, keyed = true): string {
  const content = text.slice(text.indexOf("\n") + 1);
  const digest = keyed ? createHmac("sha256", KEY).update(content).digest("hex") : createHash("sha256").update(content).digest("hex");
  return `${digest}\n${content}`;
}

describe("purge leaves no copy in checkpoints", () => {
  it("a purged observation's text is in no checkpoint file after prune, and none is written back", () => {
    const { m, root, opts, secret } = small();
    // An earlier checkpoint, before the secret: a purge does not touch it.
    writeLog(root, m.entries.slice(0, 1), 3);
    rmSync(join(opts.dir, NS), { recursive: true, force: true });
    replayNamespaceCheckpointed(root, NS, opts);
    writeLog(root, m.entries, 3);
    replayNamespaceCheckpointed(root, NS, { ...opts, keep: 2 });
    const all = () => checkpointFiles(opts.dir).map((f) => readFileSync(join(opts.dir, NS, f), "utf8"));
    expect(all().some((t) => t.includes("ZEBRA-4471"))).toBe(true);
    const { cascade } = m.purge([secret]);
    expect(cascade.length).toBeGreaterThan(0);
    writeLog(root, m.entries, 3);
    expect(logText(root)).not.toContain("ZEBRA-4471");
    // A partial file a crashed write left behind.
    const tmp = `${String(5).padStart(12, "0")}.ckpt.0123456789ab.tmp`;
    writeFileSync(join(opts.dir, NS, tmp), "我的暗号是 ZEBRA-4471");
    const pruned = pruneCheckpoints(root, NS, opts);
    expect(pruned).toEqual([
      { file: tmp, reason: "unfinished write" },
      { file: `${String(5).padStart(12, "0")}.ckpt`, reason: "segment 000001.jsonl changed" },
    ]);
    expect(checkpointFiles(opts.dir)).toEqual([`${String(1).padStart(12, "0")}.ckpt`]);
    expect(all().length).toBe(1);
    expect(all().some((t) => t.includes("ZEBRA-4471"))).toBe(false);
    const out = replayNamespaceCheckpointed(root, NS, opts);
    expect(out.from).toBe(1);
    expect(out.alaya.exportHash()).toBe(replayNamespace(root, NS).exportHash());
    expect(all().some((t) => t.includes("ZEBRA-4471"))).toBe(false);
  });

  it("a purge record whose tombstones are not written yet: the covering checkpoint goes", () => {
    const { m, root, opts, secret } = small();
    const before = m.entries.slice();
    m.purge([secret]);
    // Crash after the purge record, before the rewrite: the named lines are still live on disk.
    writeLog(root, before.concat(m.entries.slice(before.length)), 3);
    expect(pruneCheckpoints(root, NS, opts)).toEqual([{ file: expect.stringMatching(/\.ckpt$/), reason: "a later purge names a covered record" }]);
    expect(checkpointFiles(opts.dir)).toEqual([]);
    const out = replayNamespaceCheckpointed(root, NS, opts);
    expect(out.alaya.isStale).toBe(true);
    expect(replayNamespace(root, NS).isStale).toBe(true);
    expect(out.saved).toBeUndefined();
  });

  it.each(SEEDS)("seed %i: random purges, no checkpoint keeps a purged string the log no longer has", (seed) => {
    const m = generate({ seed, ops: OPS });
    const root = tempRoot();
    const opts: CheckpointOptions = { dir: join(tempRoot(), "ckpt"), every: 1, keep: 4, key: KEY };
    const r = prng(seed + 31);
    // Checkpoints at several positions.
    for (const n of [Math.floor(m.nextSeq / 3), Math.floor((2 * m.nextSeq) / 3), m.nextSeq]) {
      writeLog(root, m.entries.slice(0, n));
      replayNamespaceCheckpointed(root, NS, opts);
    }
    const live = m.entries.filter((e) => e.kind === "live" && PURGEABLE.has(e.type));
    const targets = [...new Set([live[Math.floor(r() * live.length)], live[Math.floor(r() * live.length)]])].map((e) => (e as LogEntry).seq).sort((x, y) => x - y);
    const before = m.entries.slice();
    const { cascade } = m.purge(targets);
    writeLog(root, m.entries);
    pruneCheckpoints(root, NS, opts);
    const text = logText(root);
    const erased = [...targets, ...cascade]
      .flatMap((s) => strings((before[s] as LogEntry & { payload?: unknown }).payload))
      .filter((s) => s.length >= 4 && !text.includes(JSON.stringify(s).slice(1, -1)));
    const files = () => checkpointFiles(opts.dir).map((f) => readFileSync(join(opts.dir, NS, f), "utf8"));
    for (const t of files()) for (const s of erased) expect(t.includes(JSON.stringify(s).slice(1, -1)), `seed ${seed}: ${s}`).toBe(false);
    const out = replayNamespaceCheckpointed(root, NS, opts);
    expect(out.from).toBeLessThanOrEqual(Math.min(...targets, ...cascade));
    expect(out.alaya.exportHash()).toBe(replayNamespace(root, NS).exportHash());
    for (const t of files()) for (const s of erased) expect(t.includes(JSON.stringify(s).slice(1, -1)), `seed ${seed}: ${s}`).toBe(false);
  });
});

/** The options with another key, or none. */
function withKey(opts: CheckpointOptions, key: Uint8Array | undefined): CheckpointOptions {
  const { key: _old, ...rest } = opts;
  void _old;
  return key === undefined ? rest : { ...rest, key };
}

describe("key required", () => {
  it.each([
    ["no key", undefined],
    ["a key shorter than MIN_KEY_BYTES", Buffer.from("short")],
  ])("%s: nothing is written, and an existing (validly signed) checkpoint is neither read nor deleted", (_, key) => {
    const { m, root, opts, path } = small();
    const before = readFileSync(path, "utf8");
    m.typed("新的一条。");
    writeLog(root, m.entries, 3);
    const out = replayNamespaceCheckpointed(root, NS, withKey(opts, key));
    expect(out).toMatchObject({ from: 0, discarded: [] });
    expect(out.saved).toBeUndefined();
    expect(out.alaya.exportHash()).toBe(replayNamespace(root, NS).exportHash());
    expect(checkpointFiles(opts.dir)).toEqual([path.slice(-17)]);
    expect(readFileSync(path, "utf8")).toBe(before);
    const fresh = withKey({ dir: join(tempRoot(), "ckpt"), every: 1 }, key);
    replayNamespaceCheckpointed(root, NS, fresh);
    expect(checkpointFiles(fresh.dir)).toEqual([]);
  });

  it("pruneCheckpoints without a key deletes every checkpoint (it cannot authenticate any)", () => {
    const { root, opts } = small();
    expect(pruneCheckpoints(root, NS, withKey(opts, undefined))).toEqual([{ file: expect.stringMatching(/\.ckpt$/), reason: "no key: cannot authenticate" }]);
    expect(checkpointFiles(opts.dir)).toEqual([]);
  });
});

describe("purge races and automatic pruning", () => {
  /** The segment files as a reader holds them in memory. */
  const bytesOf = (root: string) => {
    const names = readdirSync(join(root, NS)).filter((f) => /^\d{6}\.jsonl$/.test(f)).sort();
    return { names, data: names.map((n) => readFileSync(join(root, NS, n))) };
  };
  const texts = (dir: string) => checkpointFiles(dir).map((f) => readFileSync(join(dir, NS, f), "utf8"));

  it("a reader that read the log before a purge writes after purge + prune: its checkpoint does not stay", () => {
    const { m, root, opts, secret } = small();
    m.typed("新的一条。");
    writeLog(root, m.entries, 3);
    const pre = bytesOf(root); // reader A reads the log
    m.purge([secret]); // writer B purges, then prunes
    writeLog(root, m.entries, 3);
    pruneCheckpoints(root, NS, opts);
    expect(texts(opts.dir).some((t) => t.includes("ZEBRA-4471"))).toBe(false);
    const out = replayFromLogBytes(root, NS, opts, pre); // A replays what it read and writes its checkpoint
    expect(out.saved).toBeUndefined();
    expect(out.discarded).toContainEqual({ file: `${String(6).padStart(12, "0")}.ckpt`, reason: expect.stringMatching(/^the log changed while it was written: segment 000001\.jsonl changed$/) });
    expect(readdirSync(join(opts.dir, NS)).filter((f) => !/\.ckpt$/.test(f))).toEqual([]);
    expect(texts(opts.dir).some((t) => t.includes("ZEBRA-4471"))).toBe(false);
  });

  it("the same reader when the purge record is written but its tombstones are not: the new checkpoint goes too", () => {
    const { m, root, opts, secret } = small();
    m.typed("新的一条。");
    writeLog(root, m.entries, 3);
    const pre = bytesOf(root);
    const live = m.entries.slice();
    m.purge([secret]);
    writeLog(root, live.concat(m.entries.slice(live.length)), 3);
    pruneCheckpoints(root, NS, opts);
    const out = replayFromLogBytes(root, NS, opts, pre);
    expect(out.saved).toBeUndefined();
    expect(out.discarded).toContainEqual({ file: expect.stringMatching(/\.ckpt$/), reason: "the log changed while it was written: a later purge names a covered record" });
    expect(texts(opts.dir).some((t) => t.includes("ZEBRA-4471"))).toBe(false);
  });

  it("applying a purge record to a projection a checkpointed replay returned prunes at once (onStale)", () => {
    const { m, root, opts, secret } = small();
    const { alaya } = replayNamespaceCheckpointed(root, NS, opts);
    expect(texts(opts.dir).some((t) => t.includes("ZEBRA-4471"))).toBe(true);
    const n = m.nextSeq;
    m.purge([secret]);
    writeLog(root, m.entries, 3);
    // The host applies the purge record it wrote; no call of its own to pruneCheckpoints.
    alaya.apply(toReplayRecord(m.entries[n] as LogEntry));
    expect(alaya.isStale).toBe(true);
    expect(checkpointFiles(opts.dir)).toEqual([]);
  });

  it("a cache path that is not a directory: the replay is a full one, prune throws", () => {
    const { root, opts } = small();
    const dir = join(tempRoot(), "ckpt");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, NS), "not a directory");
    const o = { ...opts, dir };
    const out = replayNamespaceCheckpointed(root, NS, o);
    expect(out.from).toBe(0);
    expect(out.saved).toBeUndefined();
    expect(out.discarded[0]).toMatchObject({ file: ".", reason: expect.stringMatching(/^directory unreadable/) });
    expect(out.alaya.exportHash()).toBe(replayNamespace(root, NS).exportHash());
    expect(() => pruneCheckpoints(root, NS, o)).toThrow(/cannot read checkpoint directory/);
  });
});
