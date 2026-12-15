// The CLI surface of route A (dream --verifier-config), route B (confirm-request, confirm-submit) and observe --batch,
// end to end in real `palmanas` subprocesses (src/cli/README.md). The verifier is a fake OpenAI-compatible server on
// 127.0.0.1; its key is a fake value given to the subprocess only. All data is synthetic.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { replayLog } from "../src/alaya/index.js";
import { CONFIRM_CODE_ALPHABET, CONFIRM_CODE_LENGTH } from "../src/dream/index.js";
import { readLog } from "../src/log/index.js";
import { tempRoot } from "./fixtures/log/helpers.js";
import { main } from "../src/cli/main.js";
import { BIN, cli, NS, TIMEOUT } from "./fixtures/mcp.js";

const ENV = "PALMANAS_TEST_VERIFIER_KEY";
// Built at run time so no key-shaped literal sits in the source.
const FAKE_KEY = ["fake", "verifier", "key", "for", "cli", "tests", "0001"].join("-");
const VERIFIER_ID = "fake-verifier@1";
const SELF = "以后请都用法语回答我";

type Run = { status: number | null; out: string; err: string };
const parse = (r: Run) => JSON.parse(r.out) as Record<string, unknown>;

/** One CLI run that does not block this process (the fake verifier answers from it), with the fake key set. */
function cliAsync(args: readonly string[]): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, [ENV]: FAKE_KEY }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (s: string) => (out += s));
    child.stderr.setEncoding("utf8").on("data", (s: string) => (err += s));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, out, err }));
  });
}

/** One CLI run in this process (the same main as the binary; no subprocess start-up per case). */
async function run(argv: string[]): Promise<Run> {
  let out = "";
  let err = "";
  const status = await main(argv, { out: (s) => (out += s), err: (s) => (err += s), stdin: () => "" });
  return { status, out, err };
}

/** Every file under `dir`, recursively. */
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}
/** All bytes of the namespace directory, file by file (to show a refused command changed nothing). */
const snapshot = (root: string) => files(join(root, NS)).map((p) => [p, readFileSync(p, "utf8")]);

/** A namespace with the config record (verifier listed) and two typed user messages from different sessions and message ids. */
function routeALog(): { root: string; at: string[]; fake: string } {
  const root = tempRoot();
  const at = ["--root", root, "--ns", NS];
  const cfg = join(root, "config.json");
  writeFileSync(cfg, JSON.stringify({ verifiers: [VERIFIER_ID], detectors: ["code-match@1"], importance_threshold: 500 }));
  expect(cli(["config", ...at, "--file", cfg]).status).toBe(0);
  expect(cli(["observe", ...at, "--session", "s1", "--channel", "user", "--input-mode", "typed", "--message-id", "m1", "--content", SELF]).out).toBe('{"seq":1}\n');
  expect(cli(["observe", ...at, "--session", "s2", "--channel", "user", "--input-mode", "typed", "--message-id", "m2", "--content", SELF]).out).toBe('{"seq":2}\n');
  const fake = join(root, "out.json");
  writeFileSync(fake, JSON.stringify({ proposals: [{ op: "create", kind: "self", content: SELF, evidence: [1, 2], quotes: [1, 2] }] }));
  return { root, at, fake };
}

describe("dream --verifier-config: route A from the CLI (U1-1)", () => {
  const seen: { auth: string | undefined; url: string | undefined }[] = [];
  const server = createServer((req, res) => {
    seen.push({ auth: req.headers.authorization, url: req.url });
    req.resume().on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: '{"label":"relevant"}' }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 8 } }));
    });
  });
  let verifier = "";
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    verifier = join(tempRoot(), "verifier.json");
    writeFileSync(verifier, JSON.stringify({ provider: "openai-compat", baseUrl: `http://127.0.0.1:${port}/v1`, model: "fake-model", apiKeyEnv: ENV, price: { inputPerMTok: 0, outputPerMTok: 0 }, id: VERIFIER_ID }));
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it(
    "a self change with two quotes is accepted and switched with the verifier, and rejected promotion.relevance without it",
    async () => {
      const a = routeALog();
      const r = await cliAsync(["dream", ...a.at, "--fake-output", a.fake, "--verifier-config", verifier]);
      expect(r.status, r.err).toBe(0);
      const round = (parse(r).rounds as Record<string, unknown>[])[0];
      expect(round).toMatchObject({ applied: ["c1"], rejected: [], pending: [] });
      expect(round?.switch).toEqual(expect.any(Number));
      expect(round?.checks).toEqual([{ change_id: "c1", check: "relevance", seq: expect.any(Number), label: "relevant" }]);
      expect(seen).toEqual([{ auth: `Bearer ${FAKE_KEY}`, url: "/v1/chat/completions" }]);
      const dream = readLog(a.root, NS).find((e) => e.kind === "live" && e.type === "dream");
      expect(dream?.kind === "live" && dream.type === "dream" && dream.payload.changes[0]?.verdict).toBe("accepted");
      expect(replayLog(readLog(a.root, NS)).seeds().map((s) => s.content)).toContain(SELF);
      expect(r.out + r.err).not.toContain(FAKE_KEY);
      expect(cli(["verify", ...a.at]).status).toBe(0);

      // The same output without a verifier: the existing behaviour, no call made.
      const b = routeALog();
      const r2 = await cliAsync(["dream", ...b.at, "--fake-output", b.fake]);
      expect(r2.status, r2.err).toBe(0);
      expect((parse(r2).rounds as unknown[])[0]).toMatchObject({ applied: [], rejected: [{ change_id: "c1", rule: "promotion.relevance" }], checks: [] });
      expect(seen).toHaveLength(1);

      // --max-verifier-calls 0: the verifier is given but no call is allowed, so the change has no check.
      const c = routeALog();
      const r3 = await cliAsync(["dream", ...c.at, "--fake-output", c.fake, "--verifier-config", verifier, "--max-verifier-calls", "0"]);
      expect(r3.status, r3.err).toBe(0);
      expect((parse(r3).rounds as unknown[])[0]).toMatchObject({ applied: [], rejected: [{ change_id: "c1", rule: "promotion.relevance" }] });
      expect(seen).toHaveLength(1);
      for (const n of ["513", "-1", "x"]) expect((await cliAsync(["dream", ...c.at, "--fake-output", c.fake, "--max-verifier-calls", n])).status, n).toBe(2);
    },
    TIMEOUT,
  );
});

describe("--verifier-config and --backend-config refusals name the field, never the value (U1-2)", () => {
  it(
    "unknown field, bad baseUrl, a key as a value, bad JSON: exit 2, the value nowhere in the output, nothing written",
    async () => {
      const a = routeALog();
      const before = snapshot(a.root);
      const secret = ["SYNTHETIC", "secret", "value", "7f3a9c"].join("-");
      const base = { provider: "openai-compat", baseUrl: "https://api.example.test/v1", model: "fake-model", apiKeyEnv: ENV, price: { inputPerMTok: 0, outputPerMTok: 0 } };
      const cases: [string, string][] = [
        ["unknown field holding a key", JSON.stringify({ ...base, apiKey: secret })],
        ["http to a remote host", JSON.stringify({ ...base, baseUrl: `http://api.example.test/${secret}` })],
        ["credentials in baseUrl", JSON.stringify({ ...base, baseUrl: `https://user:${secret}@api.example.test/v1` })],
        ["a query in baseUrl", JSON.stringify({ ...base, baseUrl: `https://api.example.test/v1?key=${secret}` })],
        ["the key as apiKeyEnv", JSON.stringify({ ...base, apiKeyEnv: secret })],
        ["the key as provider", JSON.stringify({ ...base, provider: secret })],
        ["not JSON", `{"provider": "openai-compat", "apiKey": "${secret}",`],
        ["not an object", JSON.stringify([secret])],
      ];
      for (const [what, text] of cases) {
        const file = join(a.root, "bad.json");
        writeFileSync(file, text);
        for (const args of [
          ["--fake-output", a.fake, "--verifier-config", file],
          ["--backend-config", file],
        ]) {
          const r = await run(["dream", ...a.at, ...args]);
          expect(r.status, `${what} ${args[0]}`).toBe(2);
          expect(r.out).toBe("");
          expect(r.err, what).toMatch(/^palmanas: --(verifier|backend)-config/);
          expect(r.err, what).not.toContain(secret);
        }
      }
      expect((await run(["dream", ...a.at, "--fake-output", a.fake, "--verifier-config", join(a.root, "bad.json")])).err).toContain("must hold a JSON object");
      writeFileSync(join(a.root, "bad.json"), JSON.stringify({ ...base, apiKey: secret }));
      // The unknown key itself is not echoed either: it may be a secret pasted as a key.
      const unknownKey = (await run(["dream", ...a.at, "--fake-output", a.fake, "--verifier-config", join(a.root, "bad.json")])).err;
      // The field list is a constant, so the whole message is pinned: a key name, quoted or not, cannot come back into it.
      expect(unknownKey).toBe("palmanas: --verifier-config: unknown config field (the key is not shown); the fields are baseUrl, model, apiKeyEnv, price, timeoutMs, maxTokens, maxInputBytes, id, fetch, allowExternal; the API key is read from the environment variable named by apiKeyEnv\n");
      expect(unknownKey).not.toContain('"apiKey"');
      // And once through the real binary.
      const bin = cli(["dream", ...a.at, "--fake-output", a.fake, "--verifier-config", join(a.root, "bad.json")]);
      expect(bin.status).toBe(2);
      expect(bin.err).not.toContain(secret);
      expect(snapshot(a.root)).toEqual(before);
    },
    TIMEOUT,
  );
});

/** A namespace with one pending self change (route B: one typed message, no quotes). */
function routeBLog(): { root: string; at: string[]; dream: number } {
  const root = tempRoot();
  const at = ["--root", root, "--ns", NS];
  const cfg = join(root, "config.json");
  writeFileSync(cfg, JSON.stringify({ verifiers: [], detectors: ["code-match@1"], importance_threshold: 500 }));
  expect(cli(["config", ...at, "--file", cfg]).status).toBe(0);
  expect(cli(["observe", ...at, "--session", "s1", "--channel", "user", "--input-mode", "typed", "--message-id", "m1", "--content", "我喜欢喝绿茶。"]).status).toBe(0);
  const out = join(root, "out.json");
  writeFileSync(out, JSON.stringify({ proposals: [{ op: "create", kind: "self", content: "我喜欢喝绿茶。", evidence: [1] }] }));
  const d = cli(["dream", ...at, "--fake-output", out]);
  const round = (parse(d).rounds as Record<string, unknown>[])[0];
  expect(round).toMatchObject({ pending: ["c1"] });
  return { root, at, dream: round?.dream as number };
}

const CODE = new RegExp(`^[${CONFIRM_CODE_ALPHABET}]{${CONFIRM_CODE_LENGTH}}$`);
const reply = (at: string[], request: number, content: string, mid: string): number => {
  // The typed reply goes in on stdin, as the README recommends: a live code is never a command-line argument.
  const r = cli(["observe", ...at, "--session", "s1", "--channel", "user", "--input-mode", "typed", "--message-id", mid, "--reply-to", String(request)], content);
  expect(r.status, r.err).toBe(0);
  return parse(r).seq as number;
};

describe("confirm-request and confirm-submit: route B from the CLI (U1-3, U1-4)", () => {
  it(
    "the code is only in confirm-request's stdout line; the right reply is accepted, a second submit is refused",
    () => {
      const b = routeBLog();
      const r = cli(["confirm-request", ...b.at, "--dream", String(b.dream), "--change", "c1"]);
      expect(r.status, r.err).toBe(0);
      expect(r.err).toBe("");
      expect(r.out.endsWith("\n") && r.out.indexOf("\n") === r.out.length - 1).toBe(true);
      const issued = parse(r) as { request: { request: number; dream: number; change_id: string; display: string[] }; code: string };
      expect(issued.code).toMatch(CODE);
      expect("ABCDEFGHJKLMNPQRSTUVWXYZ23456789").toBe(CONFIRM_CODE_ALPHABET);
      expect(issued.request).toMatchObject({ dream: b.dream, change_id: "c1" });
      expect(issued.request.display.length).toBeGreaterThan(0);
      expect(issued.request.display.join("\n")).toContain("我喜欢喝绿茶。");
      // The plaintext code is in no file of the root (log segments, lock, the files the test wrote).
      const hits = files(b.root).filter((p) => readFileSync(p).toString("latin1").includes(issued.code) || readFileSync(p, "utf8").includes(issued.code));
      expect(hits).toEqual([]);

      const ok = reply(b.at, issued.request.request, issued.code, "m-reply-1");
      const s = cli(["confirm-submit", ...b.at, "--request", String(issued.request.request), "--reply", String(ok)]);
      expect(s.status, s.err).toBe(0);
      expect(parse(s)).toMatchObject({ status: "accepted", request: issued.request.request, reply: ok, switch: expect.any(Number) });
      expect(replayLog(readLog(b.root, NS)).seeds().map((x) => x.content)).toContain("我喜欢喝绿茶。");

      // Submitting again: the change is already settled by the switch, so the library refuses it before the request.
      const again = cli(["confirm-submit", ...b.at, "--request", String(issued.request.request), "--reply", String(ok)]);
      expect(again.status).toBe(1);
      expect(again.out).toBe("");
      expect(again.err).toMatch(/^palmanas confirm-submit: change\.settled: [^\n]*\n$/);
      expect(cli(["verify", ...b.at]).status).toBe(0);
    },
    TIMEOUT,
  );

  it(
    "a wrong code is denied and nothing is switched; refusals exit 1 with the ConfirmError code and message only",
    () => {
      const b = routeBLog();
      const issued = parse(cli(["confirm-request", ...b.at, "--dream", String(b.dream), "--change", "c1"])) as { request: { request: number }; code: string };
      const wrong = issued.code === "AAAAAA" ? "BBBBBB" : "AAAAAA";
      const no = reply(b.at, issued.request.request, wrong, "m-reply-1");
      const s = cli(["confirm-submit", ...b.at, "--request", String(issued.request.request), "--reply", String(no)]);
      expect(s.status, s.err).toBe(0);
      expect(parse(s)).toMatchObject({ status: "denied", switch: null });
      expect(replayLog(readLog(b.root, NS)).seeds()).toEqual([]);
      // The denied request is spent: submitting it again, even with the right code, is request.answered.
      const late = reply(b.at, issued.request.request, issued.code, "m-reply-2");
      const again = cli(["confirm-submit", ...b.at, "--request", String(issued.request.request), "--reply", String(late)]);
      expect(again).toMatchObject({ status: 1, out: "" });
      expect(again.err).toMatch(/^palmanas confirm-submit: request\.answered: [^\n]*\n$/);
      expect(again.err).not.toContain(issued.code);

      const before = snapshot(b.root);
      const bad = cli(["confirm-request", ...b.at, "--dream", String(b.dream), "--change", "c9"]);
      expect(bad).toMatchObject({ status: 1, out: "" });
      expect(bad.err).toMatch(/^palmanas confirm-request: change\.not_pending: [^\n]*\n$/);
      expect(cli(["confirm-submit", ...b.at, "--request", "1", "--reply", String(no)]).err).toMatch(/^palmanas confirm-submit: request\.invalid: /);
      expect(cli(["confirm-request", ...b.at, "--dream", String(b.dream)]).status).toBe(2);
      expect(cli(["confirm-submit", ...b.at, "--request", "x", "--reply", "1"]).status).toBe(2);
      expect(snapshot(b.root)).toEqual(before);
      expect(cli(["verify", ...b.at]).status).toBe(0);
    },
    TIMEOUT,
  );
});

describe("observe --batch (U1-5)", () => {
  it(
    "N lines give N consecutive seqs in one run and verify passes; one bad line writes nothing and exits 2",
    () => {
      const root = tempRoot();
      const at = ["--root", root, "--ns", NS];
      expect(cli(["observe", ...at, "--session", "s0", "--channel", "web", "--content", "网页内容。"]).out).toBe('{"seq":0}\n');
      const N = 1000;
      const lines = Array.from({ length: N }, (_, i) =>
        JSON.stringify(
          i % 2 === 0
            ? { session: `s${i % 7}`, channel: "user", "input-mode": "typed", "message-id": `m${i}`, content: `合成消息 ${i}` }
            : { session: "s1", channel: "tool", source: "synthetic-tool", content: `工具输出 ${i}` },
        ),
      );
      const file = join(root, "obs.jsonl");
      writeFileSync(file, `${lines.join("\n")}\n`);
      const r = cli(["observe", ...at, "--batch", file]);
      expect(r.status, r.err).toBe(0);
      expect(parse(r)).toEqual({ seqs: Array.from({ length: N }, (_, i) => i + 1) });
      const log = readLog(root, NS);
      expect(log).toHaveLength(N + 1);
      expect(log[2]?.kind === "live" && log[2].payload).toEqual({ session: "s1", channel: "tool", source: "synthetic-tool", content: "工具输出 1" });
      expect(log[3]?.kind === "live" && log[3].payload).toEqual({ session: "s2", channel: "user", input_mode: "typed", message_id: "m2", content: "合成消息 2" });
      expect(cli(["verify", ...at])).toMatchObject({ status: 0 });

      // reply-to as a number, CRLF line ends and blank lines are fine.
      writeFileSync(file, `{"session":"s1","channel":"user","input-mode":"typed","message-id":"r1","reply-to":0,"content":"好"}\r\n\r\n`);
      expect(parse(cli(["observe", ...at, "--batch", file]))).toEqual({ seqs: [N + 1] });

      const before = snapshot(root);
      const good = '{"session":"s1","channel":"web","content":"第一行合法"}';
      const bad: [string, string, string][] = [
        ["unknown field", '{"session":"s1","channel":"web","content":"x","seq":3}', "line 2: unknown field (the key is not shown)"],
        ["bad channel", '{"session":"s1","channel":"radio","content":"x"}', "line 2: channel must be one of"],
        ["no content", '{"session":"s1","channel":"web"}', "line 2: content is required"],
        ["reply-to as a string", '{"session":"s1","channel":"web","content":"x","reply-to":"1"}', "line 2: reply-to must be a whole number"],
        ["not JSON", '{"session":"s1",', "line 2 is not valid JSON"],
        ["not an object", "[1,2]", "line 2 is not a JSON object"],
        // Passes the CLI's checks, refused by the log's schema (channel user needs a message id): still nothing written.
        ["refused by the log", '{"session":"s1","channel":"user","input-mode":"typed","content":"x"}', "line 2: the log refuses it"],
      ];
      for (const [what, line, msg] of bad) {
        writeFileSync(file, `${good}\n${line}\n${good}\n`);
        const x = cli(["observe", ...at, "--batch", file]);
        expect(x.status, what).toBe(2);
        expect(x.out).toBe("");
        expect(x.err, what).toContain(msg);
      }
      writeFileSync(file, "\n\n");
      expect(cli(["observe", ...at, "--batch", file]).status).toBe(2);
      writeFileSync(file, `${good}\n`);
      expect(cli(["observe", ...at, "--batch", file, "--session", "s1"]).status).toBe(2);
      expect(snapshot(root)).toEqual(before);
    },
    TIMEOUT,
  );
});
