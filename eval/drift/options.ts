// Options of the drift eval. Its own flags are read here; everything `run` shares with the acceptance harness
// (endpoint, key variable, prices, cap, consent, --out, --dry-run, --config) goes through that harness's
// parseOptions, so the rules are the same ones. See ./README.md.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkOut, num, OptionsError, outsideRepo, parseOptions } from "../acceptance/options.js";
import type { Options } from "../acceptance/options.js";
import type { Paths } from "./data.js";

export { OptionsError };

export const COMMANDS = ["validate", "recall", "run"] as const;
const OWN = new Set(["corpus", "questions", "regression", "aliases", "resume", "rounds", "k", "batch-bytes", "seed", "concurrency", "answer-model", "answer-price-in", "answer-price-out", "answer-max-tokens", "judge-model", "judge-price-in", "judge-price-out"]);
/** Flags of the acceptance harness that mean nothing here. */
const REFUSED = /^--(?:stage|repeats|.*verifier.*)$/;
/** The invented sample, the only input inside the repository. */
export const SAMPLE = join(dirname(fileURLToPath(import.meta.url)), "sample");

export interface ModelChoice {
  model: string;
  priceIn: number;
  priceOut: number;
}

export interface DriftOptions {
  command: (typeof COMMANDS)[number];
  paths: Paths;
  /** Results directory (`recall`, `run`). */
  out?: string;
  /** `run`: the directory of an earlier run to go on from. */
  resume?: string;
  rounds: number[];
  k: number;
  batchBytes: number;
  seed: number;
  concurrency: number;
  answerer: ModelChoice;
  judge: ModelChoice;
  answerMaxTokens: number;
  /** `run` only. */
  shared?: Options;
}

/** Names the flag at most: what else was typed there may be a key. */
const unknown = (a: string, command: string): OptionsError => new OptionsError(`unknown argument ${/^--[a-z-]+/.exec(a)?.[0] ?? "that is not a flag"} for ${command}`);

function sharedOptions(argv: readonly string[], readJson: (path: string) => unknown): Options {
  try {
    return parseOptions([...argv, "--stage", "all"], readJson);
  } catch (e) {
    const typed = e instanceof OptionsError ? /^unknown argument (".*)$/s.exec(e.message)?.[1] : undefined;
    throw typed === undefined ? e : unknown(JSON.parse(typed) as string, "run");
  }
}

export function parseDrift(argv: readonly string[], readJson: (path: string) => unknown): DriftOptions {
  const command = argv[0] as DriftOptions["command"];
  if (!COMMANDS.includes(command)) throw new OptionsError(`the first argument must be one of ${COMMANDS.join(", ")}`);
  const own = new Map<string, string>();
  const rest: string[] = [];
  let sample = false;
  let paid = false;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i] as string;
    const name = a.startsWith("--") ? a.slice(2) : "";
    if (a === "--sample") sample = true;
    else if (a === "--paid") paid = true;
    else if (OWN.has(name)) {
      const v = argv[++i];
      if (v === undefined) throw new OptionsError(`${a} needs a value`);
      if (own.has(name)) throw new OptionsError(`${a} given more than once`);
      own.set(name, v);
    } else if (REFUSED.test(a)) throw new OptionsError(`${a} has no meaning here`);
    else rest.push(a);
  }

  const input = (name: string): string | undefined => {
    const v = own.get(name);
    if (v !== undefined && sample) throw new OptionsError(`--${name} cannot be given with --sample`);
    return v === undefined ? undefined : outsideRepo(v, `--${name} must be outside the repository: test material is never kept in it`);
  };
  const [corpus, questions, regression, aliases] = ["corpus", "questions", "regression", "aliases"].map(input);
  if (!sample && (corpus === undefined || questions === undefined)) throw new OptionsError("--corpus and --questions are required (or --sample, the invented sample)");
  const paths: Paths = sample
    ? { corpus: join(SAMPLE, "corpus.jsonl"), questions: join(SAMPLE, "questions.jsonl"), regression: join(SAMPLE, "regression.jsonl"), aliases: join(SAMPLE, "aliases.json") }
    : { corpus: corpus as string, questions: questions as string, ...(regression === undefined ? {} : { regression }), ...(aliases === undefined ? {} : { aliases }) };

  const int = (name: string, dflt: number, lo: number, hi: number) => num(own.get(name) ?? String(dflt), name, lo, hi, true);
  const rounds = (own.get("rounds") ?? "0,1,2,4").split(",").map((r) => num(r, "rounds", 0, 8, true));
  if (rounds.some((r, i) => i > 0 && r <= (rounds[i - 1] as number))) throw new OptionsError("--rounds must be a rising list such as 0,1,2,4");

  let shared: Options | undefined;
  let out: string | undefined;
  if (paid && command !== "run") throw new OptionsError(`--paid has no meaning for ${command}`);
  if (command === "run") {
    // Its --stage has no meaning here, but it is required there.
    shared = sharedOptions(rest, readJson);
    out = shared.out;
    // Only on the command line, never in a config file: whoever starts a run that costs money says so then.
    if (paid === shared.dryRun) throw new OptionsError(paid ? "--paid and --dry-run exclude each other" : "run makes paid calls: it needs --paid (or --dry-run, which sends nothing)");
  } else if (command === "recall" && rest.length === 2 && rest[0] === "--out") out = checkOut(rest[1] as string);
  else if (rest.length > 0) throw unknown(rest[0] as string, command);
  else if (command === "recall") throw new OptionsError("--out is required");

  const lo = shared?.dryRun === false ? 1e-9 : 0;
  const choice = (role: "answer" | "judge", dflt: ModelChoice): ModelChoice => {
    const model = own.get(`${role}-model`) ?? dflt.model;
    // A price is only known for the model it was given for: with a wrong one the cap would mean nothing.
    const price = (side: "in" | "out", known: number): number => {
      const name = `${role}-price-${side}`;
      const v = own.get(name);
      if (v === undefined && model !== dflt.model) throw new OptionsError(`--${name} is required: --${role}-model is another model, and its price is not known`);
      return num(v ?? String(known), name, lo, 1e4);
    };
    return { model, priceIn: price("in", dflt.priceIn), priceOut: price("out", dflt.priceOut) };
  };
  const answerer = choice("answer", { model: shared?.model ?? "", priceIn: shared?.priceIn ?? 0, priceOut: shared?.priceOut ?? 0 });
  const resume = own.get("resume");
  return {
    command,
    paths,
    rounds,
    k: int("k", 10, 1, 256),
    batchBytes: int("batch-bytes", 65536, 1024, 250_000),
    seed: int("seed", 20261225, 0, 0xffffffff),
    concurrency: int("concurrency", 4, 1, 16),
    answerer,
    judge: choice("judge", answerer),
    answerMaxTokens: int("answer-max-tokens", 2048, 16, 100_000),
    ...(out === undefined ? {} : { out }),
    ...(resume === undefined ? {} : { resume: outsideRepo(resume, "--resume must be outside the repository: results are never kept in it") }),
    ...(shared === undefined ? {} : { shared }),
  };
}
