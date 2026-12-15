// `observe --batch` input errors and the CLI's refusal messages: every bad line is named
// by its 1-based physical line, a UTF-8 byte order mark is accepted, and no message echoes text the CLI does not
// know (an unknown key, flag, subcommand or stray argument), which may be a secret pasted in the wrong place.
// All data is synthetic; the key-like strings are made up and match no real key format's checksum. They are built
// with join() and held in variables whose names avoid gitleaks' generic-api-key keywords (key, secret, token, auth,
// api...): renamed to such a word, the high-entropy piece would trip the full-history scan again.
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli/main.js";
import { readLog } from "../src/log/index.js";
import { tempRoot } from "./fixtures/log/helpers.js";

const NS = "demo";
/** Key-like text: every 6-character piece of it must stay out of the output. */
const PASTED = ["sk", "SYNTHETIC", "pasted", "Q7w2Lp9Zx4Rv8Tn1"].join("-");
const pieces = (s: string): string[] => Array.from({ length: s.length - 5 }, (_, i) => s.slice(i, i + 6));

async function run(argv: string[]): Promise<{ status: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const status = await main(argv, { out: (s) => (out += s), err: (s) => (err += s), stdin: () => "" });
  return { status, out, err };
}

const noEcho = (text: string): void => {
  for (const p of pieces(PASTED)) expect(text).not.toContain(p);
};

const good = (n: number): string => JSON.stringify({ session: "s1", channel: "web", content: `合成网页内容 ${n}` });

describe("observe --batch: errors name the line, a BOM is accepted", () => {
  it("a file that starts with a UTF-8 BOM is read as if it had none", async () => {
    const root = tempRoot();
    const file = join(root, "obs.jsonl");
    writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`${good(1)}\r\n${good(2)}\r\n`, "utf8")]));
    const r = await run(["observe", "--root", root, "--ns", NS, "--batch", file]);
    expect(r.err).toBe("");
    expect([r.status, r.out]).toEqual([0, '{"seqs":[0,1]}\n']);
    expect(readLog(root, NS).map((e) => e.kind === "live" && e.payload)).toEqual([
      { session: "s1", channel: "web", content: "合成网页内容 1" },
      { session: "s1", channel: "web", content: "合成网页内容 2" },
    ]);
    // With a BOM, a bad first line is still named line 1, for what is wrong with it (not as invalid JSON).
    writeFileSync(file, `\uFEFF${JSON.stringify({ session: "s1", channel: "radio", content: "x" })}\n`);
    const bad = await run(["observe", "--root", root, "--ns", NS, "--batch", file]);
    expect([bad.status, bad.err]).toEqual([2, "palmanas: --batch line 1: channel must be one of user, tool, file, web, model\n"]);
  });

  it("a line the log's schema refuses is named by its physical line (blank lines counted) and nothing is written", async () => {
    const root = tempRoot();
    const file = join(root, "obs.jsonl");
    // channel user needs a message id: the CLI's own checks pass it, the log's schema does not.
    writeFileSync(file, `${good(1)}\n\n${good(2)}\n${JSON.stringify({ session: "s1", channel: "user", "input-mode": "typed", content: "x" })}\n${good(3)}\n`);
    const r = await run(["observe", "--root", root, "--ns", NS, "--batch", file]);
    expect(r.status).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toMatch(/^palmanas: --batch line 4: the log refuses it \(schema: [^\n]+\)\n$/);
    expect(readdirSync(root)).toEqual(["obs.jsonl"]);
  });

  it("an unknown key is reported by its line, never by its text", async () => {
    const root = tempRoot();
    const file = join(root, "obs.jsonl");
    writeFileSync(file, `${good(1)}\n${JSON.stringify({ session: "s1", channel: "web", content: "x", [PASTED]: "v" })}\n`);
    const r = await run(["observe", "--root", root, "--ns", NS, "--batch", file]);
    expect([r.status, r.err]).toEqual([2, "palmanas: --batch line 2: unknown field (the key is not shown); the fields are session, channel, input-mode, message-id, reply-to, source, occurred-at, content\n"]);
    noEcho(r.err);
  });
});

describe("usage errors never echo text the CLI does not know", () => {
  it("a stray argument, an unknown flag (with or without a value), an unknown subcommand", async () => {
    const root = tempRoot();
    const at = ["--root", root, "--ns", NS];
    const cases: [string[], string][] = [
      [["observe", ...at, PASTED], "palmanas: argument 6 is not a --flag (its text is not shown)\n"],
      [["observe", ...at, `--${PASTED}`, "v"], "palmanas: the unknown flag at argument 6 is not a flag of observe; it takes --root, --ns, --session, --channel, --input-mode, --message-id, --reply-to, --source, --occurred-at, --content, --batch\n"],
      [["observe", ...at, `--${PASTED}`], "palmanas: the unknown flag at argument 6 needs a value\n"],
      [[PASTED, ...at], "palmanas: unknown subcommand (its text is not shown); see palmanas --help\n"],
    ];
    for (const [argv, msg] of cases) {
      const r = await run(argv);
      expect([r.status, r.out, r.err]).toEqual([2, "", msg]);
      noEcho(r.err);
    }
    // A flag some subcommand takes is still named.
    expect((await run(["config", ...at, "--batch", "x"])).err).toBe("palmanas: --batch is not a flag of config; it takes --root, --ns, --file\n");
    expect((await run(["observe", ...at, "--session"])).err).toBe("palmanas: --session needs a value\n");
  });

  it("an unknown key in --backend-config: the library's partial echo is not passed on", async () => {
    const root = tempRoot();
    const file = join(root, "backend.json");
    writeFileSync(file, JSON.stringify({ provider: "openai-compat", baseUrl: "https://api.example.test/v1", model: "fake-model", apiKeyEnv: "PALMANAS_TEST_KEY", price: { inputPerMTok: 0, outputPerMTok: 0 }, [PASTED]: 1 }));
    const r = await run(["dream", "--root", root, "--ns", NS, "--backend-config", file]);
    expect(r.status).toBe(2);
    expect(r.err).toMatch(/^palmanas: --backend-config: unknown config field \(the key is not shown\); the fields are baseUrl, model, apiKeyEnv, [^\n]*\n$/);
    noEcho(r.err);
  });

  it("a JSON file that does not parse (config --file, dream --fake-output, metrics --contradictions): exit 1, json.invalid, none of its text", async () => {
    const root = tempRoot();
    const at = ["--root", root, "--ns", NS];
    const file = join(root, "broken.json");
    // The parser's own message would quote the text around the error, a pasted value included.
    writeFileSync(file, `{"verifiers": [], "note": "${PASTED}" "detectors": []}`);
    const cases: [string[], string][] = [
      [["config", ...at, "--file", file], "palmanas config: json.invalid: --file is not valid JSON\n"],
      [["dream", ...at, "--fake-output", file], "palmanas dream: json.invalid: --fake-output is not valid JSON\n"],
      [["metrics", ...at, "--contradictions", file], "palmanas metrics: json.invalid: --contradictions is not valid JSON\n"],
    ];
    for (const [argv, msg] of cases) {
      const r = await run(argv);
      expect([r.status, r.out, r.err]).toEqual([1, "", msg]);
      noEcho(r.err);
    }
  });
});
