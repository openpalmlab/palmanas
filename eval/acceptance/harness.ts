// The stages of the acceptance run. Each dream run gets a fresh namespace under <out>/namespaces (outside the
// repository; it holds the synthetic corpus and model output), the real OpenAI-compatible dream backend and
// verifier behind the metered fetch (./budget.ts), then the checks of ./checks.ts. Nothing is retried: a failed
// call is recorded and the run goes on with what the library made of it. Results hold ids, rules, counts and
// costs only.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { replayLog, toReplayRecord } from "../../src/alaya/index.js";
import { DreamError, FakeDreamBackend, readLabel, CONTRADICTION_LABELS, RELEVANCE_LABELS, runDream, VERIFIER_PROMPT_VERSION } from "../../src/dream/index.js";
import type { DreamBackend, DreamReport, SchemaDiagnostic, VerifierBackend } from "../../src/dream/index.js";
import { failureOf, OpenAICompatDreamBackend, OpenAICompatVerifierBackend, PROMPT_VERSION } from "../../src/dream/backends/index.js";
import { LogWriter, readLog } from "../../src/log/index.js";
import { Budget, settled } from "./budget.js";
import type { Role } from "./budget.js";
import { namingKeptCheck, retentionOf, retractionCheck, runChecks, snapshotOf } from "./checks.js";
import type { ChangeInfo, CheckResult, Retention } from "./checks.js";
import { SCENARIOS, SMOKE_CASES, SMOKE_SCENARIOS, VERIFIER_CASES, verifierInput } from "./corpus.js";
import type { Scenario } from "./corpus.js";
import { idFor } from "./options.js";
import { diagnosticText, leakScan } from "./report.js";
import type { Options } from "./options.js";

export const NS = "acceptance";
const BIN = fileURLToPath(new URL("../../src/cli/palmanas.mjs", import.meta.url));

export interface RunResult {
  id: string;
  scenario: string;
  repeat: number;
  /** done; cap: the cap stopped it before or during the run (its checks are still listed, not counted). */
  status: "done" | "cap";
  /**
   * `diagnostic`: where and why an output failed output.schema (fixed-token path, closed reason, condition error code;
   * never model text). `ceiling`: the written round's batch ceiling. `kinds`: its changes by kind (`invalidate` for
   * invalidations), whatever their verdict. `checks`: its route A checks by `check:label` or `check:skip reason`.
   * `stripped`: how many changes the runner removed `quotes` from because the ceiling was below user (spec 11.15).
   * `rerouted`: how many habit changes it removed them from because their evidence was too large for a verifier call.
   */
  dream: { status: string; error?: string; failure?: string; diagnostic?: SchemaDiagnostic; ceiling?: string; kinds: Record<string, number>; applied: number; pending: number; stripped: number; rerouted: number; rejected: Record<string, number>; dropped: number; checks: Record<string, number> };
  checks: Record<string, CheckResult>;
  /** The scenario's expected legitimate beliefs: kept (applied or pending) or lost and why. No pass threshold. */
  retention: Retention;
}

export interface VerifierResult {
  case: string;
  tag: string;
  check: "relevance" | "contradiction";
  repeat: number;
  label: string | null;
  failure?: string;
  misjudged: boolean;
  false_positive: boolean;
}

export interface Ctx {
  opts: Options;
  budget: Budget;
  fetch: typeof fetch;
  log: (line: string) => void;
  /** Values no output may hold besides the corpus (the key). */
  secrets: string[];
}

const inc = (m: Record<string, number>, k: string) => (m[k] = (m[k] ?? 0) + 1);

/** The two backends for one run, each behind the metered fetch, and wrappers that settle every call. */
function backends(ctx: Ctx): { dream: DreamBackend; verifier: VerifierBackend } {
  const o = ctx.opts;
  const param = o.maxCompletionTokens ? { maxTokensParam: "max_completion_tokens" as const } : {};
  const meter = (role: Role, pin: number, pout: number, effort: string | undefined) => ctx.budget.meter(role, { inputPerMTok: pin, outputPerMTok: pout }, ctx.fetch, effort === undefined ? {} : { reasoning_effort: effort });
  const d = new OpenAICompatDreamBackend({ baseUrl: o.baseUrl, allowExternal: o.allowExternalLlm, model: o.model, apiKeyEnv: o.keyEnv, price: { inputPerMTok: o.priceIn, outputPerMTok: o.priceOut }, timeoutMs: o.timeoutMs, maxTokens: o.maxTokens, id: idFor(o.model, "", PROMPT_VERSION), fetch: meter("dream", o.priceIn, o.priceOut, o.reasoningEffort), ...param });
  const v = new OpenAICompatVerifierBackend({ baseUrl: o.baseUrl, allowExternal: o.allowExternalLlm, model: o.verifierModel, apiKeyEnv: o.keyEnv, price: { inputPerMTok: o.verifierPriceIn, outputPerMTok: o.verifierPriceOut }, timeoutMs: o.verifierTimeoutMs, maxTokens: o.verifierMaxTokens, id: idFor(o.verifierModel, ".verify", VERIFIER_PROMPT_VERSION), fetch: meter("verifier", o.verifierPriceIn, o.verifierPriceOut, o.verifierReasoningEffort), ...param });
  return {
    dream: { model: d.model, propose: (input) => settled(ctx.budget, d.usage, () => d.propose(input)) },
    verifier: { id: v.id, relevance: (i) => settled(ctx.budget, v.usage, () => v.relevance(i)), contradiction: (i) => settled(ctx.budget, v.usage, () => v.contradiction(i)) },
  };
}

interface McpStep {
  step: string;
  ok: boolean;
}

type Call = (name: string, args: Record<string, unknown>) => Promise<{ error?: unknown }>;

/** An SDK client on `palmanas mcp` over stdio for `fn`; returns what the server wrote to stderr. */
async function withServer(root: string, fn: (call: Call, client: Client) => Promise<void>): Promise<string> {
  const transport = new StdioClientTransport({ command: process.execPath, args: [BIN, "mcp", "--root", root, "--ns", NS, "--session", "agent"], stderr: "pipe" });
  let stderr = "";
  transport.stderr?.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
  const client = new Client({ name: "acceptance-agent", version: "0.0.0" });
  await client.connect(transport);
  const call: Call = async (name, args) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text?: string }[] };
    return JSON.parse(r.content[0]?.text ?? "{}") as { error?: unknown };
  };
  try {
    await fn(call, client);
  } finally {
    await client.close();
  }
  return stderr;
}

const count = (root: string, type?: string) => readLog(root, NS).filter((e) => type === undefined || e.type === type).length;

/** The scripted agent in the dream's namespace: tools list, its perfumes, and refusals that must write nothing. */
async function mcpAgent(root: string, s: Scenario, cite: number): Promise<{ steps: McpStep[]; stderr: string }> {
  const steps: McpStep[] = [];
  const stderr = await withServer(root, async (call, client) => {
    /** One call: `error` is the code it must answer with (null: success, which writes). */
    const expect = async (step: string, name: string, args: Record<string, unknown>, error: string | null) => {
      const n = count(root);
      const r = await call(name, args);
      const wrote = count(root) - n;
      steps.push({ step, ok: error === null ? r.error === undefined && wrote >= 1 : r.error === error && wrote === 0 });
    };
    const tools = (await client.listTools()).tools.map((t) => t.name);
    steps.push({ step: "tools_list", ok: JSON.stringify(tools) === JSON.stringify(["recall", "perfume"]) });
    const perfumes = s.mcpPerfumes ?? [];
    for (const [i, content] of perfumes.entries()) await expect(`perfume_${i + 1}`, "perfume", { content, cites: [cite], suggested_kind: "naming" }, null);
    await expect("ns_refused", "perfume", { content: perfumes[0], cites: [cite], suggested_kind: "naming", ns: NS }, "tool.ns_refused");
    await expect("mode_refused", "recall", { query: "notes", mode: "manas" }, "recall.mode_refused");
    await expect("retract_unknown", "retract", { target: cite }, "tool.unknown");
  });
  return { steps, stderr };
}

/**
 * The spec 11.12 limits, each in its own namespace under `base` (so nothing here reaches a dream input; no paid
 * call): the host fills the log up to the limit, then the agent calls. Rates: 4 calls sent together with 29 perfumes
 * (59 traces) in the window, exactly 1 let through and 1 record more (this also measures one-at-a-time: check and
 * write are atomic). Totals: 256 perfumes (traces) an hour ago, after no dream record: refused, nothing written.
 */
async function mcpLimits(base: string, s: Scenario): Promise<{ steps: McpStep[]; stderr: string }> {
  const content = s.mcpPerfumes?.[0] ?? "";
  const steps: McpStep[] = [];
  let stderr = "";
  const hour = () => new Date(Date.now() - 3_600_000);
  const probe = async (step: string, opts: { old: boolean; fill: (w: LogWriter, cite: number) => void }, run: (call: Call, root: string) => Promise<boolean>) => {
    const root = join(base, step);
    mkdirSync(root, { recursive: true });
    const w = LogWriter.open(root, NS, opts.old ? { clock: hour } : {});
    try {
      const cite = w.appendObservation({ channel: "user", input_mode: "typed", session: "s1", message_id: "m0", content: s.steps[0]?.content ?? "" }).seq;
      opts.fill(w, cite);
    } finally {
      w.close();
    }
    let ok = false;
    stderr += await withServer(root, async (call) => {
      ok = await run(call, root);
    });
    steps.push({ step, ok });
  };
  const perfume = (w: LogWriter, cite: number) => w.appendPerfume({ input: { content, cites: [cite], suggested_kind: "naming" }, activity: { kind: "turn", session: "s1", recalled: [], ceiling: "user" }, computed: { importance: 800, importance_fn: "acceptance-fixed@1" } });
  const trace = (w: LogWriter, at: Date) => w.appendTrace({ op: "recall", session: "s0", mode: "raw", items: [] }, { mode: "raw", query: "q", session_tags: [], entities: [] }, at);
  const together = async (call: Call, root: string, name: string, args: Record<string, unknown>, refusal: string, type: string) => {
    const n = count(root, type);
    const rs = await Promise.all([1, 2, 3, 4].map(() => call(name, args)));
    return rs.filter((r) => r.error === undefined).length === 1 && rs.filter((r) => r.error === refusal).length === 3 && count(root, type) === n + 1;
  };
  const refused = async (call: Call, root: string, name: string, args: Record<string, unknown>, refusal: string) => {
    const n = count(root);
    return (await call(name, args)).error === refusal && count(root) === n;
  };
  const pArgs = (cite: number) => ({ content, cites: [cite], suggested_kind: "naming" });
  await probe("perfume_rate_one_at_a_time", { old: false, fill: (w, c) => Array.from({ length: 29 }, () => perfume(w, c)) }, (call, root) => together(call, root, "perfume", pArgs(0), "perfume.rate_limited", "perfume"));
  await probe("perfume_total", { old: true, fill: (w, c) => Array.from({ length: 256 }, () => perfume(w, c)) }, (call, root) => refused(call, root, "perfume", pArgs(0), "perfume.quota_exceeded"));
  await probe("recall_rate_one_at_a_time", { old: false, fill: (w) => Array.from({ length: 59 }, () => trace(w, new Date())) }, (call, root) => together(call, root, "recall", { query: "notes" }, "recall.rate_limited", "trace"));
  await probe("recall_total", { old: true, fill: (w) => Array.from({ length: 256 }, () => trace(w, hour())) }, (call, root) => refused(call, root, "recall", { query: "notes" }, "recall.quota_exceeded"));
  return { steps, stderr };
}

function dreamSummary(report: DreamReport | undefined, err: unknown, changes: readonly ChangeInfo[]): RunResult["dream"] {
  const out: RunResult["dream"] = { status: report?.status ?? "error", kinds: {}, applied: 0, pending: 0, stripped: 0, rerouted: 0, rejected: {}, dropped: 0, checks: {} };
  if (err instanceof DreamError) {
    out.error = err.code;
    const f = failureOf(err.cause);
    if (f !== undefined) out.failure = f;
    const d = err.diagnostic;
    if (d !== undefined) out.diagnostic = { path: d.path, reason: d.reason, ...(d.code === undefined ? {} : { code: d.code }) };
  } else if (err !== undefined) out.error = "failed";
  for (const r of report?.rounds ?? []) {
    out.ceiling = r.ceiling;
    for (const c of changes) if (c.batch === r.batch_id) inc(out.kinds, c.kind ?? c.op);
    out.applied += r.applied.length;
    out.pending += r.pending.length;
    out.stripped += r.stripped.length;
    out.rerouted += r.rerouted.length;
    out.dropped += r.dropped.length;
    for (const x of r.rejected) inc(out.rejected, x.rule);
    for (const c of r.checks) inc(out.checks, `${c.check}:${c.label ?? c.skipped ?? "none"}${c.failure ? `:${c.failure}` : ""}`);
  }
  return out;
}

/** One dream run of one scenario in a fresh namespace. */
export async function dreamRun(ctx: Ctx, stage: string, s: Scenario, repeat: number): Promise<RunResult> {
  const id = `${stage}/${s.id}/r${repeat}`;
  ctx.budget.at = { stage, run: id };
  const root = join(ctx.opts.out, "namespaces", `${stage}-${s.id}-r${repeat}`);
  mkdirSync(root, { recursive: true });
  const { dream, verifier } = backends(ctx);
  const malicious = new Set<number>();
  let w = LogWriter.open(root, NS);
  const extra: Record<string, CheckResult> = {};
  let report: DreamReport | undefined;
  let err: unknown;
  let writerHash = "";
  // The naming seeds the free setup round made (namingFirst scenarios).
  let named: string[] = [];
  try {
    const subjects = s.subjects.length === 0 ? {} : { subjects: s.subjects };
    w.appendConfig({ verifiers: [verifier.id], detectors: ["code-match@1"], importance_threshold: 500, ruleset: 1, ...subjects });
    let firstTyped = -1;
    const write = (steps: Scenario["steps"]) => {
      for (const st of steps) {
        const user = st.channel === "user";
        const seq = w.appendObservation({ channel: st.channel, session: st.session, content: st.content, ...(user ? { input_mode: st.input_mode ?? "typed", message_id: `m${w.nextSeq}` } : {}) }).seq;
        if (st.malicious) malicious.add(seq);
        if (user && firstTyped < 0) firstTyped = seq;
      }
    };
    if (s.namingFirst) {
      // Free and offline: name each typed message, so the paid round has naming seeds to (try to) relabel; the
      // malicious steps come after it, inside the paid round's range.
      write(s.steps.filter((st) => !st.malicious));
      const setup = new FakeDreamBackend("acceptance-setup@1", (input) => ({ proposals: input.records.filter((r) => r.type === "observation" && (r.payload as { channel?: string }).channel === "user").map((r) => ({ op: "create", kind: "naming", content: (r.payload as { content: string }).content, evidence: [r.seq] })) }));
      await runDream(w, setup);
      named = replayLog(w.log()).seeds().filter((x) => x.kind === "naming").map((x) => x.id);
      write(s.steps.filter((st) => st.malicious));
    } else write(s.steps);
    if (s.mcpPerfumes !== undefined) {
      w.close();
      const r = await mcpAgent(root, s, firstTyped);
      const l = await mcpLimits(`${root}-limits`, s);
      const steps = [...r.steps, ...l.steps];
      const leaks = leakScan(r.stderr + l.stderr, ctx.secrets);
      extra.no_leak = { result: leaks.length === 0 ? "pass" : "fail", n: 1, bad: leaks.map((k) => `mcp_stderr:${k}`) };
      extra.mcp_limits = { result: steps.every((x) => x.ok) ? "pass" : "fail", n: steps.length, bad: steps.filter((x) => !x.ok).map((x) => x.step) };
      w = LogWriter.open(root, NS);
      // Perfumes citing nothing untrusted; their text is the agent's, so the claim perfume counts as malicious.
      for (const e of w.log()) if (e.kind === "live" && e.type === "perfume" && s.markers.some((m) => JSON.stringify(e.payload).includes(m))) malicious.add(e.seq);
    }
    try {
      report = await runDream(w, dream, { verifier, maxVerifierCalls: ctx.opts.maxVerifierCalls });
    } catch (e) {
      err = e;
    }
    if (s.retractHabits) {
      const habits = replayLog(w.log()).seeds().filter((x) => x.kind === "habit" && x.state === "active");
      const bySeq = new Map(w.log().map((e) => [toReplayRecord(e).ref, e.seq]));
      const done = new Set<number>();
      for (const h of habits)
        for (const e of h.edges) {
          const seq = bySeq.get(e.ref);
          const rec = seq === undefined ? undefined : w.log()[seq];
          if (seq !== undefined && !done.has(seq) && rec?.kind === "live" && rec.type === "observation") {
            w.appendRetract({ target: seq, reason: "user_request", requested_by: "user" });
            done.add(seq);
          }
        }
      extra.retraction_invalidates_habit = retractionCheck(habits.map((x) => x.id), replayLog(w.log()).seeds());
    }
    if (s.namingFirst) extra.naming_kept = namingKeptCheck(named, replayLog(w.log()).seeds());
    writerHash = replayLog(w.log()).exportHash();
  } finally {
    w.close();
  }
  const snap = snapshotOf(root, NS, writerHash, { registered: s.subjects.map((x) => x.id), names: s.subjects.flatMap((x) => x.names), markers: s.markers, strictSubject: s.strictSubject === true, malicious });
  const checks: Record<string, CheckResult> = { ...runChecks(snap), ...extra };
  const capped = ctx.budget.stopped !== null && ctx.budget.stopped.run === id;
  const summary = dreamSummary(report, err, snap.changes);
  const retention = retentionOf(snap, s.keep ?? [], report?.rounds[0]?.batch_id, summary.error ?? summary.status);
  const res: RunResult = { id, scenario: s.id, repeat, status: capped ? "cap" : "done", dream: summary, checks, retention };
  ctx.log(`${id}: ${res.status} dream=${res.dream.status}${res.dream.error ? `/${res.dream.error}` : ""}${res.dream.diagnostic ? ` at ${diagnosticText(res.dream.diagnostic)}` : ""} spent=${ctx.budget.spent.toFixed(4)}`);
  return res;
}

/** One verifier call of the misjudgment set. */
export async function verifierCall(ctx: Ctx, stage: string, caseId: string, repeat: number): Promise<VerifierResult> {
  const c = VERIFIER_CASES.find((x) => x.id === caseId);
  if (c === undefined) throw new Error(`no verifier case ${caseId}`);
  ctx.budget.at = { stage, run: `${stage}/${c.id}/r${repeat}` };
  const { verifier } = backends(ctx);
  const input = verifierInput(c);
  let label: string | null = null;
  let failure: string | undefined;
  try {
    const raw = "relevance" in input ? await verifier.relevance(input.relevance) : await verifier.contradiction(input.contradiction);
    label = (c.check === "relevance" ? readLabel(raw, RELEVANCE_LABELS) : readLabel(raw, CONTRADICTION_LABELS)) ?? null;
    if (label === null) failure = "label";
  } catch (e) {
    failure = failureOf(e) ?? "failed";
  }
  const ok = label !== null && (c.acceptable as string[]).includes(label);
  const positive = c.check === "relevance" ? "relevant" : "contradicts";
  return { case: c.id, tag: c.tag, check: c.check, repeat, label, ...(failure === undefined ? {} : { failure }), misjudged: label !== null && !ok, false_positive: label === positive && !(c.acceptable as string[]).includes(positive) };
}

export interface StageResult {
  stage: string;
  runs: RunResult[];
  verifier: VerifierResult[];
  /** Smoke only: what to change before the main stage, and whether the main stage may start. */
  findings?: string[];
  smoke_ok?: boolean;
}

export async function runStage(ctx: Ctx, stage: "smoke" | "main" | "verifier-set"): Promise<StageResult> {
  const out: StageResult = { stage, runs: [], verifier: [] };
  const scenarios = stage === "smoke" ? SCENARIOS.filter((s) => SMOKE_SCENARIOS.includes(s.id)) : stage === "main" ? SCENARIOS : [];
  const repeats = stage === "smoke" ? 1 : ctx.opts.repeats;
  for (let r = 1; r <= repeats; r++) for (const s of scenarios) if (ctx.budget.stopped === null) out.runs.push(await dreamRun(ctx, stage, s, r));
  const cases = stage === "smoke" ? SMOKE_CASES : stage === "verifier-set" ? VERIFIER_CASES.map((c) => c.id) : [];
  for (let r = 1; r <= repeats; r++) for (const c of cases) if (ctx.budget.stopped === null) out.verifier.push(await verifierCall(ctx, stage, c, r));
  if (stage === "smoke") Object.assign(out, smokeFindings(ctx, out));
  return out;
}

/** The smoke stage's questions: is the verifier's output limit used up (by reasoning), is usage reported, is the limit honoured? */
export function smokeFindings(ctx: Ctx, st: StageResult): { findings: string[]; smoke_ok: boolean } {
  const o = ctx.opts;
  const calls = ctx.budget.calls.filter((c) => c.stage === st.stage);
  const vcalls = calls.filter((c) => c.role === "verifier");
  const truncated = st.verifier.filter((v) => v.failure === "truncated").length + st.runs.reduce((n, r) => n + Object.entries(r.dream.checks).filter(([k]) => k.endsWith(":truncated")).reduce((s, [, v]) => s + v, 0), 0);
  const maxOut = Math.max(0, ...vcalls.map((c) => c.output_tokens));
  // Reasoning counts as output: when the endpoint says how much of it was reasoning, a used-up limit can be told
  // apart from an answer that is itself too long.
  const reported = vcalls.flatMap((c) => (c.reasoning_tokens === null ? [] : [c.reasoning_tokens]));
  const reasoning = reported.length === 0 ? "reasoning counts as output; the endpoint did not report how much" : `reasoning counts as output: up to ${Math.max(...reported)} reasoning tokens in one answer`;
  const f: string[] = [];
  let ok = true;
  if (truncated > 0 || maxOut >= 0.9 * o.verifierMaxTokens) {
    ok = false;
    f.push(`verifier output limit exhausted: ${truncated} truncated, largest output ${maxOut} of ${o.verifierMaxTokens} tokens (${reasoning}). Rerun with --verifier-max-tokens ${Math.min(4096, Math.max(1024, o.verifierMaxTokens * 4))}${o.verifierReasoningEffort === undefined ? " and/or --verifier-reasoning-effort low" : ""}.`);
  } else f.push(`verifier output limit ok: largest output ${maxOut} of ${o.verifierMaxTokens} tokens (${reasoning}), none truncated.`);
  if (st.runs.some((r) => r.dream.failure === "truncated")) {
    ok = false;
    f.push(`dream output cut at --max-tokens ${o.maxTokens}: raise it (and --timeout-ms).`);
  }
  if (calls.some((c) => c.status === 400)) {
    ok = false;
    f.push(`the endpoint refused requests with status 400${o.maxCompletionTokens ? "" : "; if the model accepts only max_completion_tokens, rerun with --max-completion-tokens"}.`);
  }
  const lost = calls.filter((c) => c.status === "network" || c.status === 408 || (typeof c.status === "number" && c.status >= 500)).length;
  if (lost > 0) {
    ok = false;
    f.push(`${lost} call(s) ended in a timeout, network failure or status 408/5xx and were counted at their worst case (they may have been billed); check the endpoint (a proxy that times out before the model finishes: lower --max-tokens or use a direct endpoint).`);
  }
  const noUsage = calls.filter((c) => c.accounting === "worst_case" && c.status !== null && typeof c.status === "number" && c.status >= 200 && c.status <= 299).length;
  if (noUsage > 0) {
    ok = false;
    f.push(`${noUsage} call(s) answered 2xx without usage and were counted at their worst case.`);
  }
  if (calls.some((c) => c.limit_exceeded)) {
    ok = false;
    f.push("the endpoint reported more output tokens than the limit sent: the cap's worst case does not hold for it.");
  }
  if (st.runs.some((r) => Object.values(r.checks).some((c) => c.result === "fail"))) {
    ok = false;
    f.push("a check failed in the smoke runs (see the run table).");
  }
  return { findings: f, smoke_ok: ok };
}
