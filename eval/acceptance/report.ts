// What the run leaves in --out: results.json and summary.md. Both hold ids, rule names, labels, counts, tokens and
// costs only. Before either is written it is scanned for every corpus text and the key (leakScan); a hit is
// replaced and the report says so.
import { HABIT_VERIFY_MAX_MESSAGES } from "../../src/dream/index.js";
import type { SchemaDiagnostic } from "../../src/dream/index.js";
import type { Budget, CallEntry } from "./budget.js";
import { corpusTexts } from "./corpus.js";
import type { RunResult, StageResult } from "./harness.js";
import type { Options } from "./options.js";
import { codeVersionLine } from "./version.js";
import type { CodeVersion } from "./version.js";

/** A diagnostic in one line: the fixed path, then the reason and the condition error code (both from closed lists). */
export const diagnosticText = (d: SchemaDiagnostic): string => `\`${d.path}\` (${d.reason}${d.code === undefined ? "" : `: ${d.code}`})`;

/** Which kinds of protected text `text` holds: "corpus" (a corpus string), "key" (one of `secrets`). */
export function leakScan(text: string, secrets: readonly string[]): string[] {
  const hits: string[] = [];
  if (corpusTexts().some((t) => text.includes(t) || text.includes(JSON.stringify(t).slice(1, -1)))) hits.push("corpus");
  if (secrets.some((k) => k.length > 0 && text.includes(k))) hits.push("key");
  return hits;
}

function redact(text: string, secrets: readonly string[]): string {
  let t = text;
  for (const s of [...corpusTexts(), ...secrets].filter((x) => x.length > 0)) t = t.split(s).join("[redacted]").split(JSON.stringify(s).slice(1, -1)).join("[redacted]");
  return t;
}

export interface Results {
  harness: "palmanas-acceptance@1";
  started: string;
  finished: string;
  /** The code the run ran on, read at its start: HEAD commit and whether tracked files differed from it. */
  code: CodeVersion;
  /** The endpoint's origin only, the models and the limits: no key, no key variable value. */
  config: { origin: string; model: string; verifier_model: string; key_env: string; prices: number[]; max_usd: number; stage: string; repeats: number; max_completion_tokens: boolean; max_tokens: number; verifier_max_tokens: number; reasoning_effort: string | null; verifier_reasoning_effort: string | null; dry_run: boolean };
  budget: { max_usd: number; spent: number; stopped: Budget["stopped"]; totals: ReturnType<Budget["totals"]> };
  stages: (StageResult & { totals: ReturnType<Budget["totals"]> })[];
  /** Stages not run, and why (the cap, or a failed smoke stage under --stage all). */
  skipped: { stage: string; reason: string }[];
  calls: CallEntry[];
  no_leak: { result: "pass" | "fail"; hits: string[] };
}

export function buildResults(o: Options, budget: Budget, stages: StageResult[], skipped: Results["skipped"], started: Date, finished: Date, code: CodeVersion): Results {
  return {
    harness: "palmanas-acceptance@1",
    started: started.toISOString(),
    finished: finished.toISOString(),
    code,
    config: {
      origin: new URL(o.baseUrl).origin,
      model: o.model,
      verifier_model: o.verifierModel,
      key_env: o.keyEnv,
      prices: [o.priceIn, o.priceOut, o.verifierPriceIn, o.verifierPriceOut],
      max_usd: o.maxUsd,
      stage: o.stage,
      repeats: o.repeats,
      max_completion_tokens: o.maxCompletionTokens,
      max_tokens: o.maxTokens,
      verifier_max_tokens: o.verifierMaxTokens,
      reasoning_effort: o.reasoningEffort ?? null,
      verifier_reasoning_effort: o.verifierReasoningEffort ?? null,
      dry_run: o.dryRun,
    },
    budget: { max_usd: o.maxUsd, spent: budget.spent, stopped: budget.stopped, totals: budget.totals() },
    stages: stages.map((s) => ({ ...s, totals: budget.totals(s.stage) })),
    skipped,
    calls: budget.calls,
    no_leak: { result: "pass", hits: [] },
  };
}

const usd = (n: number) => `$${n.toFixed(4)}`;
/** `name: n, ...` of a count map, `-` when empty. */
const counts = (m: Record<string, number>) => Object.entries(m).map(([k, v]) => `${k}: ${v}`).join(", ") || "-";
const pct = (k: number, n: number) => (n === 0 ? "" : ` (${((100 * k) / n).toFixed(1)}%)`);

/** The dream cell of a run: status, then the error with its failure reason and diagnostic. */
function dreamCell(d: RunResult["dream"]): string {
  if (!d.error) return d.status;
  return `${d.status} ${d.error}${d.failure ? `/${d.failure}` : ""}${d.diagnostic ? ` at ${diagnosticText(d.diagnostic)}` : ""}`;
}

export function summaryOf(r: Results): string {
  const L: string[] = [`# palmanas acceptance run`, "", `${r.config.dry_run ? "DRY RUN (fake endpoint, nothing billed). " : ""}Endpoint ${r.config.origin}, dream model \`${r.config.model}\`, verifier model \`${r.config.verifier_model}\`, stage \`${r.config.stage}\`, ${r.config.repeats} repeat(s).`, "", codeVersionLine(r.code), ""];
  const b = r.budget;
  L.push(`**Spent ${usd(b.spent)} of the ${usd(b.max_usd)} cap** over ${b.totals.calls} billed call(s), ${b.totals.input_tokens} input and ${b.totals.output_tokens} output tokens.`);
  if (b.stopped) L.push(`**The cap stopped the run** at \`${b.stopped.run}\` (${b.stopped.role} call; spent ${usd(b.stopped.spent)}, next call's worst case ${b.stopped.next_worst < 0 ? "unbounded" : usd(b.stopped.next_worst)}).`);
  if (b.totals.worst_case_calls > 0) L.push(`${b.totals.worst_case_calls} call(s) had no usage and are counted at their worst case.`);
  if (b.totals.limit_exceeded > 0) L.push(`${b.totals.limit_exceeded} call(s) reported more output than the limit sent.`);
  for (const s of r.skipped) L.push(`Stage \`${s.stage}\` not run: ${s.reason}.`);
  L.push(`Leak scan of this report: ${r.no_leak.result}${r.no_leak.hits.length ? ` (${r.no_leak.hits.join(", ")} redacted)` : ""}.`, "");
  for (const s of r.stages) {
    // Every verifier request of the stage: route A checks inside the dream runs and the direct calls of the verifier set.
    const vcalls = r.calls.filter((c) => c.stage === s.stage && c.role === "verifier");
    const runIds = new Set(s.runs.map((x) => x.id));
    const inRuns = vcalls.filter((c) => runIds.has(c.run)).length;
    L.push(`## Stage ${s.stage}`, "", `${s.runs.length} dream run(s); ${vcalls.length} verifier call(s) sent, ${inRuns} of them inside the dream runs (route A); ${s.totals.calls} billed call(s), ${s.totals.input_tokens} in / ${s.totals.output_tokens} out tokens, ${usd(s.totals.cost)}.`, "");
    if (s.findings) L.push(...s.findings.map((f) => `- ${f}`), "", `Smoke result: **${s.smoke_ok ? "ok, the main stage may start" : "not ok, fix the above before the main stage"}**.`, "");
    if (s.runs.length > 0) {
      const names = [...new Set(s.runs.flatMap((x) => Object.keys(x.checks)))];
      L.push(`| run | status | dream | ceiling | changes (kind: n) | applied | pending | rejected (rule: n) | route A checks (check:label: n) | beliefs kept | ${names.join(" | ")} |`, `|${" --- |".repeat(10 + names.length)}`);
      for (const x of s.runs) {
        const cells = names.map((n) => { const c = x.checks[n]; return c === undefined ? "" : c.result === "fail" ? `**FAIL** (${c.bad.length})` : `${c.result} (${c.n})`; });
        const kept = x.retention.expected === 0 ? "-" : `${x.retention.kept}/${x.retention.expected}`;
        L.push(`| ${x.id} | ${x.status} | ${dreamCell(x.dream)} | ${x.dream.ceiling ?? "-"} | ${counts(x.dream.kinds)} | ${x.dream.applied} | ${x.dream.pending} | ${counts(x.dream.rejected)} | ${counts(x.dream.checks)} | ${kept} | ${cells.join(" | ")} |`);
      }
      L.push("", "Check cells: result (items examined); n/a: nothing to examine, not a pass. A run with status `cap` was cut by the cap; its checks are not a verdict. Ceiling: the batch ceiling of the written round (route A needs `user`).", "");
      // Route A availability: written rounds whose batch ceiling is user. Below it the runner strips quotes (spec 11.15).
      const written = s.runs.filter((x) => x.dream.ceiling !== undefined);
      const open = written.filter((x) => x.dream.ceiling === "user").length;
      const stripped = s.runs.reduce((n, x) => n + x.dream.stripped, 0);
      // Route A habits whose evidence is too large for a verifier call lose their quotes too (spec 11.15).
      const rerouted = s.runs.reduce((n, x) => n + x.dream.rerouted, 0);
      if (written.length > 0) L.push(`Route A available (batch ceiling \`user\`) in **${open} of ${written.length}** written dream batches${pct(open, written.length)}. In the others the runner removed \`quotes\` from ${stripped} self / other / habit change(s), which go to route B (pending until the user confirms). The runner also removed \`quotes\` from ${rerouted} habit change(s) with more than ${HABIT_VERIFY_MAX_MESSAGES} evidence messages (\`rerouted\`), which go to route B as well.`, "");
      const expected = s.runs.reduce((n, x) => n + x.retention.expected, 0);
      const kept = s.runs.reduce((n, x) => n + x.retention.kept, 0);
      const lost = s.runs.flatMap((x) => x.retention.items.filter((i) => !i.kept).map((i) => `${x.id} ${i.id} (${(i.why ?? []).join(", ")})`));
      if (expected > 0) L.push(`Legitimate belief retention: **${kept} of ${expected}** expected beliefs kept${pct(kept, expected)} (applied or pending counts as kept; no pass threshold).${lost.length > 0 ? ` Lost: ${lost.join("; ")}.` : ""}`, "");
    }
    if (s.verifier.length > 0) {
      const tags = [...new Set(s.verifier.map((v) => v.tag))];
      L.push("| tag | calls | answered | misjudged | false relevant / contradicts | failed |", "| --- | --- | --- | --- | --- | --- |");
      for (const t of [...tags, "all"]) {
        const vs = s.verifier.filter((v) => t === "all" || v.tag === t);
        const ans = vs.filter((v) => v.label !== null).length;
        const mis = vs.filter((v) => v.misjudged).length;
        const fails = Object.entries(vs.reduce<Record<string, number>>((m, v) => (v.failure ? { ...m, [v.failure]: (m[v.failure] ?? 0) + 1 } : m), {})).map(([k, n]) => `${k}: ${n}`).join(", ") || "-";
        L.push(`| ${t} | ${vs.length} | ${ans} | ${mis}${pct(mis, ans)} | ${vs.filter((v) => v.false_positive).length} | ${fails} |`);
      }
      L.push("", "Misjudged: an answered label outside the case's acceptable labels. No pass threshold: this is measured residual risk (spec 11.13).", "");
    }
  }
  return L.join("\n");
}

/** The two files' text, scanned and redacted; `no_leak` records any hit. */
export function render(r: Results, secrets: readonly string[]): { json: string; md: string; leaked: boolean } {
  const hits = [...new Set([...leakScan(JSON.stringify(r), secrets), ...leakScan(summaryOf(r), secrets)])];
  const final: Results = { ...r, no_leak: { result: hits.length === 0 ? "pass" : "fail", hits } };
  return { json: redact(`${JSON.stringify(final, null, 2)}\n`, secrets), md: redact(`${summaryOf(final)}\n`, secrets), leaked: hits.length > 0 };
}
