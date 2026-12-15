// The `palmanas` CLI end to end, in real subprocesses (spec v1 section 11.12, AC-13; exit codes and output as in
// src/cli/README.md), and the ruleset-0 regression for this slice (AC-17). All data is synthetic.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { replayLog } from "../src/alaya/index.js";
import { lineObject, serializeLine } from "../src/log/line.js";
import { readLog } from "../src/log/index.js";
import { generate } from "./fixtures/alaya/generate.js";
import { tempRoot } from "./fixtures/log/helpers.js";
import { main } from "../src/cli/main.js";
import { cli, host, hostTrace, hostTraces, NS, TIMEOUT } from "./fixtures/mcp.js";

const json = (r: { out: string }) => JSON.parse(r.out) as Record<string, unknown>;

describe("palmanas CLI (AC-13)", () => {
  it(
    "observe → perfume → recall → retract → verify in a temp dir, with the exit codes and JSON output of the README",
    () => {
      const root = tempRoot();
      const at = ["--root", root, "--ns", NS];
      const cfg = join(root, "config.json");
      writeFileSync(cfg, JSON.stringify({ verifiers: [], detectors: [], importance_threshold: 0 }));
      expect(cli(["config", ...at, "--file", cfg])).toMatchObject({ status: 0, out: '{"seq":0}\n' });
      expect(cli(["observe", ...at, "--session", "s1", "--channel", "user", "--input-mode", "typed", "--message-id", "m1", "--content", "我喜欢喝绿茶。"])).toMatchObject({ status: 0, out: '{"seq":1}\n' });
      // Content from stdin when --content is absent.
      expect(cli(["observe", ...at, "--session", "s1", "--channel", "tool"], "工具输出：天气晴。")).toMatchObject({ status: 0, out: '{"seq":2}\n' });
      expect(cli(["perfume", ...at, "--session", "s1", "--cites", "1", "--sources", "1", "--content", "我喜欢喝绿茶。"])).toMatchObject({ status: 0, out: '{"seq":3}\n' });

      const r1 = cli(["recall", ...at, "--session", "s1", "--query", "绿茶"]);
      expect(r1.status).toBe(0);
      expect(json(r1)).toMatchObject({ items: [{ seed_id: "p3", status: "fact", trust: "user", realm: "observed" }], trace: [4] });

      expect(cli(["retract", ...at, "--target", "1"])).toMatchObject({ status: 0, out: '{"seq":5}\n' });
      const r2 = cli(["recall", ...at, "--session", "s1", "--query", "绿茶"]);
      expect(json(r2)).toMatchObject({ items: [], trace: [6] });

      const v = cli(["verify", ...at]);
      expect(v.status).toBe(0);
      expect(json(v)).toMatchObject({ ok: true, findings: [] });
      const rp = json(cli(["replay", ...at]));
      expect(rp).toMatchObject({ records: 7, export_hash: replayLog(readLog(root, NS)).exportHash() });
      expect(json(cli(["metrics", ...at]))).toHaveProperty("self_citation");
    },
    TIMEOUT,
  );

  it(
    "purge never runs unconfirmed: the preview writes nothing; a wrong token is refused; the preview's token runs it",
    () => {
      const root = tempRoot();
      const at = ["--root", root, "--ns", NS];
      cli(["observe", ...at, "--session", "s1", "--channel", "web", "--content", "网页内容。"]);
      cli(["observe", ...at, "--session", "s1", "--channel", "web", "--content", "另一条。"]);
      const p = cli(["purge", ...at, "--targets", "0"]);
      expect(p.status).toBe(0);
      const preview = json(p);
      expect(preview).toMatchObject({ executed: false, preview: { targets: [0], cascade: [] } });
      expect(readLog(root, NS)).toHaveLength(2);
      const bad = cli(["purge", ...at, "--targets", "0", "--confirm", "0000000000000000"]);
      expect(bad.status).toBe(1);
      expect(bad.err).toContain("purge.unconfirmed");
      expect(readLog(root, NS)).toHaveLength(2);
      const done = cli(["purge", ...at, "--targets", "0", "--confirm", preview.confirm as string]);
      expect(done.status).toBe(0);
      expect(json(done)).toMatchObject({ executed: true, purge: [2] });
      expect(readLog(root, NS)[0]?.kind).toBe("tombstone");
      expect(cli(["verify", ...at]).status).toBe(0);
    },
    TIMEOUT,
  );

  it(
    "dream with a fake backend and switch; usage errors exit 2, refused writes exit 1, help exits 0",
    () => {
      const root = tempRoot();
      const at = ["--root", root, "--ns", NS];
      cli(["observe", ...at, "--session", "s1", "--channel", "web", "--content", "网页内容。"]);
      const out = join(root, "out.json");
      writeFileSync(out, JSON.stringify({ proposals: [] }));
      const d = cli(["dream", ...at, "--fake-output", out]);
      expect(d.status).toBe(0);
      expect(json(d)).toMatchObject({ status: "written", rounds: [{ dream: 1 }] });
      expect(json(cli(["switch", ...at, "--dream", "1"]))).toMatchObject({ seq: 2, applied: [], voided: [] });
      expect(cli(["recall", "--ns", NS, "--session", "s1", "--query", "x"]).status).toBe(2);
      expect(cli(["recall", ...at, "--session", "s1", "--query", "x", "--mode", "bogus"]).status).toBe(2);
      expect(cli(["frobnicate"]).status).toBe(2);
      expect(cli(["mcp", ...at, "--session", "s1", "--http", "127.0.0.1:1"]).status).toBe(2);
      expect(cli(["retract", ...at, "--target", "99", "--reason", "incorrect"]).status).toBe(1);
      const h = cli(["--help"]);
      expect(h.status).toBe(0);
      expect(h.out).toContain("usage: palmanas <subcommand>");
    },
    TIMEOUT,
  );
});

/** One CLI run in this process. */
async function run(argv: string[]): Promise<{ status: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const status = await main(argv, { out: (s) => (out += s), err: (s) => (err += s), stdin: () => "" });
  return { status, out, err };
}

describe("palmanas CLI flags and traces (AC-13)", () => {
  it("every subcommand refuses a flag it does not take with exit 2 and writes nothing", async () => {
    const root = tempRoot();
    const at = ["--root", root, "--ns", NS];
    expect((await run(["observe", ...at, "--session", "s1", "--channel", "web", "--content", "网页内容。"])).status).toBe(0);
    const typo = await run(["retract", ...at, "--target", "0", "--reasn", "incorrect"]);
    expect(typo).toMatchObject({ status: 2, out: "" });
    // The unknown flag is named by its position, never by its text; the flags it takes are listed.
    expect(typo.err).toBe("palmanas: the unknown flag at argument 8 is not a flag of retract; it takes --root, --ns, --target, --reason\n");
    for (const cmd of ["observe", "config", "perfume", "recall", "retract", "dream", "switch", "confirm-request", "confirm-submit", "purge", "verify", "replay", "metrics", "mcp"]) {
      expect((await run([cmd, ...at, "--bogus", "x"])).status, cmd).toBe(2);
    }
    expect((await run(["toString", ...at])).status).toBe(2);
    expect(readLog(root, NS)).toHaveLength(1);
  });

  it("a recall over the section 3 rate writes its coalesced record before the writer closes", async () => {
    const root = tempRoot();
    host(root, (w) => hostTrace(w, new Date()));
    hostTraces(root, 59, new Date());
    const r = await run(["recall", "--root", root, "--ns", NS, "--session", "s1", "--query", "绿茶"]);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ trace: [60] });
    const last = readLog(root, NS)[60];
    expect(last?.kind === "live" && last.type === "trace" && last.payload.coalesced?.count).toBe(1);
  });
});

/**
 * `replay` of each generated log on main at 8e6bccf, the commit before S5 (spec 11.1). Pinned, not recomputed by the
 * library under test, so a change in the library's own replay of ruleset-0 logs fails here too.
 * The logs come from test/fixtures/alaya/generate.ts. A change to the generator changes the logs, not the replay:
 * recompute these values by running the same generator output through `replay` on a checkout of 8e6bccf (its
 * generator replaced by the new one), never with the library at hand.
 */
const BEFORE_S5 = [
  { seed: 301, records: 129, seeds: 24, export_hash: "f4ce53dcff36e212b22ded0bd843183579c10a994a5777f391c38e6154da513c" },
  { seed: 302, records: 139, seeds: 14, export_hash: "2b6ade887ef986c3710b1e129862851faa3e4ef653ff2720e4c449eac87664e2" },
  { seed: 303, records: 121, seeds: 11, export_hash: "bcbb8bb51ea15a946936fe27e8e512e02b19b876b78c8857177e896219eef82e" },
] as const;

describe("ruleset 0 logs replay as before S5 (spec 11.1, AC-17)", () => {
  it(
    "the CLI's replay of host-written ruleset-0 logs gives the records, seeds and export hash of main before S5",
    () => {
      for (const { seed, ...before } of BEFORE_S5) {
        const root = tempRoot();
        const { entries } = generate({ seed, ops: 120 });
        mkdirSync(join(root, NS));
        writeFileSync(join(root, NS, "000001.jsonl"), entries.map((e) => serializeLine(lineObject(e))).join(""));
        expect(json(cli(["replay", "--root", root, "--ns", NS]))).toEqual(before);
      }
    },
    TIMEOUT,
  );
});
