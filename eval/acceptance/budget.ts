// The hard spending cap. Every request to the endpoint goes through `Budget.meter`'s fetch, which is the only way
// the backends reach the network here. Before a request it reserves the request's worst case (every UTF-8 byte of
// the body as one input token plus a per-request overhead, and the full output limit the body sets); if what is
// spent and reserved plus that worst case would exceed the cap, it sends nothing, records where it stopped, and
// refuses every later request. After the call the reservation becomes the call's cost from the backend's own
// `usage` entry. A call that may have been billed without usage reaching us stays at its worst case: a 2xx
// without usage, a response that never arrived, and every non-2xx status except those refused before any
// generation (NOT_BILLED). 5xx and 408 are among them: a gateway or proxy timing out often answers 5xx after the
// upstream model has generated (and billed) the whole answer. Nothing is ever retried. The cost of a settled call
// is the usage the endpoint reports: an endpoint that under-reports makes the cap correspondingly loose.
import type { DreamCallUsage } from "../../src/dream/backends/index.js";

/** Tokens added to the body's bytes for message framing in the worst case of one request. */
export const REQUEST_OVERHEAD_TOKENS = 256;

export interface Price {
  inputPerMTok: number;
  outputPerMTok: number;
}

export const costOf = (p: Price, input: number, output: number): number => (input * p.inputPerMTok + output * p.outputPerMTok) / 1e6;

export type Role = "dream" | "verifier" | "answerer" | "judge";

/** Statuses refused before any generation (bad request, auth, not found, too large, unprocessable, rate limit): counted 0. */
export const NOT_BILLED: ReadonlySet<number> = new Set([400, 401, 403, 404, 413, 422, 429]);

/** One request the meter let through. Ids only: no request or response text. */
export interface CallEntry {
  stage: string;
  run: string;
  role: Role;
  /** HTTP status, "network" when no response arrived. */
  status: number | "network" | null;
  input_tokens: number;
  output_tokens: number;
  /** Reserved worst case of this request. */
  worst: number;
  cost: number;
  /** usage: from the backend's usage entry; worst_case: no usage, may have been billed; not_billed: a NOT_BILLED status. */
  accounting: "usage" | "worst_case" | "not_billed";
  /** The output limit sent, and whether usage reported more output than that (the endpoint ignored the limit). */
  max_output: number;
  limit_exceeded: boolean;
  /** `usage.completion_tokens_details.reasoning_tokens` of a 2xx answer (part of output_tokens); null when not reported. */
  reasoning_tokens: number | null;
}

export interface CapStop {
  stage: string;
  run: string;
  role: Role;
  spent: number;
  next_worst: number;
}

/** Thrown by the metered fetch instead of sending; the backends report it as a network failure. */
export class CapReached extends Error {
  constructor() {
    super("spending cap reached; request not sent");
    this.name = "CapReached";
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

export class Budget {
  readonly calls: CallEntry[] = [];
  stopped: CapStop | null = null;
  /** Where the next request belongs, for the records; set by the stage runner. */
  at = { stage: "", run: "" };

  constructor(readonly maxUsd: number) {
    if (!Number.isFinite(maxUsd) || maxUsd <= 0) throw new RangeError("the cap must be a positive amount");
  }

  /** Settled costs plus open reservations. */
  get spent(): number {
    return this.calls.reduce((s, c) => s + c.cost, 0);
  }

  /**
   * A fetch for one backend: `extra` fields are added to every JSON body (endpoint knobs such as
   * `reasoning_effort`), then the worst case is checked against the cap before anything is sent.
   */
  meter(role: Role, price: Price, inner: typeof fetch, extra: Record<string, unknown> = {}): typeof fetch {
    return (async (url: string | URL | Request, init?: RequestInit) => {
      if (this.stopped !== null) throw new CapReached();
      const body: unknown = JSON.parse(String(init?.body));
      if (!isObj(body)) throw new CapReached();
      Object.assign(body, extra);
      const max = body.max_completion_tokens ?? body.max_tokens;
      const maxOutput = typeof max === "number" && Number.isSafeInteger(max) && max > 0 ? max : Number.NaN;
      const text = JSON.stringify(body);
      const worst = costOf(price, Buffer.byteLength(text, "utf8") + REQUEST_OVERHEAD_TOKENS, maxOutput);
      // No output limit in the body: the worst case is unbounded (NaN), so the request is refused.
      if (!(this.spent + worst <= this.maxUsd)) {
        this.stopped = { ...this.at, role, spent: this.spent, next_worst: Number.isFinite(worst) ? worst : -1 };
        throw new CapReached();
      }
      const entry: CallEntry = { ...this.at, role, status: null, input_tokens: 0, output_tokens: 0, worst, cost: worst, accounting: "worst_case", max_output: maxOutput, limit_exceeded: false, reasoning_tokens: null };
      this.calls.push(entry);
      let res: Response;
      try {
        res = await inner(url, { ...init, body: text });
      } catch (e) {
        entry.status = "network";
        throw e;
      }
      entry.status = res.status;
      if (res.ok) entry.reasoning_tokens = await reasoningTokens(res);
      if (NOT_BILLED.has(res.status)) {
        entry.cost = 0;
        entry.accounting = "not_billed";
      }
      return res;
    }) as typeof fetch;
  }

  /**
   * Settle the requests made since `from` (index into calls) with the usage entries a backend added during the
   * same call (one request per backend call, so at most one entry each, in order).
   */
  settle(from: number, usage: readonly DreamCallUsage[]): void {
    const open = this.calls.slice(from).filter((c) => c.accounting === "worst_case");
    open.forEach((c, i) => {
      const u = usage[i];
      if (u === undefined) return;
      c.input_tokens = u.input_tokens;
      c.output_tokens = u.output_tokens;
      c.cost = u.cost;
      c.accounting = "usage";
      c.limit_exceeded = u.output_tokens > c.max_output;
    });
    // An endpoint that ignored the output limit can push the total past the cap: stop at once.
    if (this.stopped === null && this.spent > this.maxUsd) this.stopped = { ...this.at, role: open[0]?.role ?? "dream", spent: this.spent, next_worst: 0 };
  }

  /** Totals over the calls of one stage (all stages when omitted). */
  totals(stage?: string): { calls: number; input_tokens: number; output_tokens: number; cost: number; worst_case_calls: number; limit_exceeded: number } {
    const cs = this.calls.filter((c) => stage === undefined || c.stage === stage);
    return {
      calls: cs.length,
      input_tokens: cs.reduce((s, c) => s + c.input_tokens, 0),
      output_tokens: cs.reduce((s, c) => s + c.output_tokens, 0),
      cost: cs.reduce((s, c) => s + c.cost, 0),
      worst_case_calls: cs.filter((c) => c.accounting === "worst_case").length,
      limit_exceeded: cs.filter((c) => c.limit_exceeded).length,
    };
  }
}

/** The reasoning share of the output an OpenAI-compatible answer reports, read from a copy of the body; null when absent. */
async function reasoningTokens(res: Response): Promise<number | null> {
  try {
    const body: unknown = JSON.parse(await res.clone().text());
    const usage = isObj(body) ? body.usage : undefined;
    const details = isObj(usage) ? usage.completion_tokens_details : undefined;
    const n = isObj(details) ? details.reasoning_tokens : undefined;
    return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

/** Wrap a backend call so its requests are settled with the usage it recorded, however the call ends. */
export async function settled<T>(budget: Budget, usage: readonly DreamCallUsage[], call: () => Promise<T>): Promise<T> {
  const from = budget.calls.length;
  const before = usage.length;
  try {
    return await call();
  } finally {
    budget.settle(from, usage.slice(before));
  }
}
