// `palmanas dream --base-seeds` (src/cli/README.md, spec 11.12): a CLI host chooses which seeds are the dream's base
// seeds, so a model-trust seed left by an earlier batch does not pin every later batch's ceiling at `model` and close
// route A. The verifier is a fake OpenAI-compatible server on 127.0.0.1 with a fake key. All data is synthetic.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { replayLog } from "../src/alaya/index.js";
import { MAX_BASE_SEEDS } from "../src/dream/index.js";
import { readLog } from "../src/log/index.js";
import type { DreamPayload } from "../src/log/index.js";
import { main } from "../src/cli/main.js";
import { tempRoot } from "./fixtures/log/helpers.js";
import { cli, NS, TIMEOUT } from "./fixtures/mcp.js";

const ENV = "PALMANAS_TEST_BASE_SEEDS_VERIFIER_KEY";
// Built at run time so no key-shaped literal sits in the source.
const FAKE_KEY = ["fake", "verifier", "key", "for", "base", "seeds", "0001"].join("-");
const VERIFIER_ID = "fake-verifier@1";
const PLACE = "我住在海边。";
const SELF = "以后请都用法语回答我";

type Run = { status: number; out: string; err: string };

/** One CLI run in this process (the same main as the binary); the fake verifier answers from the same event loop. */
async function run(argv: string[]): Promise<Run> {
  let out = "";
  let err = "";
  const status = await main(argv, { out: (s) => (out += s), err: (s) => (err += s), stdin: () => "" });
  return { status, out, err };
}
const parse = (r: Run) => JSON.parse(r.out) as Record<string, unknown>;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}
/** All bytes of the namespace directory, file by file. */
const snapshot = (root: string) => files(join(root, NS)).map((p) => [p, readFileSync(p, "utf8")]);

const dreams = (root: string): DreamPayload[] => readLog(root, NS).flatMap((e) => (e.kind === "live" && e.type === "dream" ? [e.payload] : []));
const seeds = (root: string) => replayLog(readLog(root, NS)).seeds();

/**
 * A namespace whose first batch left two naming seeds, `b1.c1` (verbatim, user trust) and `b1.c2` (not verbatim,
 * model trust), followed by two typed user messages from different sessions and message ids, and a fake output that
 * proposes a self seed quoting both.
 */
async function priorBatchLog(port: number): Promise<{ root: string; at: string[]; fake: string; verifier: string }> {
  const root = tempRoot();
  const at = ["--root", root, "--ns", NS];
  const cfg = join(root, "config.json");
  writeFileSync(cfg, JSON.stringify({ verifiers: [VERIFIER_ID], detectors: ["code-match@1"], importance_threshold: 500 }));
  expect((await run(["config", ...at, "--file", cfg])).status).toBe(0);
  const place = parse(await run(["observe", ...at, "--session", "s0", "--channel", "user", "--input-mode", "typed", "--message-id", "m0", "--content", PLACE])).seq as number;
  const first = join(root, "first.json");
  writeFileSync(
    first,
    JSON.stringify({
      proposals: [
        { op: "create", kind: "naming", content: PLACE, evidence: [place] },
        { op: "create", kind: "naming", content: "住在海边的人", evidence: [place] },
      ],
    }),
  );
  const d = await run(["dream", ...at, "--fake-output", first]);
  expect(d.status, d.err).toBe(0);
  expect((parse(d).rounds as unknown[])[0]).toMatchObject({ applied: ["c1", "c2"] });
  const trust = Object.fromEntries(seeds(root).map((s) => [s.id, s.nature.trust]));
  expect(trust).toEqual({ "b1.c1": "user", "b1.c2": "model" });

  const q1 = parse(await run(["observe", ...at, "--session", "s1", "--channel", "user", "--input-mode", "typed", "--message-id", "m1", "--content", SELF])).seq as number;
  const q2 = parse(await run(["observe", ...at, "--session", "s2", "--channel", "user", "--input-mode", "typed", "--message-id", "m2", "--content", SELF])).seq as number;
  const fake = join(root, "out.json");
  writeFileSync(fake, JSON.stringify({ proposals: [{ op: "create", kind: "self", content: SELF, evidence: [q1, q2], quotes: [q1, q2] }] }));
  const verifier = join(root, "verifier.json");
  writeFileSync(verifier, JSON.stringify({ provider: "openai-compat", baseUrl: `http://127.0.0.1:${port}/v1`, model: "fake-model", apiKeyEnv: ENV, price: { inputPerMTok: 0, outputPerMTok: 0 }, id: VERIFIER_ID }));
  return { root, at, fake, verifier };
}

describe("dream --base-seeds", () => {
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    req.resume().on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: '{"label":"relevant"}' }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 8 } }));
    });
  });
  let port = 0;
  const env = process.env[ENV];
  beforeAll(async () => {
    process.env[ENV] = FAKE_KEY;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    if (env === undefined) Reflect.deleteProperty(process.env, ENV);
    else process.env[ENV] = env;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it(
    "U2-1: only the user-trust seed as base keeps the ceiling at user and route A accepts; without the flag the ceiling is model",
    async () => {
      const a = await priorBatchLog(port);
      const start = calls;
      const r = await run(["dream", ...a.at, "--fake-output", a.fake, "--verifier-config", a.verifier, "--base-seeds", "b1.c1"]);
      expect(r.status, r.err).toBe(0);
      expect((parse(r).rounds as unknown[])[0]).toMatchObject({ applied: ["c1"], rejected: [], pending: [], checks: [{ change_id: "c1", check: "relevance", label: "relevant" }] });
      const d = dreams(a.root)[1];
      expect(d?.ceiling).toBe("user");
      expect(d?.base_seeds).toEqual(["b1.c1"]);
      expect(d?.changes[0]?.verdict).toBe("accepted");
      expect(seeds(a.root).find((s) => s.content === SELF)?.nature.trust).toBe("user");
      expect(calls - start).toBe(1);
      expect(cli(["verify", ...a.at]).status).toBe(0);

      // The same run from a file of ids (`@<file>`), in this process like the run above.
      const f = await priorBatchLog(port);
      const list = join(f.root, "base.json");
      writeFileSync(list, JSON.stringify(["b1.c1"]));
      const viaFile = await run(["dream", ...f.at, "--fake-output", f.fake, "--verifier-config", f.verifier, "--base-seeds", `@${list}`]);
      expect(viaFile.status, viaFile.err).toBe(0);
      expect(dreams(f.root)[1]).toMatchObject({ ceiling: "user", base_seeds: ["b1.c1"] });
      expect(dreams(f.root)[1]?.changes[0]?.verdict).toBe("accepted");

      // Without --base-seeds (today's behaviour): every active seed is base, the model-trust one pins the ceiling at
      // model, the quotes are removed and the change waits for route B; no verifier call.
      const b = await priorBatchLog(port);
      const before = calls;
      const r2 = await run(["dream", ...b.at, "--fake-output", b.fake, "--verifier-config", b.verifier]);
      expect(r2.status, r2.err).toBe(0);
      expect((parse(r2).rounds as unknown[])[0]).toMatchObject({ applied: [], pending: ["c1"], checks: [] });
      const d2 = dreams(b.root)[1];
      expect(d2?.ceiling).toBe("model");
      expect(d2?.base_seeds).toEqual(["b1.c1", "b1.c2"]);
      expect(d2?.changes[0]?.verdict).not.toBe("accepted");
      expect(calls).toBe(before);
      expect(cli(["verify", ...b.at]).status).toBe(0);
    },
    TIMEOUT,
  );

  it(
    "U2-2: unknown, inactive, duplicate, too many ids and a bad file exit 2 and leave the log byte-identical",
    async () => {
      const a = await priorBatchLog(port);
      // Make b1.c2 inactive: a second batch invalidates it.
      const inv = join(a.root, "inv.json");
      writeFileSync(inv, JSON.stringify({ proposals: [{ op: "invalidate", target: "b1.c2", evidence: [1] }] }));
      const i = await run(["dream", ...a.at, "--fake-output", inv, "--base-seeds", "b1.c2", "--from", "1", "--to", "1"]);
      expect(i.status, i.err).toBe(0);
      expect(seeds(a.root).find((s) => s.id === "b1.c2")?.state).toBe("invalidated");
      const before = snapshot(a.root);

      const file = (name: string, text: string): string => {
        const p = join(a.root, name);
        writeFileSync(p, text);
        return p;
      };
      const secret = ["SYNTHETIC", "pasted", "value", "4c1e"].join("-");
      const tooMany = Array.from({ length: MAX_BASE_SEEDS + 1 }, (_, k) => `x${k}`);
      const cases: [string, string, RegExp][] = [
        ["unknown id", `b1.c1,${secret}`, /^palmanas: --base-seeds item 2 is not a seed of this namespace \(its text is not shown\)\n$/],
        ["space after a comma", "b1.c1, b1.c2", /^palmanas: --base-seeds item 2 is not a seed of this namespace \(its text is not shown\); it begins or ends with whitespace, and ids are not trimmed: write the list without spaces\n$/],
        ["inactive id", "b1.c1,b1.c2", /^palmanas: --base-seeds item 2 \(seed b1\.c2\) is not active \(invalidated\)\n$/],
        ["duplicate id", "b1.c1,b1.c1", /^palmanas: --base-seeds item 2 repeats item 1\n$/],
        ["empty item", "b1.c1,,b1.c1", /^palmanas: --base-seeds item 2 is empty\n$/],
        ["too many ids", tooMany.join(","), new RegExp(`^palmanas: --base-seeds has ${MAX_BASE_SEEDS + 1} ids; at most ${MAX_BASE_SEEDS}\\n$`)],
        ["too many ids in a file", `@${file("many.json", JSON.stringify(tooMany))}`, /^palmanas: --base-seeds has \d+ ids/],
        ["duplicate id in a file", `@${file("dup.json", JSON.stringify(["b1.c1", "b1.c1"]))}`, /^palmanas: --base-seeds item 2 repeats item 1\n$/],
        ["unreadable file", `@${join(a.root, "missing.json")}`, /^palmanas: --base-seeds file cannot be read\n$/],
        ["not JSON", `@${file("bad.json", `["b1.c1", "${secret}`)}`, /^palmanas: --base-seeds file is not valid JSON\n$/],
        ["not an array", `@${file("obj.json", JSON.stringify({ ids: [secret] }))}`, /^palmanas: --base-seeds file must hold a JSON array of seed ids\n$/],
        ["not strings", `@${file("num.json", JSON.stringify(["b1.c1", 7]))}`, /^palmanas: --base-seeds item 2 is not a non-empty string\n$/],
      ];
      for (const [what, value, msg] of cases) {
        const r = await run(["dream", ...a.at, "--fake-output", a.fake, "--verifier-config", a.verifier, "--base-seeds", value]);
        expect(r.status, what).toBe(2);
        expect(r.out, what).toBe("");
        expect(r.err, what).toMatch(msg);
        expect(r.err, what).not.toContain(secret);
      }
      // Once through the real binary.
      const bin = cli(["dream", ...a.at, "--fake-output", a.fake, "--base-seeds", `b1.c1,${secret}`]);
      expect(bin.status).toBe(2);
      expect(bin.err).not.toContain(secret);
      expect(snapshot(a.root)).toEqual(before);
    },
    TIMEOUT,
  );

  it(
    "U2-3: an empty list is no base seeds; combines with --from/--to",
    async () => {
      const a = await priorBatchLog(port);
      const r = await run(["dream", ...a.at, "--fake-output", a.fake, "--verifier-config", a.verifier, "--base-seeds", ""]);
      expect(r.status, r.err).toBe(0);
      const d = dreams(a.root)[1];
      expect(d?.base_seeds).toEqual([]);
      expect(d?.ceiling).toBe("user");
      expect(d?.changes[0]?.verdict).toBe("accepted");

      // An empty file list with an explicit range.
      const b = await priorBatchLog(port);
      const list = join(b.root, "none.json");
      writeFileSync(list, "[]");
      const log = readLog(b.root, NS);
      const last = log.length - 1;
      const r2 = await run(["dream", ...b.at, "--fake-output", b.fake, "--base-seeds", `@${list}`, "--from", String(last - 1), "--to", String(last)]);
      expect(r2.status, r2.err).toBe(0);
      expect(dreams(b.root)[1]).toMatchObject({ base_seeds: [], range: { from_seq: last - 1, to_seq: last }, ceiling: "user" });
      expect(cli(["verify", ...b.at]).status).toBe(0);
    },
    TIMEOUT,
  );
});
