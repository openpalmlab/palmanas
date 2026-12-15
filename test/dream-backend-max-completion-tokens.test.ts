// The OpenAI-compatible backends' optional `max_completion_tokens` mode: the dream backend and the verifier send
// the output limit as `max_tokens` by default and as `max_completion_tokens` (only) when the config asks; any other
// value is refused without echoing it. Offline: injected fetch, fake key set for the test only. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenAICompatDreamBackend, OpenAICompatVerifierBackend, PROMPT_VERSION } from "../src/dream/backends/index.js";
import type { MaxTokensParam } from "../src/dream/backends/index.js";

const ENV = "PALMANAS_TEST_MCT_KEY";
const FAKE_KEY = ["fake", "mct", "key", "0001"].join("-");

function fakeFetch(text: string): { fetch: typeof fetch; bodies: Record<string, unknown>[] } {
  const bodies: Record<string, unknown>[] = [];
  const f = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const reply = { choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } };
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch: f, bodies };
}

const base = { baseUrl: "https://gateway.example.test/v1", allowExternal: true, model: "test-model-1", apiKeyEnv: ENV, price: { inputPerMTok: 1, outputPerMTok: 2 } };
const input = { ns: "demo", range: { from_seq: 0, to_seq: 0 }, records: [], seeds: [] };

beforeEach(() => vi.stubEnv(ENV, FAKE_KEY));
afterEach(() => vi.unstubAllEnvs());

describe("OpenAI-compatible max_completion_tokens mode", () => {
  const cases: { param: MaxTokensParam | undefined; sent: string; absent: string }[] = [
    { param: undefined, sent: "max_tokens", absent: "max_completion_tokens" },
    { param: "max_tokens", sent: "max_tokens", absent: "max_completion_tokens" },
    { param: "max_completion_tokens", sent: "max_completion_tokens", absent: "max_tokens" },
  ];

  it.each(cases)("dream backend with maxTokensParam $param sends only $sent", async ({ param, sent, absent }) => {
    const f = fakeFetch('{"proposals":[]}');
    const b = new OpenAICompatDreamBackend({ ...base, timeoutMs: 5000, maxTokens: 1234, fetch: f.fetch, ...(param === undefined ? {} : { maxTokensParam: param }) });
    expect(await b.propose(input)).toEqual({ proposals: [] });
    expect(f.bodies[0]?.[sent]).toBe(1234);
    expect(f.bodies[0]).not.toHaveProperty(absent);
    // The mode is not part of the id: records written either way name the same model.
    expect(b.model).toBe(`openai-compat.test-model-1@${PROMPT_VERSION}`);
    expect(b.usage).toHaveLength(1);
  });

  it.each(cases)("verifier with maxTokensParam $param sends only $sent", async ({ param, sent, absent }) => {
    const f = fakeFetch('{"label":"relevant"}');
    const v = new OpenAICompatVerifierBackend({ ...base, maxTokens: 512, fetch: f.fetch, ...(param === undefined ? {} : { maxTokensParam: param }) });
    expect(await v.relevance({ proposal: { op: "create" }, quotes: [{ seq: 1, content: "I like green tea." }] })).toEqual({ label: "relevant" });
    expect(f.bodies[0]?.[sent]).toBe(512);
    expect(f.bodies[0]).not.toHaveProperty(absent);
    expect(v.id).toBe("openai-compat.test-model-1.verify@6");
  });

  it("refuses any other value without echoing it, for both backends", () => {
    const bad = "sk-looks-like-a-key";
    for (const make of [
      () => new OpenAICompatDreamBackend({ ...base, timeoutMs: 5000, maxTokens: 10, maxTokensParam: bad as MaxTokensParam }),
      () => new OpenAICompatVerifierBackend({ ...base, maxTokensParam: "max_output_tokens" as MaxTokensParam }),
    ]) {
      let err: unknown;
      try {
        make();
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(TypeError);
      expect((err as Error).message).toBe("maxTokensParam must be max_tokens or max_completion_tokens");
    }
  });

  it("the other config checks still apply after the option is split off", () => {
    expect(() => new OpenAICompatDreamBackend({ ...base, timeoutMs: 5000, maxTokens: 10, maxTokensParam: "max_completion_tokens", apiKey: "x" } as never)).toThrow(/unknown config field \(the key is not shown\)/);
    expect(() => new OpenAICompatVerifierBackend({ ...base, maxTokens: 5000, maxTokensParam: "max_completion_tokens" })).toThrow(/maxTokens must be an integer 1\.\.4096/);
  });
});
