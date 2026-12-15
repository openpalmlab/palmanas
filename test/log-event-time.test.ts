// Observation event time, log layer (spec/README.md section 12.1):
// occurred_at only in schema_version 2 records, the writer refusing a value
// later than ts, verify's bad_occurred_at, replay treating such a value as
// absent, purge removing it with the payload, and old (schema_version 1) logs
// reading, replaying and exporting exactly as on main. All data is synthetic.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CHECKPOINT_FORMAT, projectionVerifyExtension, replayLog, replayNamespace, replayNamespaceCheckpointed } from "../src/alaya/index.js";
import { canonicalize } from "../src/jcs.js";
import type { Json } from "../src/jcs.js";
import { buildRecord, lineObject, parseLine, serializeLine } from "../src/log/line.js";
import { LogError, LogWriter, logDigest, readLog, SCHEMA_VERSION, verifyLog } from "../src/log/index.js";
import type { ObservationPayload } from "../src/log/index.js";
import { forgeAppend, steppingClock, tempRoot } from "./fixtures/log/helpers.js";
import { cli, TIMEOUT } from "./fixtures/mcp.js";
import { main } from "../src/cli/main.js";
import { McpNamespace } from "../src/mcp/index.js";

const TS = "2026-03-01T09:00:00.000Z";
const LATER = "2026-03-01T09:00:00.001Z";
const EARLY = "2025-01-05T08:00:00.000Z";

const typed = (content: string, i: number, occurred_at?: string): ObservationPayload => ({
  channel: "user",
  input_mode: "typed",
  session: "s1",
  message_id: `m${i}`,
  content,
  ...(occurred_at === undefined ? {} : { occurred_at }),
});

/** One stored line for a record with the given header version, built and serialized as the writer does. */
function line(schemaVersion: number, payload: ObservationPayload, ts = TS): Uint8Array {
  const rec = buildRecord({ ns: "demo", seq: 0, ts, type: "observation", prev: null, salt: "ab".repeat(16), payload });
  const obj = { header: { ...rec.header, schema_version: schemaVersion }, salt: rec.salt, payload: rec.payload } as unknown as { [k: string]: Json };
  return Buffer.from(serializeLine(obj).slice(0, -1), "utf8");
}

const code = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (e instanceof LogError) return e.code;
    throw e;
  }
  return "no error";
};

describe("schema: occurred_at only in schema_version 2 observations (12.1, D15)", () => {
  it("the allowed versions are {1, 2} and the writer's current version is 2", () => {
    expect(SCHEMA_VERSION).toBe(2);
    const schema = JSON.parse(readFileSync(new URL("../spec/log-record.schema.json", import.meta.url), "utf8")) as { $defs: { header: { properties: { schema_version: unknown } } } };
    expect(schema.$defs.header.properties.schema_version).toEqual({ enum: [1, 2] });
  });

  it("a version-1 observation with occurred_at is refused; without it, it still reads", () => {
    const bad = parseLine(line(1, typed("我喜欢喝茶。", 1, EARLY)));
    expect(bad.ok).toBe(false);
    expect(bad.ok ? "" : bad.reason).toMatch(/^schema: /);
    expect(parseLine(line(1, typed("我喜欢喝茶。", 1))).ok).toBe(true);
  });

  it("a version-2 observation with or without occurred_at reads", () => {
    expect(parseLine(line(2, typed("我喜欢喝茶。", 1, EARLY))).ok).toBe(true);
    expect(parseLine(line(2, typed("我喜欢喝茶。", 1))).ok).toBe(true);
  });

  it("occurred_at has the fixed-width UTC format of ts", () => {
    for (const v of ["2025-01-05T08:00:00Z", "2025-01-05 08:00:00.000Z", "2025-01-05T08:00:00.000+08:00", "2025-01-05"]) {
      expect(parseLine(line(2, typed("我喜欢喝茶。", 1, v))).ok, v).toBe(false);
    }
  });

  it("a reader refuses a version newer than the ones it knows, before the record schema (fail closed, section 1)", () => {
    const r = parseLine(line(3, typed("我喜欢喝茶。", 1, EARLY)));
    expect(r).toEqual({ ok: false, reason: "schema_version 3 is newer than 2" });
  });
});

describe("writer (12.1, D3)", () => {
  it("writes every new record as schema_version 2, with occurred_at kept verbatim and not required to be monotonic", () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo", { clock: steppingClock("2026-03-01T08:59:57.000Z") });
    w.appendConfig({ verifiers: [], detectors: [], importance_threshold: 500 });
    w.appendObservation(typed("我住在北京。", 1, "2025-06-01T08:00:00.000Z"));
    w.appendObservation(typed("我喜欢喝茶。", 2, EARLY)); // earlier than the previous record's occurred_at: allowed
    w.appendObservation(typed("嗯。", 3));
    w.close();
    const log = readLog(root, "demo");
    expect(log.map((e) => e.header.schema_version)).toEqual([2, 2, 2, 2]);
    expect(log.map((e) => (e.kind === "live" && e.type === "observation" ? (e.payload.occurred_at ?? null) : "-"))).toEqual(["-", "2025-06-01T08:00:00.000Z", EARLY, null]);
    expect(verifyLog(root, "demo", { extensions: [projectionVerifyExtension] })).toMatchObject({ ok: true, findings: [] });
  });

  it("refuses an occurred_at later than the record's own ts and writes nothing; equal to ts is accepted", () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo", { clock: () => new Date(TS) });
    expect(code(() => w.appendObservation(typed("我喜欢喝茶。", 1, LATER)))).toBe("record.invalid");
    expect(() => w.appendObservation(typed("我喜欢喝茶。", 1, LATER))).toThrow(/occurred_at .* is later than ts/);
    expect(w.nextSeq).toBe(0);
    // A batch is built and checked whole before the first write: one late line, nothing written.
    expect(code(() => w.appendObservations([typed("一。", 1), typed("二。", 2, LATER)]))).toBe("record.invalid");
    expect(w.nextSeq).toBe(0);
    expect(w.appendObservation(typed("我喜欢喝茶。", 1, TS)).seq).toBe(0);
    w.close();
    expect(readLog(root, "demo")).toHaveLength(1);
  });

  it("compares against the ts the record gets: a clock that went back keeps the previous ts (section 1)", () => {
    const root = tempRoot();
    const times = [TS, "2026-03-01T08:00:00.000Z"];
    const w = LogWriter.open(root, "demo", { clock: () => new Date(times.shift() ?? TS) });
    w.appendConfig({ verifiers: [], detectors: [], importance_threshold: 500 });
    // The clock says 08:00, the record gets ts 09:00 (non-decreasing), so an occurred_at of 08:30 is not late.
    const e = w.appendObservation(typed("我喜欢喝茶。", 1, "2026-03-01T08:30:00.000Z"));
    expect(e.header.ts).toBe(TS);
    w.close();
  });
});

describe("verify and replay: bad_occurred_at (12.1, D3)", () => {
  function forged(): string {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo", { clock: steppingClock("2026-03-01T08:59:59.000Z") });
    w.appendConfig({ verifiers: [], detectors: [], importance_threshold: 0 });
    w.appendObservation(typed("我住在北京。", 1, EARLY));
    w.close();
    // A line the writer refuses (occurred_at later than ts), appended behind its back with a valid chain.
    forgeAppend(root, "demo", "observation", typed("我喜欢喝茶。", 2, "2027-01-01T00:00:00.000Z"));
    const w2 = LogWriter.open(root, "demo", { clock: steppingClock("2026-03-01T09:00:05.000Z") });
    w2.appendObservation(typed("嗯。", 3));
    w2.close();
    return root;
  }

  it("reports bad_occurred_at on that line only; the chain and every other line stay clean", () => {
    const root = forged();
    const r = verifyLog(root, "demo", { extensions: [projectionVerifyExtension] });
    expect(r.ok).toBe(false);
    expect(r.findings).toEqual([{ result: "bad_occurred_at", segment: "000001.jsonl", line: 3, seq: 2, detail: expect.stringMatching(/occurred_at 2027-01-01T00:00:00\.000Z is later than ts/) as unknown as string }]);
    // The reader does not refuse it: the record is part of the chain, only its event time is unusable.
    expect(readLog(root, "demo")).toHaveLength(4);
  });

  it("replay treats it as absent: et is the record's ts; the good one keeps its occurred_at", () => {
    const root = forged();
    const log = readLog(root, "demo");
    const ts2 = log[2]?.header.ts;
    const obs = replayNamespace(root, "demo").liveObservations();
    expect(obs.map((o) => [o.seq, o.et])).toEqual([
      [1, EARLY],
      [2, ts2],
      [3, log[3]?.header.ts],
    ]);
    // Exactly what a log whose line 3 carries no occurred_at at all replays to.
    const stripped = log.map((e) => {
      if (e.seq !== 2 || e.kind !== "live" || e.type !== "observation") return e;
      const { occurred_at: _late, ...rest } = e.payload;
      expect(_late).toBe("2027-01-01T00:00:00.000Z");
      return { ...e, payload: rest };
    });
    const a = replayLog(log);
    const b = replayLog(stripped);
    expect(a.liveObservations()).toEqual(b.liveObservations());
    expect(a.exportHash()).toBe(b.exportHash());
  });

  it("the CLI's verify exits 1 and names the result", () => {
    const root = forged();
    const v = cli(["verify", "--root", root, "--ns", "demo"]);
    expect(v.status).toBe(1);
    expect(JSON.parse(v.out)).toMatchObject({ ok: false, findings: [{ result: "bad_occurred_at", seq: 2 }] });
  }, TIMEOUT);
});

describe("purge removes occurred_at with the payload (12.1)", () => {
  it("the tombstone keeps the header only; the value is gone from the segment; header and chain rules unchanged", () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo", { clock: steppingClock("2026-03-01T08:59:59.000Z") });
    w.appendConfig({ verifiers: [], detectors: [], importance_threshold: 500 });
    const OCC = "2024-02-29T23:59:59.999Z";
    const target = w.appendObservation(typed("我的电话号码是五五五一二三四", 1, OCC));
    w.appendObservation(typed("嗯。", 2, EARLY));
    expect(readFileSync(join(root, "demo", "000001.jsonl"), "utf8")).toContain(OCC);
    w.purge({ targets: [target.seq], cascade: [], reason: "user_request", requested_by: "user" });
    w.close();

    const text = readFileSync(join(root, "demo", "000001.jsonl"), "utf8");
    expect(text).not.toContain(OCC);
    expect(text).not.toContain("五五五");
    const log = readLog(root, "demo");
    const t = log[target.seq];
    expect(t?.kind).toBe("tombstone");
    expect(t?.header).toEqual(target.header);
    expect(lineObject(t as NonNullable<typeof t>)).toEqual({ header: target.header as unknown as Json, purged: { by: 3 } });
    // Not readable through the projection either; the other observation keeps its event time.
    expect(replayLog(log).liveObservations().map((o) => [o.seq, o.et])).toEqual([[2, EARLY]]);
    expect(verifyLog(root, "demo", { extensions: [projectionVerifyExtension] })).toMatchObject({ ok: true, findings: [] });
  });
});

// Old logs: schema_version 1 lines written by main at 8ad0945 (before this change) with test/fixtures/alaya:
// generate({ seed: 7, ops: 60 }) (v0, effective ruleset 0) and a short hand-written ruleset-1 log (config with
// ruleset 1, perfume, two dream batches whose changes replay rejected, switch, rollback, trace, retract, purge),
// plus a ruleset-1 log whose dream changes are accepted and change the seed store (ruleset1-accepted: written
// with test/fixtures/alaya MemLog(41) on main at 8ad0945; config with ruleset 1, two typed messages, perfume,
// batch b1 with two accepted naming creates switched in, a trace, batch b2 with one accepted create switched in
// and rolled back). The expected values were computed on main at 8ad0945 from the same files.
const OLD = new URL("./fixtures/log/schema-v1/", import.meta.url);
/** A fixture segment as written (LF): a checkout with core.autocrlf may have turned its line ends into CRLF. */
const oldText = (name: string): string => readFileSync(new URL(`${name}.jsonl`, OLD), "utf8").replaceAll("\r\n", "\n");
const MAIN: Record<string, { export_hash: string; log_digest: string; lines: number }> = {
  "v0-generated": { export_hash: "53447a2722f67d9f4e0adbfbcf29d924c8b4e166f515c8387f36470c140efd55", log_digest: "d0c9ed4bcec5b220aea8f3742ca7f6e8b1845bd8d3bc802372307138b2ddb42c", lines: 54 },
  ruleset1: { export_hash: "7b3f86d17a8e39ea5969cc729c86c54c1462668801f69eac3653de982aed9e64", log_digest: "27b56129bc3d6115737b91c882689d33c992c5e3494af25c46da125cc46d0ad4", lines: 14 },
  "ruleset1-accepted": { export_hash: "ecbadfe44bf1b71c831dd43789e92b88e95f759fdc93364c25e17c8731f6b8ec", log_digest: "a764f1062e0805268505c8971eacb3e059da776655760024f60d31a6fda52614", lines: 11 },
};

function oldNamespace(name: string): string {
  const root = tempRoot();
  mkdirSync(join(root, "demo"));
  writeFileSync(join(root, "demo", "000001.jsonl"), oldText(name));
  return root;
}

describe("old schema_version 1 logs replay and export as on main (12.6)", () => {
  for (const [name, want] of Object.entries(MAIN)) {
    it(`${name}: same records, same export hash, same log digest, verify clean`, () => {
      const root = oldNamespace(name);
      const log = readLog(root, "demo");
      expect(log).toHaveLength(want.lines);
      expect(log.every((e) => e.header.schema_version === 1)).toBe(true);
      expect(replayLog(log).exportHash()).toBe(want.export_hash);
      expect(logDigest(log)).toBe(want.log_digest);
      // Stored lines are reproduced byte for byte from what the reader returns.
      expect(log.map((e) => serializeLine(lineObject(e))).join("")).toBe(oldText(name));
      const v = verifyLog(root, "demo", { extensions: [projectionVerifyExtension] });
      expect(v.findings).toEqual([]);
      // No observation of an old log has occurred_at: every et is the record's ts.
      expect(replayLog(log).liveObservations().every((o) => o.et === o.ts)).toBe(true);
    });
  }

  it("ruleset1-accepted: the stored verdicts are accepted, verify agrees, and the seeds are those main projected", () => {
    const root = oldNamespace("ruleset1-accepted");
    const log = readLog(root, "demo");
    const config = log[0];
    expect(config?.kind === "live" && config.type === "config" ? config.payload.ruleset : null).toBe(1);
    const dreams = log.map((e) => (e.kind === "live" && e.type === "dream" ? e.payload.changes.map((c) => c.verdict) : null)).filter((v) => v !== null);
    expect(dreams).toEqual([["accepted", "accepted"], ["accepted"]]);
    // Values from main at 8ad0945: b1's creates are live, b2's create was rolled back, p3 from the perfume.
    expect(replayLog(log).seeds().map((s) => [s.id, s.version, s.state])).toEqual([
      ["b1.c1", 1, "active"],
      ["b1.c2", 1, "active"],
      ["b2.c1", 2, "invalidated"],
      ["p3", 1, "active"],
    ]);
  });

  it("a new writer appends version-2 records after old ones: one chain mixes both, the old part replays as before", () => {
    const root = oldNamespace("ruleset1");
    const before = readLog(root, "demo");
    const w = LogWriter.open(root, "demo", { clock: () => new Date("2027-01-01T00:00:00.000Z") });
    const e = w.appendObservation(typed("我喜欢喝茶。", 99, EARLY));
    w.close();
    const after = readLog(root, "demo");
    expect(after.map((x) => x.header.schema_version)).toEqual([...before.map(() => 1), 2]);
    expect(e.header.prev).toBe(before.at(-1)?.header.hash);
    expect(verifyLog(root, "demo", { extensions: [projectionVerifyExtension] }).findings).toEqual([]);
    expect(replayLog(after.slice(0, before.length)).exportHash()).toBe(MAIN.ruleset1?.export_hash);
    expect(canonicalize(after.slice(0, before.length).map((x) => lineObject(x)) as Json)).toBe(canonicalize(before.map((x) => lineObject(x)) as Json));
  });
});

/** The CLI in process (same code as the bin), for the refusals: one subprocess each would take seconds on Windows. */
async function run(argv: string[]): Promise<{ status: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const status = await main(argv, { out: (x) => (out += x), err: (x) => (err += x), stdin: () => "" });
  return { status, out, err };
}

describe("CLI observe --occurred-at (12.1: only the host's sense adapter writes it)", () => {
  it(
    "the bin writes occurred_at from the flag and from a --batch line, as schema_version 2 records",
    () => {
      const root = tempRoot();
      const at = ["--root", root, "--ns", "demo"];
      expect(cli(["observe", ...at, "--session", "s1", "--channel", "user", "--input-mode", "typed", "--message-id", "m1", "--occurred-at", EARLY, "--content", "我喜欢喝茶。"])).toMatchObject({ status: 0, out: '{"seq":0}\n' });
      const batch = join(root, "obs.jsonl");
      writeFileSync(batch, [JSON.stringify({ session: "s1", channel: "user", "input-mode": "typed", "message-id": "m2", "occurred-at": "2025-06-01T08:00:00.000Z", content: "我住在北京。" }), JSON.stringify({ session: "s1", channel: "tool", content: "build ok" })].join("\n"));
      expect(cli(["observe", ...at, "--batch", batch])).toMatchObject({ status: 0, out: '{"seqs":[1,2]}\n' });
      const log = readLog(root, "demo");
      expect(log.map((e) => (e.kind === "live" && e.type === "observation" ? (e.payload.occurred_at ?? null) : "-"))).toEqual([EARLY, "2025-06-01T08:00:00.000Z", null]);
      expect(log.every((e) => e.header.schema_version === 2)).toBe(true);
    },
    TIMEOUT,
  );

  it("refuses an occurred_at later than ts (exit 1; a --batch line: exit 2) or not in the log's format (exit 2), writing nothing", async () => {
    const root = tempRoot();
    const at = ["--root", root, "--ns", "demo"];
    expect(await run(["observe", ...at, "--session", "s1", "--channel", "tool", "--occurred-at", EARLY, "--content", "build ok"])).toMatchObject({ status: 0, out: '{"seq":0}\n' });
    // Later than any ts the record can get (the wall clock now).
    const late = await run(["observe", ...at, "--session", "s1", "--channel", "tool", "--occurred-at", "2999-01-01T00:00:00.000Z", "--content", "x"]);
    expect(late.status).toBe(1);
    expect(late.err).toMatch(/record\.invalid: occurred_at 2999-01-01T00:00:00\.000Z is later than ts/);
    const batch = join(root, "obs.jsonl");
    writeFileSync(batch, [JSON.stringify({ session: "s1", channel: "tool", content: "ok" }), JSON.stringify({ session: "s1", channel: "tool", "occurred-at": "2999-01-01T00:00:00.000Z", content: "x" })].join("\n"));
    const lateBatch = await run(["observe", ...at, "--batch", batch]);
    expect(lateBatch.status).toBe(2);
    expect(lateBatch.err).toMatch(/nothing written/);
    for (const v of ["2025-01-05", "2025-01-05T08:00:00Z", "2025-01-05T08:00:00.000+08:00"]) {
      const bad = await run(["observe", ...at, "--session", "s1", "--channel", "tool", "--occurred-at", v, "--content", "x"]);
      expect(bad.status, v).toBe(2);
      expect(bad.err).toMatch(/--occurred-at must be a UTC timestamp/);
    }
    expect(readLog(root, "demo")).toHaveLength(1);
    const v = await run(["verify", ...at]);
    expect(JSON.parse(v.out)).toMatchObject({ ok: true, findings: [] });
  });
});

// With the MCP startup gate of spec 11.12, bad_occurred_at is a finding that trips it.
describe("MCP startup gate: bad_occurred_at trips it (spec 11.12)", () => {
  it("a log with an occurred_at later than ts opens unverified; perfume and recall are refused; purging the line repairs it", async () => {
    const root = tempRoot();
    const w = LogWriter.open(root, "demo", { clock: steppingClock("2026-03-01T08:59:59.000Z") });
    w.appendConfig({ verifiers: [], detectors: [], importance_threshold: 0 });
    w.appendObservation(typed("我住在北京。", 1, EARLY));
    w.close();
    forgeAppend(root, "demo", "observation", typed("我喜欢喝茶。", 2, "2027-01-01T00:00:00.000Z"));
    const open = () => McpNamespace.open({ root, ns: "demo", session: "s1", importance: { id: "fixed@1", fn: () => 800 } });

    const ns = open();
    try {
      expect(ns.verified).toBe(false);
      expect(await ns.recall({ query: "茶" })).toEqual({ ok: false, error: "tool.log_unverified" });
    } finally {
      ns.close();
    }

    // Purging that observation removes the value with the payload; the namespace verifies again.
    const w2 = LogWriter.open(root, "demo", { clock: steppingClock("2026-03-01T09:00:05.000Z") });
    w2.purge({ targets: [2], cascade: [], reason: "user_request", requested_by: "user" });
    w2.close();
    const again = open();
    try {
      expect(again.verified).toBe(true);
      expect((await again.recall({ query: "茶" })).ok).toBe(true);
    } finally {
      again.close();
    }
  });
});

// A checkpoint restores without parsing the lines it covers, so code from before 12.1
// must not accept a checkpoint of a log holding version-2 records. The format changed with schema_version 2.
describe("checkpoint format /5 or later (schema_version 2)", () => {
  it("a checkpoint written over a version-2 log carries the current format (/6 since spec 12.2 segments)", () => {
    expect(CHECKPOINT_FORMAT).toBe("palmanas-alaya-checkpoint/6");
    const root = tempRoot();
    const w = LogWriter.open(root, "demo", { clock: steppingClock() });
    w.appendConfig({ verifiers: [], detectors: [], importance_threshold: 500 });
    w.appendObservation(typed("我喜欢喝茶。", 1, EARLY));
    w.close();
    const dir = join(tempRoot(), "ckpt");
    replayNamespaceCheckpointed(root, "demo", { dir, every: 1, key: new Uint8Array(32).fill(7) });
    const files = readdirSync(join(dir, "demo")).filter((f) => f.endsWith(".ckpt"));
    expect(files).toHaveLength(1);
    const text = readFileSync(join(dir, "demo", files[0] as string), "utf8");
    expect(text).toContain('"format":"palmanas-alaya-checkpoint/6"');
    expect(text).not.toContain("palmanas-alaya-checkpoint/4");
    expect(text).not.toContain("palmanas-alaya-checkpoint/5");
  });
});

// --occurred-at is checked with the schema's ts pattern, field ranges included, so a
// month or day out of range is a usage error (exit 2) for a single observe too, as for a --batch line.
describe("CLI --occurred-at field ranges", () => {
  it("a month, day, hour, minute or second out of range is a usage error, single or batch, and writes nothing", async () => {
    const root = tempRoot();
    const at = ["--root", root, "--ns", "demo"];
    for (const v of ["2025-13-01T00:00:00.000Z", "2025-00-10T00:00:00.000Z", "2025-01-32T00:00:00.000Z", "2025-01-00T00:00:00.000Z", "2025-01-05T24:00:00.000Z", "2025-01-05T08:60:00.000Z", "2025-01-05T08:00:60.000Z"]) {
      const one = await run(["observe", ...at, "--session", "s1", "--channel", "tool", "--occurred-at", v, "--content", "x"]);
      expect([one.status, one.err], v).toEqual([2, "palmanas: --occurred-at must be a UTC timestamp YYYY-MM-DDTHH:MM:SS.sssZ\n"]);
      const batch = join(root, "obs.jsonl");
      writeFileSync(batch, JSON.stringify({ session: "s1", channel: "tool", "occurred-at": v, content: "x" }));
      expect((await run(["observe", ...at, "--batch", batch])).status, v).toBe(2);
    }
    expect(await run(["observe", ...at, "--session", "s1", "--channel", "tool", "--occurred-at", "2024-02-29T23:59:59.999Z", "--content", "x"])).toMatchObject({ status: 0, out: '{"seq":0}\n' });
    expect(readLog(root, "demo")).toHaveLength(1);
  });
});
