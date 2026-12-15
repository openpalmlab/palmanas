// A dream or verifier backend whose base URL is not on this machine needs the host's consent (`allowExternal`,
// CLI `--allow-external-llm`, acceptance `--allow-external-llm`): without it the backend is refused when it is
// built, and not one request is made. localhost, 127.0.0.1 and [::1] need no consent. Every fetch here is a fake
// (an injected function or a stubbed global) and the key is a fake value set for the test only. Synthetic data only.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { OptionsError, parseOptions } from "../eval/acceptance/options.js";
import { main } from "../src/cli/main.js";
import { AnthropicDreamBackend, AnthropicVerifierBackend, OpenAICompatDreamBackend, OpenAICompatVerifierBackend } from "../src/dream/backends/index.js";
import type { DreamInput, RelevanceInput } from "../src/dream/index.js";
import { tempRoot } from "./fixtures/log/helpers.js";

const ENV = "PALMANAS_TEST_CONSENT_KEY";
// Built at run time so no key-shaped literal sits in the source.
const FAKE_KEY = ["fake", "consent", "key", "for", "tests", "0001"].join("-");
const NS = "demo";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const anthropicOk = { type: "message", content: [{ type: "text", text: '{"label":"relevant"}' }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } };
const openaiOk = { choices: [{ index: 0, message: { role: "assistant", content: '{"label":"relevant"}' }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } };

/** A fake fetch that counts its calls and answers with `body`. */
function counting(body: unknown): { fetch: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const f = (async (url: string | URL | Request) => {
    calls.push(String(url));
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch: f, calls };
}

const dreamInput: DreamInput = { ns: NS, range: { from_seq: 0, to_seq: 0 }, records: [], seeds: [] };
const relevanceInput: RelevanceInput = { proposal: { op: "create", kind: "naming", content: "x" }, quotes: [{ seq: 1, content: "x" }] } as unknown as RelevanceInput;

interface Kind {
  name: string;
  ok: unknown;
  /** Build the backend with `over` on top of a complete config, then make one call. */
  run(over: Record<string, unknown>, f: typeof fetch): Promise<unknown>;
}

const common = (f: typeof fetch) => ({ model: "test-model-1", apiKeyEnv: ENV, price: { inputPerMTok: 1, outputPerMTok: 1 }, timeoutMs: 5000, fetch: f });
const KINDS: Kind[] = [
  { name: "anthropic dream", ok: anthropicOk, run: (over, f) => new AnthropicDreamBackend({ baseUrl: "", ...common(f), maxTokens: 100, ...over }).propose(dreamInput) },
  { name: "openai-compat dream", ok: openaiOk, run: (over, f) => new OpenAICompatDreamBackend({ baseUrl: "", ...common(f), maxTokens: 100, ...over }).propose(dreamInput) },
  { name: "anthropic verifier", ok: anthropicOk, run: (over, f) => new AnthropicVerifierBackend({ baseUrl: "", ...common(f), ...over }).relevance(relevanceInput) },
  { name: "openai-compat verifier", ok: openaiOk, run: (over, f) => new OpenAICompatVerifierBackend({ baseUrl: "", ...common(f), ...over }).relevance(relevanceInput) },
];

/** What run() threw, or undefined. */
async function thrown(p: () => Promise<unknown>): Promise<unknown> {
  try {
    await p();
    return undefined;
  } catch (e) {
    return e;
  }
}

describe.each(KINDS)("$name: a base URL off this machine needs allowExternal", (k) => {
  it("without consent: refused before any request, the message says why and never holds the key", async () => {
    vi.stubEnv(ENV, FAKE_KEY);
    // The key is also in the URL's path, so a message that echoed the URL would show it.
    for (const over of [{ baseUrl: `https://api.example.test/${FAKE_KEY}` }, { baseUrl: "https://api.example.test/v1", allowExternal: false }]) {
      const f = counting(k.ok);
      const e = await thrown(() => k.run(over, f.fetch));
      expect(e).toBeInstanceOf(TypeError);
      expect((e as Error).message).toMatch(/not on this machine .*allowExternal: true/);
      expect((e as Error).message).not.toContain(FAKE_KEY);
      expect(f.calls).toEqual([]);
    }
  });

  it("hosts that only look local still need consent", async () => {
    vi.stubEnv(ENV, FAKE_KEY);
    for (const baseUrl of ["https://127.0.0.2", "https://0.0.0.0", "https://localhost.example.test", "https://[::ffff:127.0.0.1]", "https://[::2]"]) {
      const f = counting(k.ok);
      expect(await thrown(() => k.run({ baseUrl }, f.fetch)), baseUrl).toBeInstanceOf(TypeError);
      expect(f.calls, baseUrl).toEqual([]);
    }
  });

  it("allowExternal must be a boolean", async () => {
    const f = counting(k.ok);
    for (const allowExternal of ["true", 1, null]) {
      const e = await thrown(() => k.run({ baseUrl: "https://api.example.test", allowExternal }, f.fetch));
      expect((e as Error).message).toBe("allowExternal must be true or false");
    }
    expect(f.calls).toEqual([]);
  });

  it("with consent: the call is made", async () => {
    vi.stubEnv(ENV, FAKE_KEY);
    const f = counting(k.ok);
    await k.run({ baseUrl: "https://api.example.test/v1", allowExternal: true }, f.fetch).catch(() => undefined);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatch(/^https:\/\/api\.example\.test\/v1\//);
  });

  it("localhost, 127.0.0.1 and [::1] need no consent (http or https)", async () => {
    vi.stubEnv(ENV, FAKE_KEY);
    for (const baseUrl of ["http://localhost:8080", "http://127.0.0.1:11434/v1", "http://[::1]:9", "https://localhost", "https://127.0.0.1", "https://[::1]"]) {
      const f = counting(k.ok);
      await k.run({ baseUrl }, f.fetch).catch(() => undefined);
      expect(f.calls, baseUrl).toHaveLength(1);
    }
  });
});

describe("palmanas dream --allow-external-llm", () => {
  async function run(argv: string[]): Promise<{ status: number; out: string; err: string }> {
    let out = "";
    let err = "";
    const status = await main(argv, { out: (s) => (out += s), err: (s) => (err += s), stdin: () => "" });
    return { status, out, err };
  }

  function setup(): { at: string[]; backend: string; verifier: string; fake: string } {
    const root = tempRoot();
    const at = ["--root", root, "--ns", NS];
    const external = { baseUrl: "https://api.example.test/v1", model: "test-model-1", apiKeyEnv: ENV, price: { inputPerMTok: 0, outputPerMTok: 0 } };
    const backend = join(root, "backend.json");
    writeFileSync(backend, JSON.stringify({ provider: "openai-compat", ...external, timeoutMs: 5000, maxTokens: 100 }));
    const verifier = join(root, "verifier.json");
    writeFileSync(verifier, JSON.stringify({ provider: "anthropic", ...external }));
    const fake = join(root, "fake.json");
    writeFileSync(fake, JSON.stringify({ proposals: [] }));
    return { at, backend, verifier, fake };
  }

  it("without the flag: exit 2, the reason named, the key nowhere, no request; with it the backend is called", async () => {
    vi.stubEnv(ENV, FAKE_KEY);
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: '{"proposals":[]}' }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    const s = setup();
    expect((await run(["observe", ...s.at, "--session", "s1", "--channel", "user", "--input-mode", "typed", "--message-id", "m1", "--content", "我喜欢喝绿茶"])).status).toBe(0);

    for (const args of [
      ["--backend-config", s.backend],
      ["--fake-output", s.fake, "--verifier-config", s.verifier],
    ]) {
      const r = await run(["dream", ...s.at, ...args]);
      expect(r.status, args[0]).toBe(2);
      expect(r.out).toBe("");
      expect(r.err).toMatch(/^palmanas: --(backend|verifier)-config: baseUrl is not on this machine \(localhost, 127\.0\.0\.1 or \[::1\]\): sending log content to it needs the host's consent, allowExternal: true in the config \(CLI: --allow-external-llm\)\n$/);
      expect(r.err).not.toContain(FAKE_KEY);
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // The backend first: a dream run consumes its range, and a later one would have nothing to send.
    const d = await run(["dream", ...s.at, "--backend-config", s.backend, "--allow-external-llm"]);
    expect(d.status, d.err).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String((fetchSpy.mock.calls[0] as unknown[])[0])).toBe("https://api.example.test/v1/chat/completions");
    const v = await run(["dream", ...s.at, "--fake-output", s.fake, "--verifier-config", s.verifier, "--allow-external-llm"]);
    expect(v.status, v.err).toBe(0);
  });

  it("allowExternal: true in the config file is consent too", async () => {
    vi.stubEnv(ENV, FAKE_KEY);
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 500 }));
    vi.stubGlobal("fetch", fetchSpy);
    const s = setup();
    writeFileSync(s.verifier, JSON.stringify({ provider: "anthropic", baseUrl: "https://api.example.test", allowExternal: true, model: "test-model-1", apiKeyEnv: ENV, price: { inputPerMTok: 0, outputPerMTok: 0 } }));
    expect((await run(["observe", ...s.at, "--session", "s1", "--channel", "user", "--input-mode", "typed", "--message-id", "m1", "--content", "我喜欢喝绿茶"])).status).toBe(0);
    const r = await run(["dream", ...s.at, "--fake-output", s.fake, "--verifier-config", s.verifier]);
    expect(r.status, r.err).toBe(0);
  });
});

describe("acceptance harness --allow-external-llm", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  const out = () => {
    const d = mkdtempSync(join(tmpdir(), "palmanas-consent-"));
    dirs.push(d);
    return join(d, "out");
  };
  const argv = (baseUrl: string) => ["--base-url", baseUrl, "--model", "m", "--key-env", ENV, "--price-in", "1", "--price-out", "1", "--max-usd", "1", "--stage", "smoke", "--out", out()];
  const noFile = () => {
    throw new Error("no config file in this test");
  };

  it("a base URL off this machine is refused at option parsing without the flag, accepted with it", () => {
    expect(() => parseOptions(argv("https://gateway.example.test/v1"), noFile)).toThrow(OptionsError);
    expect(() => parseOptions(argv("https://gateway.example.test/v1"), noFile)).toThrow(/--allow-external-llm/);
    expect(parseOptions([...argv("https://gateway.example.test/v1"), "--allow-external-llm"], noFile).allowExternalLlm).toBe(true);
    expect(parseOptions(argv("http://127.0.0.1:9/v1"), noFile).allowExternalLlm).toBe(false);
  });

  it("the flag can come from the config file", () => {
    const o = parseOptions([...argv("https://gateway.example.test/v1"), "--config", "c.json"], () => ({ "allow-external-llm": true }));
    expect(o.allowExternalLlm).toBe(true);
    expect(() => parseOptions([...argv("https://gateway.example.test/v1"), "--config", "c.json"], () => ({ "allow-external-llm": false }))).toThrow(/--allow-external-llm/);
  });
});
