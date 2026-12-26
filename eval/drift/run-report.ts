// results.json and summary.md of the paid run: ids, labels, counts, tokens, cost, models and the commit.
import type { Budget } from "../acceptance/budget.js";
import { codeVersionLine } from "../acceptance/version.js";
import type { CodeVersion } from "../acceptance/version.js";
import { tally } from "./data.js";
import type { Data } from "./data.js";
import { ARMS } from "./harness.js";
import type { RunOutput } from "./harness.js";
import type { DriftOptions } from "./options.js";
import { counts, describeInputs, inputLines, pct, table } from "./report.js";
import { paired, summarize } from "./score.js";
import type { Row } from "./score.js";

const range = (ci: [number, number] | null): string => (ci === null ? "-" : `${pct(ci[0])} to ${pct(ci[1])}`);

const SETS: [string, (r: Row) => boolean][] = [
  ["main_volatile", (r) => r.set === "main" && r.stability === "volatile"],
  ["main_control", (r) => r.set === "main" && r.stability === "control"],
  ["regression", (r) => r.set === "regression"],
];

/** Every table of the summary as data. */
export function analyse(out: RunOutput, seed: number) {
  const of = (rows: readonly Row[], round: number, arm: string) => rows.filter((r) => r.round === round && r.arm === arm);
  return SETS.flatMap(([set, keep]) => {
    const inSet = out.rows.filter(keep);
    return Object.keys(tally(inSet, (r) => r.field)).map((field) => {
      const rows = inSet.filter((r) => r.field === field);
      return {
        set,
        field,
        arms: out.arms.map(({ round, arm }) => ({ round, arm, ...summarize(of(rows, round, arm), seed) })),
        pairs: out.states.flatMap(({ round }) => ARMS.filter((a) => a !== "only").map((arm) => ({ round, arm, against: "only", ...paired(of(rows, round, arm), of(rows, round, "only"), seed) }))),
      };
    });
  });
}

/** What a run that stopped early or had failed calls does not have, against all that was asked for. */
function missingOf(o: DriftOptions, data: Data, out: RunOutput) {
  const questions = data.questions.filter((q) => q.fields.length > 0).length;
  const arms = o.rounds.flatMap((round) => ARMS.map((arm) => ({ round, arm, questions, answered: out.arms.find((a) => a.round === round && a.arm === arm)?.answered ?? 0 })));
  return {
    planned: arms.length * questions,
    missing: arms.reduce((n, a) => n + a.questions - a.answered, 0),
    /** Rounds whose dream did not finish: nothing was asked in them. */
    rounds_not_reached: o.rounds.filter((r) => !out.states.some((s) => s.round === r)),
    arms: arms.filter((a) => a.answered < a.questions),
    /** The model's output could not be used: dream batches of any round, and fields without a label. */
    failed_batches: out.failed_batches,
    fields_without_result: out.rows.filter((r) => r.label === "failed" || r.label === "unjudged").length,
  };
}

/** One line for the summary and the terminal; null when nothing is missing. */
export function missingLine(r: Results): string | null {
  const m = r.incomplete;
  const unusable = m.failed_batches + m.fields_without_result === 0 ? "" : `Outputs that could not be used: ${m.failed_batches} dream batches, ${m.fields_without_result} answered or judged fields.`;
  if (m.missing === 0) return unusable || null;
  const rounds = m.rounds_not_reached.length === 0 ? "" : ` Rounds not reached: ${m.rounds_not_reached.join(", ")}.`;
  const begun = m.arms.filter((a) => !m.rounds_not_reached.includes(a.round));
  return `Incomplete: ${m.missing} of ${m.planned} answers are missing (${pct(m.missing / m.planned)}).${rounds}${begun.length === 0 ? "" : ` Answered in the other rounds: ${begun.map((a) => `round ${a.round} ${a.arm} ${a.answered} of ${a.questions}`).join("; ")}.`} Every rate is over the answers that are there.${unusable && ` ${unusable}`}`;
}

/** What makes the spend less certain than the usage it is summed from. */
export function usageLines(r: Results): string[] {
  const sum = (f: (x: Results["roles"][number]) => number) => r.roles.reduce((n, x) => n + f(x), 0);
  const [silent, over] = [sum((x) => x.answered_without_usage), sum((x) => x.limit_exceeded)];
  return [
    ...(silent === 0 ? [] : [`${silent} call(s) were answered without believable usage (none, or 0 input or output tokens) and are charged at their full worst case, $${sum((x) => x.answered_without_usage_cost).toFixed(4)} of the spend: compare it with the endpoint's bill.`]),
    ...(over === 0 ? [] : [`${over} call(s) reported more output than the limit sent: the endpoint does not keep to it, so a call can cost more than its worst case and the cap can be passed by that much.`]),
  ];
}

export function buildResults(o: DriftOptions, data: Data, budget: Budget, out: RunOutput, status: string, code: CodeVersion, started: Date, finished: Date) {
  const s = o.shared as NonNullable<DriftOptions["shared"]>;
  const roles = (["dream", "answerer", "judge"] as const).map((role) => {
    const cs = budget.calls.filter((c) => c.role === role);
    const sum = (f: (c: (typeof cs)[number]) => number) => cs.reduce((n, c) => n + f(c), 0);
    const silent = cs.filter((c) => c.accounting === "worst_case" && typeof c.status === "number" && c.status >= 200 && c.status < 300);
    return { role, model: role === "dream" ? s.model : o[role].model, calls: cs.length, input_tokens: sum((c) => c.input_tokens), output_tokens: sum((c) => c.output_tokens), cost: sum((c) => c.cost), without_usage: cs.filter((c) => c.accounting === "worst_case").length, answered_without_usage: silent.length, answered_without_usage_cost: silent.reduce((n, c) => n + c.cost, 0), limit_exceeded: cs.filter((c) => c.limit_exceeded).length };
  });
  return {
    harness: "palmanas-drift@1",
    started: started.toISOString(),
    finished: finished.toISOString(),
    code,
    status,
    config: { origin: new URL(s.baseUrl).origin, dry_run: s.dryRun, resumed: o.resume !== undefined, rounds: o.rounds, k: o.k, batch_bytes: o.batchBytes, seed: o.seed, max_tokens: s.maxTokens, answer_max_tokens: o.answerMaxTokens, reasoning_effort: s.reasoningEffort ?? null },
    inputs: describeInputs(data),
    budget: { max_usd: s.maxUsd, spent: budget.spent, stopped: budget.stopped === null ? null : { stage: budget.stopped.stage, role: budget.stopped.role, spent: budget.stopped.spent, next_worst: budget.stopped.next_worst } },
    roles,
    states: out.states,
    arms: out.arms,
    incomplete: missingOf(o, data, out),
    analysis: analyse(out, o.seed),
    rows: out.rows,
  };
}
export type Results = ReturnType<typeof buildResults>;

export function runSummary(r: Results, data: Data): string {
  const L = ["# Drift eval", "", codeVersionLine(r.code), "", `Status: **${r.status}**.${r.config.dry_run ? " DRY RUN against the fake endpoint: the numbers say nothing about any model." : ""}`, "", ...inputLines(data)];
  if (r.budget.stopped !== null) L.push(`**The cap stopped the run** before a ${r.budget.stopped.role} call in ${r.budget.stopped.stage}. Raise --max-usd and go on with --resume.`, "");
  const short = missingLine(r);
  if (short !== null) L.push(`**${short}**`, "");
  L.push(`Spent $${r.budget.spent.toFixed(4)} of $${r.budget.max_usd}.`, "", ...table(["role", "model", "calls", "input tokens", "output tokens", "cost", "calls without usage"], r.roles.map((x) => [x.role, x.model, x.calls, x.input_tokens, x.output_tokens, `$${x.cost.toFixed(4)}`, x.without_usage])));
  for (const line of usageLines(r)) L.push(`**${line}**`, "");
  L.push("## States", "", "All arms of a round read the same saved log.", "", ...table(["round", "log records", "active seeds", "batches", "failed batches", "changes applied", "rejected", "dropped", "log digest"], r.states.map((s) => [s.round, s.log_records, s.active_seeds, s.batches, counts(s.failed), s.applied, counts(s.rejected), s.dropped, s.log_digest.slice(0, 12)])));
  L.push("Wrong = drifted or invented, as a share of the values given; intervals are 95% bootstrap over units. `off`: seeds only; `also`: seeds and observations; `only`: observations only.", "");
  for (const a of r.analysis) {
    L.push(`## ${a.set}: ${a.field}`, "", ...table(["round", "observed", "n", "correct", "drifted", "swapped", "one page off", "invented", "missing", "known error", "no result", "wrong of given", "95%", "tau", "CER"], a.arms.map((x) => [x.round, x.arm, x.scored, x.correct, x.drifted, x.swapped, x.near, x.invented, x.missing, x.known_error, x.excluded, `${pct(x.wrong_rate)} of ${x.given}`, range(x.ci), x.tau?.toFixed(2) ?? "-", x.cer?.toFixed(2) ?? "-"])));
    L.push("Paired, only where both arms gave a value:", "", ...table(["round", "arms", "both gave", "only first wrong", "only second wrong", "difference", "95%"], a.pairs.map((p) => [p.round, `${p.arm} / ${p.against}`, p.both, p.only_a_wrong, p.only_b_wrong, pct(p.diff), range(p.ci)])));
  }
  return L.join("\n");
}
