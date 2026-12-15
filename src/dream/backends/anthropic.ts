// Anthropic Messages API backend (POST <baseUrl>/v1/messages), over Node's
// built-in fetch. The key goes only in the `x-api-key` header.
import { DreamBackendError, HttpDreamBackend, tokens } from "./http.js";
import type { HttpBackendConfig, ProviderAdapter, ProviderResult } from "./http.js";

export const ANTHROPIC_VERSION = "2023-06-01";

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const optTokens = (v: unknown, what: string): number => (v === undefined || v === null ? 0 : tokens(v, what));

export const anthropic: ProviderAdapter = {
  provider: "anthropic",
  path: "/v1/messages",
  headers: (key) => ({ "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION }),
  body: (model, maxTokens, system, user) => ({ model, max_tokens: maxTokens, system, messages: [{ role: "user", content: user }] }),
  read(json): ProviderResult {
    if (!isObj(json) || !Array.isArray(json.content) || !isObj(json.usage)) throw new DreamBackendError("response", "not a Messages response");
    const u = json.usage;
    // Cache writes and reads are counted as input at the input price (this backend sets no cache breakpoints).
    const input_tokens = tokens(u.input_tokens, "usage.input_tokens") + optTokens(u.cache_creation_input_tokens, "usage.cache_creation_input_tokens") + optTokens(u.cache_read_input_tokens, "usage.cache_read_input_tokens");
    const output_tokens = tokens(u.output_tokens, "usage.output_tokens");
    const base = { input_tokens, output_tokens, text: "" };
    const stop = json.stop_reason;
    if (stop === "max_tokens" || stop === "model_context_window_exceeded") return { ...base, outcome: "truncated" };
    if (stop === "refusal") {
      const d = json.stop_details;
      const cat = isObj(d) && typeof d.category === "string" && /^[a-z_]{1,32}$/.test(d.category) ? ` (${d.category})` : "";
      return { ...base, outcome: "refusal", why: `stop_reason refusal${cat}` };
    }
    if (stop !== "end_turn") throw new DreamBackendError("response", `unexpected stop_reason ${typeof stop === "string" && /^[a-z_]{1,32}$/.test(stop) ? stop : "(invalid)"}`);
    let text = "";
    for (const b of json.content) {
      if (!isObj(b)) throw new DreamBackendError("response", "content block is not an object");
      if (b.type === "text") {
        if (typeof b.text !== "string") throw new DreamBackendError("response", "text block without text");
        text += b.text;
      } else if (b.type !== "thinking" && b.type !== "redacted_thinking") {
        throw new DreamBackendError("response", "unexpected content block type");
      }
    }
    return { ...base, outcome: "ok", text };
  },
  errorCode: (json) => (isObj(json) && isObj(json.error) ? json.error.type : undefined),
};

/** Dream backend for the Anthropic Messages API. Default model id: `anthropic.<model>@<PROMPT_VERSION>`. */
export class AnthropicDreamBackend extends HttpDreamBackend {
  constructor(config: HttpBackendConfig) {
    super(anthropic, config);
  }
}
