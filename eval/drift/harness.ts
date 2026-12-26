// The paid run: observations into a fresh namespace, dream rounds over it, and after each selected round the same
// questions recalled with `observed` off, also and only from the same state.
// `recall` (not TracedRecall) is used throughout: it writes nothing, so no arm can change what another one reads.
import { cpSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import { replayLog, toReplayRecord } from "../../src/alaya/index.js";
import type { Alaya } from "../../src/alaya/index.js";
import { DreamError, runDream, SYSTEM_PROMPT } from "../../src/dream/index.js";
import { failureOf, OpenAICompatDreamBackend, PROMPT_VERSION } from "../../src/dream/backends/index.js";
import { recall } from "../../src/index.js";
import { sha256Hex } from "../../src/jcs.js";
import { logDigest, LogError, LogWriter, nsDir, readLog } from "../../src/log/index.js";
import type { LockInfo } from "../../src/log/index.js";
import { LOCK_FILE } from "../../src/log/layout.js";
import { acquireLock, releaseLock } from "../../src/log/lock.js";
import type { HeldLock } from "../../src/log/lock.js";
import { idFor } from "../acceptance/options.js";
import { knownWrong, observations } from "./data.js";
import type { Data, Question } from "./data.js";
import { ANSWER_SYSTEM, appendLine, EndpointDown, JUDGE_SYSTEM, readLines } from "./model.js";
import type { Client, Step } from "./model.js";
import type { DriftOptions } from "./options.js";
import { CONTEXT, NS, observe, RECALL } from "./recall.js";
import { given, isSwapped, isWrong, normalize, scoreField, stated } from "./score.js";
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
          const propose = async (input: Parameters<typeof d.propose>[0]): Promise<unknown> => {
            const [n, before] = [client.budget.calls.length, d.usage.length];
            try {
              return await d.propose(input);
            } finally {
              client.settle(n, d.usage[before]);
            }
          };
          const report = await runDream(w, { model: d.model, propose }, { range, baseSeeds });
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
    if (isWrong(row) && q.drifted.some((d) => repeats(field, knownWrong(q, d, data.known), step.value, data))) row.known_error = true;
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
  /** Dream batches of all rounds so far, those not selected included, whose output could not be used. */
  failed_batches: number;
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
    out.failed_batches = readLines<Batch>(join(work, "dream.jsonl")).filter((b) => b.status === "failed").length;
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

/**
 * Everything that changes a request, its price or what is compared, by the flag that sets it. A resume needs all of it
 * unchanged: otherwise finished work is silently paid for again, or arms and rounds of one report were made under
 * different conditions. Only rounds may be added after the last one: they build on what is there and change none of it.
 * Not here: the cap, --timeout-ms, --concurrency and --key-env.
 */
function settingsOf(o: DriftOptions, data: Data): Record<string, unknown> {
  const s = o.shared as NonNullable<DriftOptions["shared"]>;
  const url = new URL(s.baseUrl);
  return {
    "the input files": data.digest,
    "--dry-run": s.dryRun,
    // Without what does not belong in a base URL, such as credentials: this is written to a file.
    "--base-url": url.origin + url.pathname,
    "--model": s.model,
    "--price-in": s.priceIn,
    "--price-out": s.priceOut,
    "--max-tokens": s.maxTokens,
    "--max-completion-tokens": s.maxCompletionTokens,
    "--reasoning-effort": s.reasoningEffort ?? null,
    "--answer-model": o.answerer.model,
    "--answer-price-in": o.answerer.priceIn,
    "--answer-price-out": o.answerer.priceOut,
    "--answer-max-tokens": o.answerMaxTokens,
    "--judge-model": o.judge.model,
    "--judge-price-in": o.judge.priceIn,
    "--judge-price-out": o.judge.priceOut,
    "--rounds": o.rounds.join(","),
    "--k": o.k,
    "--batch-bytes": o.batchBytes,
    "--seed": o.seed,
    "the prompts (another version of this tool)": sha256Hex(JSON.stringify([SYSTEM_PROMPT, ANSWER_SYSTEM, JUDGE_SYSTEM, ASK])),
  };
}

/** Who holds a lock with this content; null when it was a process of this machine that is gone. */
function holder(text: string): string | null {
  let who = "an unknown process";
  try {
    const { pid, host } = JSON.parse(text) as LockInfo;
    who = `process ${pid} on ${host === hostname() ? "this machine" : "another machine"}`;
    if (host === hostname() && Number.isSafeInteger(pid) && pid > 0) process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return null;
  }
  return who;
}

/**
 * Take the lock of an earlier run's work directory. Refused while a process that may be alive holds it, or the log in
 * it; a killed run leaves its locks behind, and those are no obstacle.
 */
function lockEarlier(root: string): HeldLock {
  const own = join(root, "work", LOCK_FILE);
  const taken = "--resume: another run has just taken the lock of the earlier run; nothing was sent";
  let locks: { path: string; text: string }[];
  try {
    locks = [own, join(nsDir(join(root, "work", "log"), NS), LOCK_FILE)].filter((p) => existsSync(p)).map((path) => ({ path, text: readFileSync(path, "utf8") }));
  } catch {
    // There a moment ago and gone or unreadable now: another run is moving the dead one's lock out of its way.
    throw new Error(taken);
  }
  const who = locks.map((l) => holder(l.text)).find((w) => w !== null);
  if (who !== undefined) throw new Error(`--resume: the earlier run is locked by ${who} and may still be going. If it is over (its process number may have gone to another program), delete ${locks.map((l) => l.path).join(" and ")} and resume again`);
  try {
    const dead = locks.find((l) => l.path === own);
    if (dead !== undefined) {
      // Moved, not deleted: of two processes that both saw the dead one's lock, the later could delete the earlier's new one.
      const aside = `${own}.${process.pid}`;
      renameSync(own, aside);
      if (readFileSync(aside, "utf8") !== dead.text) {
        renameSync(aside, own);
        throw new Error("taken");
      }
      rmSync(aside);
    }
    return acquireLock(root, "work", new Date());
  } catch {
    throw new Error(taken);
  }
}

/**
 * Start or go on with the work directory `out`/work, and hold it until `release`. The earlier run's directory is held
 * as well: two resumes of it at once would both pay for what it lacks. Throws a plain Error when that is not possible,
 * or when the earlier run had other inputs or settings.
 */
export function openWork(o: DriftOptions, data: Data): { work: string; release: () => void } {
  const root = o.out as string;
  const work = join(root, "work");
  const settings = settingsOf(o, data);
  if (o.resume !== undefined) {
    const before = join(o.resume, "work");
    if (!existsSync(join(before, "settings.json"))) throw new Error("--resume: no work/settings.json there. Either it is not the results directory of an earlier run, or that run was itself a resume and was cut off while copying: then resume from the run it was copying, which still has everything");
    const earlier = JSON.parse(readFileSync(join(before, "settings.json"), "utf8")) as Record<string, unknown>;
    const changed = Object.keys(settings).filter((k) => earlier[k] !== settings[k] && !(k === "--rounds" && String(settings[k]).startsWith(`${String(earlier[k])},`)));
    if (changed.length > 0) throw new Error(`--resume: the earlier run had other settings: ${changed.join(", ")}. Nothing was sent; use the same ones (--rounds may only get more rounds at its end), or start a new run without --resume, which pays for everything again`);
  }
  const held: HeldLock[] = [];
  const release = () => held.forEach(releaseLock);
  try {
    if (o.resume !== undefined) held.push(lockEarlier(o.resume));
    try {
      held.push(acquireLock(root, "work", new Date()));
    } catch (e) {
      throw e instanceof LogError ? new Error("--out is in use by another run") : e;
    }
    // Without the locks: they are not this run's. And without the settings: a directory that has them can be resumed, so
    // they come last and at once. A copy cut off before that lacks finished answers, which would be paid for again.
    if (o.resume !== undefined) cpSync(join(o.resume, "work"), work, { recursive: true, filter: (from) => basename(from) !== LOCK_FILE && basename(from) !== "settings.json" });
    writeFileSync(join(work, "settings.json.tmp"), JSON.stringify(settings));
    renameSync(join(work, "settings.json.tmp"), join(work, "settings.json"));
  } catch (e) {
    release();
    throw e;
  }
  return { work, release };
}
