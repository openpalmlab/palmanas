// Shared part of the HTTP dream and verifier backends: configuration checks, the API key
// from a host-named environment variable, one POST with a timeout and a
// response size limit, usage and cost. No retry: a failed call throws
// DreamBackendError, which runDream turns into DreamError("backend.failed")
// with nothing written; backing off is the host's decision.
//
// The key is read from process.env at each call. It is sent only in the
// provider's auth header, never logged, never put in an error message (every
// message is also scrubbed of it), and never reaches the dream record.
import type { DreamBackend, DreamInput } from "../backend.js";
import { PROMPT_VERSION, SYSTEM_PROMPT, userMessage } from "./prompt.js";

export interface HttpBackendConfig {
  /** API base URL: https, or http only to localhost / 127.0.0.1 / [::1]. No credentials, query or fragment. Any other host needs `allowExternal`. */
  baseUrl: string;
  /**
   * The host's consent to send log content (memory text, the names of third parties) to a base URL whose host is
   * not localhost, 127.0.0.1 or [::1]. Without `true` such a config is refused when the backend is built, before
   * any request. Not needed for those three hosts.
   */
  allowExternal?: boolean;
  /** The provider's model name, sent in the request. */
  model: string;
  /** Name of the environment variable holding the API key (e.g. `DREAM_API_KEY`). The key itself is never a parameter. */
  apiKeyEnv: string;
  /** Price per million tokens, in the host's currency. */
  price: { inputPerMTok: number; outputPerMTok: number };
  /** Whole-call timeout in milliseconds (connect, response and body), 1..3600000. */
  timeoutMs: number;
  /** Output token limit sent with the request, 1..1000000. Output cut at this limit fails the call. */
  maxTokens: number;
  /** Dream model id (`name@n`) for the dream record. Default `<provider>.<model>@<PROMPT_VERSION>` when that fits. */
  id?: string;
  /** fetch to use (tests inject a fake); default the global fetch. */
  fetch?: typeof fetch;
}

/** Usage of one call that got a response with usage, and its cost at the configured prices. */
export interface DreamCallUsage {
  /** Dream model id of the backend. */
  model: string;
  outcome: "ok" | "truncated" | "refusal";
  input_tokens: number;
  output_tokens: number;
  /** (input_tokens * inputPerMTok + output_tokens * outputPerMTok) / 1e6. */
  cost: number;
}

export type DreamBackendFailure =
  /** The key's environment variable is unset, empty or not a header-safe value. */
  | "config"
  /** fetch rejected (DNS, connection, TLS, redirect refused, ...). */
  | "network"
  /** No complete response within `timeoutMs`. */
  | "timeout"
  /** Non-2xx status. */
  | "http"
  /** The response body is over MAX_RESPONSE_BYTES. */
  | "response_too_large"
  /** The response is not the provider's JSON shape, or ended for an unexpected reason. */
  | "response"
  /** A verifier input over its `maxInputBytes`: nothing was sent (verifier backends only). */
  | "input_too_large"
  /** The model's output was cut at `maxTokens`. */
  | "truncated"
  /** The model or the provider refused. */
  | "refusal";

/** A backend call that failed; runDream reports it as DreamError("backend.failed") with this as `cause`. */
export class DreamBackendError extends Error {
  constructor(
    readonly reason: DreamBackendFailure,
    message: string,
    readonly details: { status?: number; providerError?: string; retryAfterSeconds?: number; usage?: DreamCallUsage } = {},
  ) {
    super(`${reason}: ${message}`);
    this.name = "DreamBackendError";
  }
}

const FAILURES: ReadonlySet<string> = new Set<DreamBackendFailure>(["config", "network", "timeout", "http", "response_too_large", "response", "input_too_large", "truncated", "refusal"]);

/** The failure reason of a DreamBackendError, checked against the fixed list; undefined for anything else. */
export function failureOf(e: unknown): DreamBackendFailure | undefined {
  try {
    if (!(e instanceof DreamBackendError)) return undefined;
    const r: unknown = e.reason;
    return typeof r === "string" && FAILURES.has(r) ? (r as DreamBackendFailure) : undefined;
  } catch {
    return undefined; // a thrown value whose prototype or fields throw (a proxy, a getter)
  }
}

/**
 * A description of a failed call built only from fixed text: the reason, an integer status and a provider code
 * that is a short safe token. Never the error's message, which a backend or its client library may have filled
 * with the request or response body (memory text).
 */
export function failureSummary(e: unknown): string {
  const reason = failureOf(e);
  if (reason === undefined) return "the call threw";
  try {
    const d: unknown = (e as DreamBackendError).details;
    if (!isObj(d)) return reason;
    const status = typeof d.status === "number" && Number.isInteger(d.status) && d.status >= 100 && d.status <= 999 ? ` status ${d.status}` : "";
    const code = typeof d.providerError === "string" && SAFE_CODE.test(d.providerError) ? ` (${d.providerError})` : "";
    return `${reason}${status}${code}`;
  } catch {
    return reason;
  }
}

/** Largest response body read, in bytes (256 proposals of 8192 code points, JSON-escaped twice, fit). */
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const FN_ID = /^[a-z0-9][a-z0-9._-]{0,63}@[0-9]{1,9}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const KEY = /^[\x21-\x7e]{1,4096}$/;
const SAFE_CODE = /^[A-Za-z0-9_.-]{1,64}$/;
const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);
const FIELDS = new Set(["baseUrl", "model", "apiKeyEnv", "price", "timeoutMs", "maxTokens", "id", "fetch", "allowExternal"]);

/** Whether a base URL's host is this machine (localhost, 127.0.0.1, [::1]): only those need no `allowExternal`. False for anything that is not a URL. */
export function isLocalBaseUrl(baseUrl: string): boolean {
  try {
    return LOCAL.has(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const intIn = (v: unknown, lo: number, hi: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= lo && v <= hi;
const price = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** What a config is checked against: dream backends and verifier backends differ in these only. */
export interface ConfigRules {
  /** Fields the config may have. */
  fields: ReadonlySet<string>;
  /** Upper bound of `maxTokens`. */
  maxTokens: number;
  /** The id when the config gives none. */
  defaultId: (provider: string, model: string) => string;
  /** What the id is, for the error message. */
  idName: string;
}

const DREAM_CONFIG: ConfigRules = { fields: FIELDS, maxTokens: 1_000_000, defaultId: (provider, model) => `${provider}.${model}@${PROMPT_VERSION}`, idName: "dream model id" };

/** Throws TypeError naming the field only: a value given by mistake (a key, say) is never echoed. */
export function checkConfig(provider: string, c: HttpBackendConfig, rules: ConfigRules = DREAM_CONFIG): { url: URL; id: string } {
  if (!isObj(c)) throw new TypeError("config must be an object");
  // The unknown key itself is not shown, not even in part: a key pasted as a field name would end up in host logs.
  for (const k of Object.keys(c)) if (!rules.fields.has(k)) throw new TypeError(`unknown config field (the key is not shown); the fields are ${[...rules.fields].join(", ")}; the API key is read from the environment variable named by apiKeyEnv`);
  if (typeof c.apiKeyEnv !== "string" || !ENV_NAME.test(c.apiKeyEnv)) throw new TypeError("apiKeyEnv must be an environment variable name (A-Z, 0-9, _), not a key");
  if (typeof c.model !== "string" || c.model.length < 1 || c.model.length > 256 || !KEY.test(c.model)) throw new TypeError("model must be 1..256 visible ASCII characters");
  let url: URL;
  try {
    url = new URL(typeof c.baseUrl === "string" ? c.baseUrl : "");
  } catch {
    throw new TypeError("baseUrl is not a URL");
  }
  const local = LOCAL.has(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new TypeError("baseUrl must be https (http only to localhost)");
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") throw new TypeError("baseUrl must not carry credentials, a query or a fragment");
  if (c.allowExternal !== undefined && typeof c.allowExternal !== "boolean") throw new TypeError("allowExternal must be true or false");
  // Data leaves the machine only with the host's consent: refused here, so the backend is never built and nothing is sent.
  if (!local && c.allowExternal !== true) throw new TypeError("baseUrl is not on this machine (localhost, 127.0.0.1 or [::1]): sending log content to it needs the host's consent, allowExternal: true in the config (CLI: --allow-external-llm)");
  if (!isObj(c.price) || !price(c.price.inputPerMTok) || !price(c.price.outputPerMTok) || Object.keys(c.price).length !== 2) throw new TypeError("price must be { inputPerMTok, outputPerMTok }, finite and >= 0");
  if (!intIn(c.timeoutMs, 1, 3_600_000)) throw new TypeError("timeoutMs must be an integer 1..3600000");
  if (!intIn(c.maxTokens, 1, rules.maxTokens)) throw new TypeError(`maxTokens must be an integer 1..${rules.maxTokens}`);
  if (c.fetch !== undefined && typeof c.fetch !== "function") throw new TypeError("fetch must be a function");
  const id = c.id ?? rules.defaultId(provider, c.model);
  if (!FN_ID.test(id)) throw new TypeError(c.id === undefined ? `model name does not fit a ${rules.idName} (lower-case a-z0-9._-, up to 64 with the provider); pass id as name@n` : "id must be name@n (lower-case a-z0-9._-)");
  return { url, id };
}

/** What a provider adapter makes of a 2xx response body. */
export interface ProviderResult {
  input_tokens: number;
  output_tokens: number;
  outcome: "ok" | "truncated" | "refusal";
  /** Model text (outcome ok). */
  text: string;
  /** Short, safe description of a non-ok outcome. */
  why?: string;
}

/** A provider's wire format; see anthropic.ts and openai.ts. */
export interface ProviderAdapter {
  /** Name used in the default model id. */
  readonly provider: string;
  /** Path appended to the base URL. */
  readonly path: string;
  headers(key: string): Record<string, string>;
  body(model: string, maxTokens: number, system: string, user: string): unknown;
  /** Read a parsed 2xx body; throw DreamBackendError("response") when it is not the expected shape. */
  read(json: unknown): ProviderResult;
  /** A short machine code from a non-2xx body, if it has one (e.g. `rate_limit_error`). */
  errorCode(json: unknown): unknown;
}

export const tokens = (v: unknown, what: string): number => {
  if (!count(v)) throw new DreamBackendError("response", `${what} is not a token count`);
  return v;
};

/** The API key from the environment variable named `env`, read now; throws DreamBackendError("config") naming only the variable. */
export function readKey(env: string): string {
  const key = process.env[env];
  if (key === undefined || key === "") throw new DreamBackendError("config", `environment variable ${env} is not set`);
  if (!KEY.test(key)) throw new DreamBackendError("config", `environment variable ${env} does not hold a header-safe key`);
  return key;
}

/** What one request needs: the provider, the full URL, the backend's id (for usage) and its checked config. */
export interface Endpoint {
  adapter: ProviderAdapter;
  url: string;
  id: string;
  cfg: HttpBackendConfig;
}

/** The endpoint of a checked config; the config is copied, so later changes to it have no effect. */
export function endpoint(adapter: ProviderAdapter, config: HttpBackendConfig, rules?: ConfigRules): Endpoint {
  const { url, id } = checkConfig(adapter.provider, config, rules);
  return { adapter, url: url.href.replace(/\/+$/, "") + adapter.path, id, cfg: { ...config, price: { ...config.price } } };
}

/**
 * One POST with the timeout and the response size limit, no retry. Returns the adapter's reading of a 2xx body
 * and the call's usage at the configured prices; throws DreamBackendError otherwise. A response body is never echoed.
 */
export async function postOnce(ep: Endpoint, key: string, system: string, user: string): Promise<{ result: ProviderResult; usage: DreamCallUsage }> {
  const { adapter: a, cfg } = ep;
  const body = JSON.stringify(a.body(cfg.model, cfg.maxTokens, system, user));
  const doFetch = cfg.fetch ?? fetch;
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, cfg.timeoutMs);
  let status: number;
  let text: string;
  let retryAfter: string | null;
  try {
    let res: Response;
    try {
      // redirect "error": a redirect could carry the key header to another origin.
      res = await doFetch(ep.url, { method: "POST", headers: { "content-type": "application/json", ...a.headers(key) }, body, signal: ac.signal, redirect: "error" });
    } catch (e) {
      if (timedOut) throw new DreamBackendError("timeout", `no response within ${cfg.timeoutMs} ms`);
      throw new DreamBackendError("network", networkMessage("fetch failed", e));
    }
    status = res.status;
    retryAfter = res.headers.get("retry-after");
    text = await readCapped(res, ac, () => timedOut, cfg.timeoutMs);
  } finally {
    clearTimeout(timer);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  if (status < 200 || status > 299) {
    const code = a.errorCode(json);
    const providerError = typeof code === "string" && SAFE_CODE.test(code) ? code : undefined;
    const details: DreamBackendError["details"] = { status };
    if (providerError !== undefined) details.providerError = providerError;
    if (retryAfter !== null && /^[0-9]{1,6}$/.test(retryAfter.trim())) details.retryAfterSeconds = Number(retryAfter.trim());
    throw new DreamBackendError("http", `status ${status}${providerError ? ` (${providerError})` : ""}`, details);
  }
  if (json === undefined) throw new DreamBackendError("response", "body is not JSON");
  const r = a.read(json);
  const { inputPerMTok, outputPerMTok } = cfg.price;
  const usage: DreamCallUsage = { model: ep.id, outcome: r.outcome, input_tokens: r.input_tokens, output_tokens: r.output_tokens, cost: (r.input_tokens * inputPerMTok + r.output_tokens * outputPerMTok) / 1e6 };
  return { result: r, usage };
}

/**
 * A DreamBackend over one provider adapter. `usage` gets one entry per call
 * that returned usage (failed calls with usage included: a truncated or
 * refused answer is still billed), for the host's accounting; the dream record
 * gets only the model id.
 */
export class HttpDreamBackend implements DreamBackend {
  readonly model: string;
  readonly usage: DreamCallUsage[] = [];
  private readonly ep: Endpoint;

  constructor(adapter: ProviderAdapter, config: HttpBackendConfig) {
    this.ep = endpoint(adapter, config);
    this.model = this.ep.id;
  }

  async propose(input: DreamInput): Promise<unknown> {
    const key = readKey(this.ep.cfg.apiKeyEnv);
    const user = userMessage(input); // before the key is in play: its errors cannot carry it
    try {
      return await this.call(key, user);
    } catch (e) {
      throw scrub(e, key);
    }
  }

  private async call(key: string, user: string): Promise<unknown> {
    const { result: r, usage } = await postOnce(this.ep, key, SYSTEM_PROMPT, user);
    this.usage.push(usage);
    if (r.outcome === "truncated") throw new DreamBackendError("truncated", `output stopped at the limit of ${this.ep.cfg.maxTokens} tokens`, { usage });
    if (r.outcome === "refusal") throw new DreamBackendError("refusal", r.why ?? "the model refused", { usage });
    // No lenient repair: text that is not exactly one JSON value goes to parseOutput as a string and fails output.schema.
    try {
      return JSON.parse(r.text) as unknown;
    } catch {
      return r.text;
    }
  }
}

async function readCapped(res: Response, ac: AbortController, timedOut: () => boolean, ms: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let n = 0;
  try {
    if (res.body !== null) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        n += value.byteLength;
        if (n > MAX_RESPONSE_BYTES) {
          ac.abort();
          throw new DreamBackendError("response_too_large", `body over ${MAX_RESPONSE_BYTES} bytes`);
        }
        chunks.push(value);
      }
    }
  } catch (e) {
    if (e instanceof DreamBackendError) throw e;
    if (timedOut()) throw new DreamBackendError("timeout", `no complete response within ${ms} ms`);
    throw new DreamBackendError("network", networkMessage("reading the body failed", e));
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new DreamBackendError("response", "body is not UTF-8");
  }
}

/**
 * A network failure's message: fixed text plus the error's name and its cause's code when each is a short safe
 * token (`fetch failed (TypeError, ECONNREFUSED)`). Never the error's own message: an injected fetch may put the
 * request body (memory text) there, and hosts log errors.
 */
function networkMessage(what: string, e: unknown): string {
  const safe = (v: unknown): v is string => typeof v === "string" && SAFE_CODE.test(v);
  let tokens: string[] = [];
  try {
    const name = e instanceof Error ? e.name : undefined;
    const code: unknown = e instanceof Error && e.cause !== null && typeof e.cause === "object" ? (e.cause as { code?: unknown }).code : undefined;
    tokens = [name, code].filter(safe);
  } catch {
    tokens = [];
  }
  return tokens.length === 0 ? what : `${what} (${tokens.join(", ")})`;
}

/**
 * Remove the key from everything that leaves the backend: the message is
 * redacted, and every string in `details` that contains the key is dropped (a
 * provider can echo the key, say as its error code, and a partly redacted
 * code would mean nothing). Strings this backend builds never hold the key;
 * provider-supplied ones (`providerError`) can.
 */
export function scrub(e: unknown, key: string): unknown {
  const clean = (s: string) => s.split(key).join("[redacted]");
  if (!(e instanceof DreamBackendError)) return new DreamBackendError("network", clean(e instanceof Error ? e.message : String(e)));
  const d = e.details;
  const leaks = e.message.includes(key) || (d.providerError?.includes(key) ?? false) || (d.usage?.model.includes(key) ?? false);
  if (!leaks) return e;
  const details: DreamBackendError["details"] = {};
  if (d.status !== undefined) details.status = d.status;
  if (d.providerError !== undefined && !d.providerError.includes(key)) details.providerError = d.providerError;
  if (d.retryAfterSeconds !== undefined) details.retryAfterSeconds = d.retryAfterSeconds;
  if (d.usage !== undefined && !d.usage.model.includes(key)) details.usage = d.usage;
  return new DreamBackendError(e.reason, clean(e.message).replace(/^[a-z_]+: /, ""), details);
}
