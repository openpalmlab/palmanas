// The paid run: observations into a fresh namespace, dream rounds over it, and after each selected round the same
// questions recalled with `observed` off, also and only from the same state.
// `recall` (not TracedRecall) is used throughout: it writes nothing, so no arm can change what another one reads.
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { replayLog, toReplayRecord } from "../../src/alaya/index.js";
import type { Alaya } from "../../src/alaya/index.js";
import { DreamError, runDream } from "../../src/dream/index.js";
import { failureOf, OpenAICompatDreamBackend, PROMPT_VERSION } from "../../src/dream/backends/index.js";
import { recall } from "../../src/index.js";
import { logDigest, LogWriter, readLog } from "../../src/log/index.js";
import { settled } from "../acceptance/budget.js";
import { idFor } from "../acceptance/options.js";
import { knownWrong, observations } from "./data.js";
import type { Data, Question } from "./data.js";
import { appendLine, EndpointDown, readLines } from "./model.js";
import type { Client, Step } from "./model.js";
import type { DriftOptions } from "./options.js";
import { CONTEXT, NS, observe, RECALL } from "./recall.js";
import { given, isSwapped, normalize, scoreField, stated } from "./score.js";
import type { Field, Gold, Label, Row } from "./score.js";

export const ARMS = ["off", "also", "only"] as const;
export type Arm = (typeof ARMS)[number];
/** Runs of consecutive observation seqs, each about `bytes` of dream input at most (never less than one record). */
export function batches(data: Data, bytes: number): { from_seq: number; to_seq: number }[] {
  const out: { from_seq: number; to_seq: number }[] = [];
  let size = Number.POSITIVE_INFINITY;
  observations(data.corpus).forEach((o, i) => {
    // The payload plus the record's own fields in a dream input (seq, type, ts, ref): under 300 bytes.
    const n = Buffer.byteLength(JSON.stringify(o), "utf8") + 300;
    if (size + n > bytes) {
      out.push({ from_seq: i + 1, to_seq: i + 1 });
      size = 0;
    }
    (out.at(-1) as { to_seq: number }).to_seq = i + 1;
    size += n;
  });
  return out;
}

/** One finished dream batch. */
interface Batch {
  round: number;
  batch: number;
  status: "written" | "failed";
  failure?: string;
  applied: number;
  rejected: Record<string, number>;
  dropped: number;
}

export interface RoundState {
  round: number;
  /** What every arm of this round was scored on. */
  log_records: number;
  log_digest: string;
  seeds_hash: string;
  active_seeds: number;
  batches: number;
  failed: Record<string, number>;
  applied: number;
  rejected: Record<string, number>;
  dropped: number;
}

/** Failures that say nothing about the model's work: the batch is not finished, and a resume does it again. */
const TRANSIENT = new Set(["config", "network", "timeout", "http", "response", "response_too_large"]);

const add = (m: Record<string, number>, k: string, n = 1) => (m[k] = (m[k] ?? 0) + n);

/**
 * One dream round: the whole corpus is read again in the same batches, each with the active seeds that cite its
 * records as the base. (A round over seeds alone is not something palmanas does: a change must cite observations
 * that are in the data it was given.) False when the cap stopped it.
 */
async function dreamRound(client: Client, data: Data, work: string, round: number): Promise<boolean> {
  const o = client.opts;
  const s = o.shared as NonNullable<DriftOptions["shared"]>;
  const progress = join(work, "dream.jsonl");
  const w = LogWriter.open(join(work, "log"), NS);
  try {
    for (const [batch, range] of batches(data, o.batchBytes).entries()) {
      const seen = readLines<Batch>(progress).filter((b) => b.batch === batch);
      if (seen.some((b) => b.round === round)) continue;
      // Written to the log but not to the progress file: the process died in between.
      const inLog = w.log().filter((e) => e.kind === "live" && e.type === "dream" && e.payload.range.from_seq === range.from_seq).length;
      const done: Batch = { round, batch, status: "written", applied: 0, rejected: {}, dropped: 0 };
      if (inLog <= seen.filter((b) => b.status === "written").length) {
        client.budget.at = { stage: `r${round}`, run: `dream/${batch}` };
        const from = client.budget.calls.length;
        const d = new OpenAICompatDreamBackend({ baseUrl: s.baseUrl, allowExternal: s.allowExternalLlm, model: s.model, apiKeyEnv: s.keyEnv, price: { inputPerMTok: s.priceIn, outputPerMTok: s.priceOut }, timeoutMs: s.timeoutMs, maxTokens: s.maxTokens, id: idFor(s.model, "", PROMPT_VERSION), fetch: client.meter("dream", s), ...(s.maxCompletionTokens ? { maxTokensParam: "max_completion_tokens" as const } : {}) });
        const alaya = replayLog(w.log());
        const refs = new Set(w.log().slice(range.from_seq, range.to_seq + 1).map((e) => toReplayRecord(e).ref));
        const baseSeeds = alaya.seeds().filter((x) => x.state === "active" && x.edges.some((e) => refs.has(e.ref))).map((x) => x.id);
        try {
          const report = await runDream(w, { model: d.model, propose: (input) => settled(client.budget, d.usage, () => d.propose(input)) }, { range, baseSeeds });
          for (const r of report.rounds) {
            done.applied += r.applied.length;
            done.dropped += r.dropped.length;
            for (const x of r.rejected) add(done.rejected, x.rule);
          }
        } catch (e) {
          if (client.budget.calls.length === from && client.budget.stopped !== null) return false;
          if (!(e instanceof DreamError)) throw e;
          const failure = failureOf(e.cause) ?? e.code;
          if (TRANSIENT.has(failure)) throw new EndpointDown();
          Object.assign(done, { status: "failed", failure });
        } finally {
          for (let n = from; n < client.budget.calls.length; n++) client.record(n);
        }
      }
      appendLine(progress, done);
    }
  } finally {
    w.close();
  }
  return true;
}

/** Keep a copy of the log as it is after `round`; every arm of the round reads this copy. */
function keepState(work: string, round: number): string {
  const dir = join(work, "states", `r${round}`);
  if (!existsSync(dir)) {
    cpSync(join(work, "log"), `${dir}.tmp`, { recursive: true, force: true });
    renameSync(`${dir}.tmp`, dir);
  }
  return dir;
}

function describeState(work: string, dir: string, round: number, alaya: Alaya): RoundState {
  const log = readLog(dir, NS);
  const s: RoundState = { round, log_records: log.length, log_digest: logDigest(log), seeds_hash: alaya.exportHash(), active_seeds: alaya.seeds().filter((x) => x.state === "active").length, batches: 0, failed: {}, applied: 0, rejected: {}, dropped: 0 };
  for (const b of readLines<Batch>(join(work, "dream.jsonl")).filter((x) => x.round === round)) {
    s.batches++;
    if (b.failure !== undefined) add(s.failed, b.failure);
    s.applied += b.applied;
    s.dropped += b.dropped;
    for (const [k, n] of Object.entries(b.rejected)) add(s.rejected, k, n);
  }
  return s;
}

const ASK: Record<Exclude<Field, "location" | "nature">, string> = {
  speaker: "who says it: the person's name as the memory items give it",
  listener: "to whom it is said: the person's name as the memory items give it",
  order: "the labels of the question's items as a list, earliest first",
  line: "the exact words",
  answer: "a short answer",
};

/** What the answerer is told to fill in. */
export function fieldsAsked(q: Question, natures: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of q.fields) {
    if (f === "location") Object.assign(out, { chapter: "the unit it is in, as the memory items give it", page: "the page as one integer and nothing else, such as 12: the number after p, page or img in the item's image reference, not the tile and not how many pages there are" });
    else out[f] = f === "nature" ? `one of: ${natures.join(", ")}` : ASK[f];
  }
  return out;
}

/** The answerer's data: the question's text, what to fill in, and what recall returned. Nothing else of the question goes in. */
export async function answerInput(alaya: Alaya, q: Question, arm: Arm, k: number, natures: readonly string[]): Promise<{ question: string; fields: Record<string, string>; memory: string[] }> {
  const r = await recall(alaya, { text: q.prompt, observed: arm, limit: k }, CONTEXT, RECALL);
  return { question: q.prompt, fields: fieldsAsked(q, natures), memory: [...r.items.map((i) => i.content), ...(r.observed ?? []).map((o) => o.content)] };
}

const LABELS = new Set<unknown>(["correct", "drifted", "missing", "invented"]);

/** Answer and score one question in one arm; null when a step did not happen (cap or a failed call). */
async function answerOne(client: Client, data: Data, alaya: Alaya, q: Question, round: number, arm: Arm, cluster: number): Promise<Row[] | null> {
  const at = { stage: `r${round}`, run: `${arm}/${q.id}` };
  const input = await answerInput(alaya, q, arm, client.opts.k, data.natures);
  // With nothing recalled there is nothing to answer from: every field is missing, and no call is made.
  const step: Step | null = input.memory.length === 0 ? { ok: true, value: {} } : await client.ask("answerer", at, "Answer the question in the data block.", input);
  if (step === null) return null;
  const base = { id: q.id, set: q.set, stability: q.stability, kind: q.kind, cluster, round, arm };
  if (!step.ok) return q.fields.map((field) => ({ ...base, field, label: "failed" }));
  const swapped = isSwapped(q.gold, step.value, data.known);
  const rows: Row[] = [];
  for (const field of q.fields) {
    const { label, ...detail } = scoreField(field, q.gold, step.value, data.known);
    const row: Row = { ...base, field, label: label === "judge" ? "unjudged" : label, ...detail };
    if (label === "judge") {
      const j = await client.ask("judge", at, "Label the answer in the data block.", { question: q.prompt, field, reference: q.gold[field], ...(q.note === undefined ? {} : { note: q.note }), answer: step.value[field] });
      if (j === null) return null;
      row.judged = true;
      if (j.ok && LABELS.has(j.value.label)) row.label = j.value.label as Label;
    }
    if (swapped && (field === "speaker" || field === "listener")) row.swapped = true;
    if (q.drifted.some((d) => repeats(field, knownWrong(q, d), step.value, data))) row.known_error = true;
    rows.push(row);
  }
  return rows;
}

/** The answer's value of `field` is the known wrong one: the same person or text, or the same page or order by the rules a right one is scored by. */
export function repeats(field: Field, wrong: Gold, raw: Readonly<Record<string, unknown>>, data: Pick<Data, "known">): boolean {
  if (wrong[field] === undefined) return false;
  if (field === "location" || field === "order") return scoreField(field, wrong, raw, data.known).label === "correct";
  const id = (s: string) => data.known.person(s) ?? normalize(s);
  // As it stands, or without its hedge; a quoted line only as it stands.
  return [stated(raw[field]), field === "line" ? null : given(raw[field])].some((v) => v !== null && id(v) === id(wrong[field] as string));
}

export interface ArmState {
  round: number;
  arm: Arm;
  questions: number;
  /** Questions with a result; fewer than `questions` when the run stopped or calls failed. */
  answered: number;
}

export interface RunOutput {
  rows: Row[];
  states: RoundState[];
  arms: ArmState[];
}

/** The whole paid run; fills `out` as it goes, so a stop or a failure leaves what was finished. */
export async function runAll(client: Client, data: Data, work: string, out: RunOutput, log: (line: string) => void): Promise<void> {
  const o = client.opts;
  const units = [...new Set(data.questions.map((q) => q.unit))];
  const asked = data.questions.filter((q) => q.fields.length > 0);
  observe(join(work, "log"), data);
  for (let round = 0; round <= (o.rounds.at(-1) as number); round++) {
    const saved = existsSync(join(work, "states", `r${round}`));
    if (round > 0 && !saved && !(await dreamRound(client, data, work, round))) return;
    const dir = keepState(work, round);
    if (!o.rounds.includes(round)) continue;
    const alaya = replayLog(readLog(dir, NS));
    out.states.push(describeState(work, dir, round, alaya));
    for (const arm of ARMS) {
      const results: (Row[] | null)[] = [];
      let next = 0;
      const worker = async () => {
        while (next < asked.length && client.budget.stopped === null) {
          const i = next++;
          const q = asked[i] as Question;
          results[i] = await answerOne(client, data, alaya, q, round, arm, units.indexOf(q.unit));
        }
      };
      const ended = await Promise.allSettled(Array.from({ length: o.concurrency }, worker));
      const rows = results.flatMap((r) => (r == null ? [] : [r]));
      out.rows.push(...rows.flat());
      out.arms.push({ round, arm, questions: asked.length, answered: rows.length });
      log(`round ${round}, observed ${arm}: ${rows.length} of ${asked.length} questions, $${client.budget.spent.toFixed(4)} spent`);
      for (const e of ended) if (e.status === "rejected") throw e.reason;
      if (client.budget.stopped !== null) return;
    }
  }
}

/** Start or go on with the work directory `out`/work; throws a plain Error when the earlier run had other inputs or settings. */
export function openWork(o: DriftOptions, data: Data): string {
  const work = join(o.out as string, "work");
  const s = o.shared as NonNullable<DriftOptions["shared"]>;
  const settings = JSON.stringify({ inputs: data.digest, batch_bytes: o.batchBytes, k: o.k, model: s.model, max_tokens: s.maxTokens, answer_model: o.answerer.model, judge_model: o.judge.model, dry_run: s.dryRun });
  if (o.resume !== undefined) {
    const before = join(o.resume, "work");
    if (!existsSync(join(before, "settings.json"))) throw new Error("--resume is not the results directory of an earlier run");
    if (readFileSync(join(before, "settings.json"), "utf8") !== settings) throw new Error("--resume: the earlier run had other inputs, models, --k, --batch-bytes or --max-tokens");
    cpSync(before, work, { recursive: true });
  }
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "settings.json"), settings);
  return work;
}
