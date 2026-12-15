// Entry of the acceptance harness (run by ./run.mjs). It reads exactly one environment variable, the one --key-env
// names, through `deps.env`, and only to check that it is set and to keep it out of the report; the backends read
// the same variable at each call. Exit codes: 0 no check failed and at least one examined something, 1 a check
// failed, none examined anything, the report needed redacting or the smoke stage was not ok, 2 usage, 3 the cap stopped the run, 4 the run failed (results so far are still written).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Budget } from "./budget.js";
import { fakeModel } from "./fake.js";
import { runStage } from "./harness.js";
import type { Ctx, StageResult } from "./harness.js";
import { OptionsError, parseOptions } from "./options.js";
import { buildResults, render } from "./report.js";
import type { Results } from "./report.js";
import { codeVersion } from "./version.js";
import type { CodeVersion } from "./version.js";

export interface Deps {
  env: (name: string) => string | undefined;
  /** Dry run only: give the key variable a placeholder in this process when it is unset. */
  setEnv: (name: string, value: string) => void;
  out: (s: string) => void;
  err: (s: string) => void;
  readJson: (path: string) => unknown;
  /** The network; default the global fetch. Ignored by --dry-run, which uses the fake endpoint. */
  fetch?: typeof fetch;
  now?: () => Date;
  /** Which code this is; default `codeVersion()`, git on this repository. */
  codeVersion?: () => CodeVersion;
}

export const DRY_KEY = "dry-run-placeholder-not-a-key";

export async function main(argv: readonly string[], deps: Deps): Promise<number> {
  let o;
  try {
    o = parseOptions(argv, deps.readJson);
  } catch (e) {
    deps.err(`acceptance: ${e instanceof OptionsError ? e.message : "cannot read the options or the config file"}\n`);
    return 2;
  }
  let key = deps.env(o.keyEnv);
  if (o.dryRun && (key === undefined || key === "")) {
    deps.setEnv(o.keyEnv, DRY_KEY);
    key = DRY_KEY;
  }
  if (key === undefined || key === "") {
    deps.err(`acceptance: environment variable ${o.keyEnv} is not set\n`);
    return 2;
  }
  const now = deps.now ?? (() => new Date());
  const started = now();
  const code = (deps.codeVersion ?? codeVersion)();
  const budget = new Budget(o.maxUsd);
  const ctx: Ctx = { opts: o, budget, fetch: o.dryRun ? fakeModel().fetch : (deps.fetch ?? fetch), log: (l) => deps.err(`${l}\n`), secrets: [key] };
  deps.err(`acceptance: ${o.dryRun ? "DRY RUN, fake endpoint, nothing is sent" : `PAID calls to ${new URL(o.baseUrl).origin}`}; cap $${o.maxUsd}; stage ${o.stage}; results in ${o.out}\n`);
  const stages: StageResult[] = [];
  const skipped: Results["skipped"] = [];
  let failed = false;
  try {
    const plan: ("smoke" | "main" | "verifier-set")[] = o.stage === "all" ? ["smoke", "main", "verifier-set"] : [o.stage];
    for (const st of plan) {
      if (budget.stopped !== null) {
        skipped.push({ stage: st, reason: "the cap was reached" });
        continue;
      }
      if (o.stage === "all" && st !== "smoke" && stages[0]?.smoke_ok === false) {
        skipped.push({ stage: st, reason: "the smoke stage was not ok" });
        continue;
      }
      stages.push(await runStage(ctx, st));
    }
  } catch (e) {
    failed = true;
    // The name only: a library message may hold record text.
    deps.err(`acceptance: the run failed (${e instanceof Error ? e.name : "error"}); writing the results so far\n`);
  }
  const results = buildResults(o, budget, stages, skipped, started, now(), code);
  const { json, md, leaked } = render(results, ctx.secrets);
  mkdirSync(o.out, { recursive: true });
  writeFileSync(join(o.out, "results.json"), json);
  writeFileSync(join(o.out, "summary.md"), md);
  const done = stages.flatMap((s) => s.runs.filter((r) => r.status === "done"));
  const checkFailed = done.some((r) => Object.values(r.checks).some((c) => c.result === "fail"));
  // 0 needs at least one check that examined something; a run where everything was n/a proves nothing.
  const exercised = done.some((r) => Object.values(r.checks).some((c) => c.result === "pass")) || stages.every((s) => s.runs.length === 0);
  deps.out(`spent $${budget.spent.toFixed(4)} of $${o.maxUsd}; ${join(o.out, "summary.md")}\n`);
  return failed ? 4 : budget.stopped !== null ? 3 : checkFailed || !exercised || leaked || stages.some((s) => s.smoke_ok === false) ? 1 : 0;
}
