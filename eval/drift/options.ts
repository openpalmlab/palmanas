// Options of the drift eval. See ./README.md.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkOut, OptionsError, outsideRepo } from "../acceptance/options.js";
import type { Paths } from "./data.js";

export { OptionsError };

export const COMMANDS = ["validate", "recall"] as const;
const INPUTS = ["corpus", "questions", "regression", "aliases"] as const;
/** The invented sample, the only input inside the repository. */
export const SAMPLE = join(dirname(fileURLToPath(import.meta.url)), "sample");

export interface DriftOptions {
  command: (typeof COMMANDS)[number];
  paths: Paths;
  /** Results directory of `recall`. */
  out?: string;
}

export function parseDrift(argv: readonly string[]): DriftOptions {
  const command = argv[0] as DriftOptions["command"];
  if (!COMMANDS.includes(command)) throw new OptionsError(`the first argument must be one of ${COMMANDS.join(", ")}`);
  const allowed: readonly string[] = command === "recall" ? [...INPUTS, "out"] : INPUTS;
  const m = new Map<string, string>();
  let sample = false;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--sample") {
      sample = true;
      continue;
    }
    const name = a.startsWith("--") ? a.slice(2) : "";
    if (!allowed.includes(name)) throw new OptionsError(`unknown argument ${JSON.stringify(a.slice(0, 40))} for ${command}`);
    const v = argv[++i];
    if (v === undefined) throw new OptionsError(`${a} needs a value`);
    if (m.has(name)) throw new OptionsError(`${a} given more than once`);
    m.set(name, v);
  }

  const paths: Partial<Paths> = {};
  for (const name of INPUTS) {
    const v = m.get(name);
    if (sample && v !== undefined) throw new OptionsError(`--${name} cannot be given with --sample`);
    if (sample) paths[name] = join(SAMPLE, name === "aliases" ? "aliases.json" : `${name}.jsonl`);
    else if (v !== undefined) paths[name] = outsideRepo(v, `--${name} must be outside the repository: test material is never kept in it`);
  }
  const { corpus, questions, ...rest } = paths;
  if (corpus === undefined || questions === undefined) throw new OptionsError("--corpus and --questions are required (or --sample, the invented sample)");
  const out = m.get("out");
  if (command === "recall" && out === undefined) throw new OptionsError("--out is required");
  return { command, paths: { corpus, questions, ...rest }, ...(out === undefined ? {} : { out: checkOut(out) }) };
}
