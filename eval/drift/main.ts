// Entry of the drift eval (run by ./run.mjs). Exit codes: 0 done, 1 the inputs have problems, no question is linked
// or a report needed redacting, 2 usage.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { replayLog } from "../../src/alaya/index.js";
import { readLog } from "../../src/log/index.js";
import { codeVersion } from "../acceptance/version.js";
import type { CodeVersion } from "../acceptance/version.js";
import { loadData } from "./data.js";
import type { Question } from "./data.js";
import { OptionsError, parseDrift } from "./options.js";
import type { DriftOptions } from "./options.js";
import { measureRecall, NS, observe, recallSummary } from "./recall.js";
import { cleanJson, describeInputs, redactor } from "./report.js";

export interface Deps {
  out: (s: string) => void;
  err: (s: string) => void;
  /** Which code this is; default `codeVersion()`, git on this repository. */
  codeVersion?: () => CodeVersion;
}

export async function main(argv: readonly string[], deps: Deps): Promise<number> {
  const say = (s: string) => deps.err(`drift: ${s}\n`);
  let o: DriftOptions;
  try {
    o = parseDrift(argv);
  } catch (e) {
    say(e instanceof OptionsError ? e.message : "cannot read the options");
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
    deps.out(`${JSON.stringify({ ...describeInputs(data), ignored_question_fields: ignored, unscorable_ids: ids((q) => q.fields.length === 0), unlinked_ids: ids((q) => q.links.length === 0) }, null, 1)}\n`);
    return 0;
  }

  const outDir = o.out as string;
  const root = join(outDir, "work", "log");
  observe(root, data);
  const code = (deps.codeVersion ?? codeVersion)();
  const hits = await measureRecall(replayLog(readLog(root, NS)), data);
  const r = redactor(data.texts);
  writeFileSync(join(outDir, "results.json"), cleanJson({ harness: "palmanas-drift@1", code, inputs: describeInputs(data), rows: hits }, r.clean));
  writeFileSync(join(outDir, "summary.md"), `${r.clean(recallSummary(hits, data, code))}\n`);
  if (r.leaked()) say("a text of the inputs was found in the report and replaced");
  deps.out(`${join(outDir, "summary.md")}\n`);
  return r.leaked() || hits.length === 0 ? 1 : 0;
}
