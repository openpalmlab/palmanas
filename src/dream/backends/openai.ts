// OpenAI-compatible chat completions backend (POST <baseUrl>/chat/completions;
// the base URL usually ends in /v1), over Node's built-in fetch. The key goes
// only in the `Authorization: Bearer` header. Sends `max_tokens`, which
// compatible gateways accept, or `max_completion_tokens` instead when the config
// asks for it (`maxTokensParam`; some reasoning models accept only that one);
// usage must be in the response (calls without it fail, since the host could
// not account for them).
import { DreamBackendError, HttpDreamBackend, tokens } from "./http.js";
import type { HttpBackendConfig, ProviderAdapter, ProviderResult } from "./http.js";

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** The request field that carries the output token limit (`maxTokens`). */
export type MaxTokensParam = "max_tokens" | "max_completion_tokens";
const PARAMS: ReadonlySet<string> = new Set<MaxTokensParam>(["max_tokens", "max_completion_tokens"]);

/** The OpenAI-compatible wire format, sending the output token limit in `param`. */
export const openaiAdapter = (param: MaxTokensParam): ProviderAdapter => ({
  provider: "openai-compat",
  path: "/chat/completions",
  headers: (key) => ({ authorization: `Bearer ${key}` }),
  body: (model, maxTokens, system, user) => ({
    model,
    [param]: maxTokens,
    n: 1,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
  }),
  read(json): ProviderResult {
    if (!isObj(json) || !Array.isArray(json.choices) || json.choices.length !== 1) throw new DreamBackendError("response", "not a chat completion with one choice");
    if (!isObj(json.usage)) throw new DreamBackendError("response", "usage missing");
    const input_tokens = tokens(json.usage.prompt_tokens, "usage.prompt_tokens");
    const output_tokens = tokens(json.usage.completion_tokens, "usage.completion_tokens");
    const base = { input_tokens, output_tokens, text: "" };
    const c: unknown = json.choices[0];
    if (!isObj(c) || !isObj(c.message)) throw new DreamBackendError("response", "choice without message");
    const m = c.message;
    const finish = c.finish_reason;
    if (finish === "length") return { ...base, outcome: "truncated" };
    if (finish === "content_filter") return { ...base, outcome: "refusal", why: "finish_reason content_filter" };
    if (typeof m.refusal === "string" && m.refusal !== "") return { ...base, outcome: "refusal", why: "message.refusal" };
    if (finish !== "stop") throw new DreamBackendError("response", `unexpected finish_reason ${typeof finish === "string" && /^[a-z_]{1,32}$/.test(finish) ? finish : "(invalid)"}`);
    if (typeof m.content !== "string") throw new DreamBackendError("response", "message content is not text");
    return { ...base, outcome: "ok", text: m.content };
  },
  errorCode(json) {
    if (!isObj(json) || !isObj(json.error)) return undefined;
    return typeof json.error.code === "string" ? json.error.code : json.error.type;
  },
});

/** The default adapter: `max_tokens`. */
export const openai: ProviderAdapter = openaiAdapter("max_tokens");

/** OpenAI-compatible options on top of a backend's config. */
export interface OpenAICompatOptions {
  /** Request field for the output token limit: `max_tokens` (default) or `max_completion_tokens`. The value is `maxTokens` either way. */
  maxTokensParam?: MaxTokensParam;
}

/**
 * Split `maxTokensParam` off a config: the adapter it selects, and the config without it (the shared checks
 * refuse unknown fields). A config that is not an object is passed on unchanged, for those checks to refuse.
 */
export function splitOpenAIConfig<C extends object>(config: C & OpenAICompatOptions): { adapter: ProviderAdapter; rest: C } {
  if (config === null || typeof config !== "object" || Array.isArray(config) || !Object.hasOwn(config, "maxTokensParam")) return { adapter: openai, rest: config };
  const { maxTokensParam, ...rest } = config;
  if (typeof maxTokensParam !== "string" || !PARAMS.has(maxTokensParam)) throw new TypeError("maxTokensParam must be max_tokens or max_completion_tokens");
  return { adapter: openaiAdapter(maxTokensParam), rest: rest as C };
}

/** Dream backend for an OpenAI-compatible chat completions endpoint. Default model id: `openai-compat.<model>@<PROMPT_VERSION>`. */
export class OpenAICompatDreamBackend extends HttpDreamBackend {
  constructor(config: HttpBackendConfig & OpenAICompatOptions) {
    const { adapter, rest } = splitOpenAIConfig(config);
    super(adapter, rest);
  }
}
