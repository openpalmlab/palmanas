// Entry of the drift eval (run by ./run.mjs). `run` reads one environment variable, the one --key-env names. Exit
// codes as in the acceptance harness: 0 finished, 1 the inputs have problems, nothing was scored or a report needed
// redacting, 2 usage, 3 the cap stopped the run, 4 the run failed (what was finished is still written), 5 finished
// but incomplete: calls failed or outputs could not be used.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { replayLog } from "../../src/alaya/index.js";
import { readLog } from "../../src/log/index.js";
import { DRY_KEY } from "../acceptance/main.js";
import type { Deps } from "../acceptance/main.js";
import { codeVersion } from "../acceptance/version.js";
import { knownWrong, loadData } from "./data.js";
import type { Question } from "./data.js";
import { fakeEndpoint } from "./fake.js";
import { openWork, runAll } from "./harness.js";
import type { RunOutput } from "./harness.js";
import { Client, EndpointDown } from "./model.js";
import { OptionsError, parseDrift } from "./options.js";
import type { DriftOptions } from "./options.js";
import { measureRecall, NS, observe, recallSummary } from "./recall.js";
import { cleanJson, describeInputs, redactor } from "./report.js";
import { buildResults, missingLine, runSummary, usageLines } from "./run-report.js";

export async function main(argv: readonly string[], deps: Deps): Promise<number> {
  const say = (s: string) => deps.err(`drift: ${s}\n`);
  let o: DriftOptions;
  try {
    o = parseDrift(argv, deps.readJson);
  } catch (e) {
    say(e instanceof OptionsError ? e.message : "cannot read the options or the config file");
    return 2;
  }
  let loaded;
  try {
    loaded = loadData(o.paths);
  } catch (e) {
    say(`cannot read an input file (${(e as NodeJS.ErrnoException).code ?? "error"})`);
    return 2;
  }
  const { data, problems, ignored } = loaded;
  for (const p of problems.slice(0, 50)) deps.out(`${p}\n`);
  if (problems.length > 50) deps.out(`and ${problems.length - 50} more\n`);
  if (data === null) {
    say(`${problems.length} problem(s) in the inputs; nothing was run`);
    return 1;
  }
  if (o.command === "validate") {
    const ids = (f: (q: Question) => boolean) => data.questions.filter(f).map((q) => q.id);
    deps.out(`${JSON.stringify({ ...describeInputs(data), ignored_question_fields: ignored, unscorable_ids: ids((q) => q.fields.length === 0), unlinked_ids: ids((q) => q.links.length === 0), unreadable_known_error_ids: ids((q) => q.drifted.some((d) => Object.keys(knownWrong(q, d, data.known)).length === 0)) }, null, 1)}\n`);
    return 0;
  }

  const now = deps.now ?? (() => new Date());
  const started = now();
  const code = (deps.codeVersion ?? codeVersion)();
  const outDir = o.out as string;
  const write = (results: unknown, summary: string, texts: readonly string[]): boolean => {
    const r = redactor(texts);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "results.json"), cleanJson(results, r.clean));
    writeFileSync(join(outDir, "summary.md"), `${r.clean(summary)}\n`);
    if (r.leaked()) say("a text of the inputs or the models was found in the report and replaced");
    deps.out(`${join(outDir, "summary.md")}\n`);
    return !r.leaked();
  };

  if (o.command === "recall") {
    const root = join(outDir, "work", "log");
    observe(root, data);
    const hits = await measureRecall(replayLog(readLog(root, NS)), data);
    const ok = write({ harness: "palmanas-drift@1", code, inputs: describeInputs(data), rows: hits }, recallSummary(hits, data, code), data.texts);
    return ok && hits.length > 0 ? 0 : 1;
  }

  const s = o.shared as NonNullable<DriftOptions["shared"]>;
  let key = deps.env(s.keyEnv);
  if (s.dryRun && (key === undefined || key === "")) {
    deps.setEnv(s.keyEnv, DRY_KEY);
    key = DRY_KEY;
  }
  if (key === undefined || key === "") {
    say(`environment variable ${s.keyEnv} is not set`);
    return 2;
  }
  let opened: ReturnType<typeof openWork>;
  try {
    opened = openWork(o, data);
  } catch (e) {
    say((e as Error).message);
    return 2;
  }
  const { work, release } = opened;
  try {
    say(`${s.dryRun ? "DRY RUN, fake endpoint, nothing is sent" : `PAID calls to ${new URL(s.baseUrl).origin}`}; cap $${s.maxUsd}; rounds ${o.rounds.join(", ")}; results in ${outDir}`);
    const client = new Client(o, s.dryRun ? fakeEndpoint().fetch : (deps.fetch ?? fetch), work);
    const out: RunOutput = { rows: [], states: [], arms: [], failed_batches: 0 };
    let failed: string | null = null;
    try {
      await runAll(client, data, work, out, say);
    } catch (e) {
      // The name only: a library message may hold record text.
      failed = e instanceof EndpointDown ? "the endpoint gave no usable answer" : `the run failed (${e instanceof Error ? e.name : "error"})`;
      say(`${failed}; writing the results so far, go on with --resume`);
    }
    const unanswered = out.arms.some((a) => a.answered < a.questions);
    const unusable = out.failed_batches > 0 || out.rows.some((r) => r.label === "failed" || r.label === "unjudged");
    const status = failed ?? (client.budget.stopped !== null ? "stopped by the cap" : unanswered ? "finished, with calls that failed (--resume asks those again)" : unusable ? "finished, with outputs that could not be used" : "finished");
    const results = buildResults(o, data, client.budget, out, status, code, started, now());
    const clean = write(results, runSummary(results, data), [...data.texts, ...client.answers(), key]);
    const short = missingLine(results);
    for (const line of [short, ...usageLines(results)]) if (line !== null) deps.out(`${line}\n`);
    deps.out(`spent $${client.budget.spent.toFixed(4)} of $${s.maxUsd}\n`);
    return failed !== null ? 4 : client.budget.stopped !== null ? 3 : !clean || out.rows.length === 0 ? 1 : unanswered || unusable ? 5 : 0;
  } finally {
    release();
  }
}
