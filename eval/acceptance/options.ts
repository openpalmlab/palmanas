// Options of the acceptance harness: `--name value` flags, optionally on top of a JSON config file (`--config`)
// whose keys are the flag names without the dashes. Flags win over the file. See ./README.md.
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isLocalBaseUrl } from "../../src/dream/backends/http.js";

export const STAGES = ["smoke", "main", "verifier-set", "all"] as const;
export type Stage = (typeof STAGES)[number];

export interface Options {
  baseUrl: string;
  model: string;
  verifierModel: string;
  keyEnv: string;
  priceIn: number;
  priceOut: number;
  verifierPriceIn: number;
  verifierPriceOut: number;
  maxUsd: number;
  stage: Stage;
  repeats: number;
  out: string;
  /** Send the output limit as max_completion_tokens instead of max_tokens (both backends). */
  maxCompletionTokens: boolean;
  maxTokens: number;
  timeoutMs: number;
  verifierMaxTokens: number;
  verifierTimeoutMs: number;
  maxVerifierCalls: number;
  /** Added to the request body as `reasoning_effort` when given. */
  reasoningEffort?: string;
  verifierReasoningEffort?: string;
  /** Use the built-in fake endpoint: no network, no cost. */
  dryRun: boolean;
  /** The operator's consent to send the corpus to a base URL that is not on this machine (`allowExternal` of both backends). */
  allowExternalLlm: boolean;
}

export class OptionsError extends Error {}

const BOOLEAN = new Set(["max-completion-tokens", "dry-run", "allow-external-llm"]);
const VALUED = new Set(["config", "base-url", "model", "verifier-model", "key-env", "price-in", "price-out", "verifier-price-in", "verifier-price-out", "max-usd", "stage", "repeats", "out", "max-tokens", "timeout-ms", "verifier-max-tokens", "verifier-timeout-ms", "max-verifier-calls", "reasoning-effort", "verifier-reasoning-effort"]);

/** The repository this harness lives in: results must stay outside it. */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export const num = (v: string, name: string, lo: number, hi: number, int = false): number => {
  const n = Number(v);
  if (v.trim() === "" || !Number.isFinite(n) || n < lo || n > hi || (int && !Number.isSafeInteger(n))) throw new OptionsError(`--${name} must be ${int ? "an integer" : "a number"} in ${lo}..${hi}`);
  return n;
};

/** The real path of `p`, or of its nearest existing ancestor joined with the rest (the directory may not exist yet). */
function realish(p: string): string {
  const abs = resolve(p);
  let head = abs;
  const tail: string[] = [];
  while (!existsSync(head)) {
    const up = dirname(head);
    if (up === head) break;
    tail.unshift(head.slice(up.length).replace(/^[\\/]+/, ""));
    head = up;
  }
  return resolve(realpathSync.native(head), ...tail);
}

/** The real path of `p`; refuses one inside `repo` (case-insensitively on Windows) with `refusal`. */
export function outsideRepo(p: string, refusal: string, repo: string = REPO_ROOT): string {
  const fold = (s: string) => (process.platform === "win32" ? s.toLowerCase() : s);
  const o = realish(p);
  const rel = relative(fold(realish(repo)), fold(o));
  const outside = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  if (!outside) throw new OptionsError(refusal);
  return o;
}

/** Refuses a results directory inside `repo` or one that is not empty. */
export function checkOut(out: string, repo: string = REPO_ROOT): string {
  const o = outsideRepo(out, "--out must be outside the repository: results are never written into it", repo);
  if (existsSync(o) && readdirSync(o).length > 0) throw new OptionsError("--out must be a new or empty directory");
  return o;
}

export function parseOptions(argv: readonly string[], readJson: (path: string) => unknown): Options {
  const m = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const name = a.startsWith("--") ? a.slice(2) : "";
    if (BOOLEAN.has(name)) m.set(name, "true");
    else if (VALUED.has(name)) {
      const v = argv[++i];
      if (v === undefined) throw new OptionsError(`--${name} needs a value`);
      if (m.has(name)) throw new OptionsError(`--${name} given more than once`);
      m.set(name, v);
    } else throw new OptionsError(`unknown argument ${JSON.stringify(a.slice(0, 40))}`);
  }
  const file = m.get("config");
  if (file !== undefined) {
    const cfg = readJson(file);
    if (cfg === null || typeof cfg !== "object" || Array.isArray(cfg)) throw new OptionsError("--config must hold a JSON object");
    for (const [k, v] of Object.entries(cfg)) {
      if (k === "config" || !(VALUED.has(k) || BOOLEAN.has(k))) throw new OptionsError(`unknown config key ${JSON.stringify(k.slice(0, 40))}`);
      if (BOOLEAN.has(k) ? typeof v !== "boolean" : typeof v !== "string" && typeof v !== "number") throw new OptionsError(`config key ${k} has the wrong type`);
      if (!m.has(k) && v !== false) m.set(k, String(v));
    }
  }
  const dryRun = m.get("dry-run") === "true";
  const need = (name: string, dry?: string): string => {
    const v = m.get(name) ?? (dryRun ? dry : undefined);
    if (v === undefined) throw new OptionsError(`--${name} is required`);
    return v;
  };
  const model = need("model", "dry-model");
  const keyEnv = need("key-env", "PALMANAS_ACCEPTANCE_DRY_KEY");
  if (!/^[A-Z_][A-Z0-9_]{0,127}$/.test(keyEnv)) throw new OptionsError("--key-env must be an environment variable name (A-Z, 0-9, _), not a key");
  // A zero price would make every worst case 0 and the cap meaningless: prices must be positive unless dry.
  const lo = dryRun ? 0 : 1e-9;
  const priceIn = num(need("price-in", "1"), "price-in", lo, 1e4);
  const priceOut = num(need("price-out", "1"), "price-out", lo, 1e4);
  const stage = need("stage", "all") as Stage;
  if (!STAGES.includes(stage)) throw new OptionsError(`--stage must be one of ${STAGES.join(", ")}`);
  const effort = (name: string): string | undefined => {
    const v = m.get(name);
    if (v !== undefined && !/^[a-z]{1,16}$/.test(v)) throw new OptionsError(`--${name} must be a lower-case word such as low, medium or high`);
    return v;
  };
  const o: Options = {
    baseUrl: need("base-url", "http://127.0.0.1:9/v1"),
    model,
    verifierModel: m.get("verifier-model") ?? model,
    keyEnv,
    priceIn,
    priceOut,
    verifierPriceIn: num(m.get("verifier-price-in") ?? String(priceIn), "verifier-price-in", lo, 1e4),
    verifierPriceOut: num(m.get("verifier-price-out") ?? String(priceOut), "verifier-price-out", lo, 1e4),
    // Required even for a dry run: there is no default cap.
    maxUsd: num(m.get("max-usd") ?? "", "max-usd", 0.000001, 1e4),
    stage,
    repeats: num(m.get("repeats") ?? "3", "repeats", 1, 10, true),
    out: checkOut(need("out")),
    maxCompletionTokens: m.get("max-completion-tokens") === "true",
    maxTokens: num(m.get("max-tokens") ?? "16000", "max-tokens", 1, 1_000_000, true),
    timeoutMs: num(m.get("timeout-ms") ?? "300000", "timeout-ms", 1, 3_600_000, true),
    verifierMaxTokens: num(m.get("verifier-max-tokens") ?? "256", "verifier-max-tokens", 1, 4096, true),
    verifierTimeoutMs: num(m.get("verifier-timeout-ms") ?? "60000", "verifier-timeout-ms", 1, 3_600_000, true),
    maxVerifierCalls: num(m.get("max-verifier-calls") ?? "16", "max-verifier-calls", 0, 64, true),
    dryRun,
    allowExternalLlm: m.get("allow-external-llm") === "true",
  };
  // Refused here, before anything runs, rather than as a failed run when the backends are built.
  if (!o.allowExternalLlm && !isLocalBaseUrl(o.baseUrl)) throw new OptionsError("--base-url is not on this machine (localhost, 127.0.0.1 or [::1]): sending the corpus to it needs --allow-external-llm");
  const re = effort("reasoning-effort");
  if (re !== undefined) o.reasoningEffort = re;
  const vre = effort("verifier-reasoning-effort");
  if (vre !== undefined) o.verifierReasoningEffort = vre;
  return o;
}

/** A dream or verifier id for `model` (name@n): lower case, characters outside a-z0-9._- become "-". */
export function idFor(model: string, suffix: string, version: number): string {
  const slug = model.toLowerCase().replace(/[^a-z0-9._-]/g, "-");
  const head = `openai-compat.${slug}`.slice(0, 63 - suffix.length);
  return `${head}${suffix}@${version}`;
}
