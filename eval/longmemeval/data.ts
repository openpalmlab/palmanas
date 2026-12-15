// LongMemEval (S, cleaned; MIT, public research dataset): download with a pinned revision and sha256, and convert
// the raw file into one JSON line per question that every arm reads. Data stays under eval/longmemeval/data/
// (gitignored): nothing of it is committed.
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** xiaowu0162/longmemeval-cleaned at this Hugging Face revision (immutable). */
export const LME_REVISION = "98d7416c24c778c2fee6e6f3006e7a073259d48f";
export const LME_FILE = "longmemeval_s_cleaned.json";
export const LME_URL = `https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/${LME_REVISION}/${LME_FILE}`;
/** sha256 of that file; equals the X-Linked-ETag Hugging Face serves for it. Any other content is refused. */
export const LME_SHA256 = "d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442";
export const LME_BYTES = 277383467;

/** Default data directory (gitignored). */
export const DATA_DIR = fileURLToPath(new URL("./data/", import.meta.url));
export const rawPath = (dataDir: string) => join(dataDir, "raw", LME_FILE);
export const questionsPath = (dataDir: string) => join(dataDir, "questions.jsonl");

export class DataError extends Error {
  override name = "DataError";
}

export interface Turn {
  role: "user" | "assistant";
  content: string;
}

export interface Session {
  id: string;
  date: string;
  turns: Turn[];
}

/** One converted question. `gold` are the evidence sessions (answer_session_ids), in the dataset's order. */
export interface Question {
  id: string;
  type: string;
  /** LongMemEval's abstention questions (id ends in `_abs`): scored like the others, also reported as a group. */
  abstention: boolean;
  question: string;
  question_date: string;
  gold: string[];
  sessions: Session[];
}

const str = (v: unknown, what: string): string => {
  if (typeof v !== "string") throw new DataError(`${what} is not a string`);
  return v;
};
const arr = (v: unknown, what: string): unknown[] => {
  if (!Array.isArray(v)) throw new DataError(`${what} is not an array`);
  return v;
};

/** Convert the raw dataset (the parsed JSON array). Throws DataError on any entry that does not have the expected shape. */
export function convert(raw: unknown): Question[] {
  const seen = new Set<string>();
  return arr(raw, "dataset").map((e, i) => {
    if (e === null || typeof e !== "object") throw new DataError(`entry ${i} is not an object`);
    const o = e as Record<string, unknown>;
    const id = str(o.question_id, `entry ${i} question_id`);
    if (seen.has(id)) throw new DataError(`duplicate question_id at entry ${i}`);
    seen.add(id);
    const ids = arr(o.haystack_session_ids, `${id} haystack_session_ids`);
    const dates = arr(o.haystack_dates, `${id} haystack_dates`);
    const sessions = arr(o.haystack_sessions, `${id} haystack_sessions`);
    if (ids.length !== sessions.length || dates.length !== sessions.length) throw new DataError(`${id}: haystack lengths differ`);
    return {
      id,
      type: str(o.question_type, `${id} question_type`),
      abstention: id.endsWith("_abs"),
      question: str(o.question, `${id} question`),
      question_date: str(o.question_date, `${id} question_date`),
      gold: arr(o.answer_session_ids, `${id} answer_session_ids`).map((g, j) => str(g, `${id} answer_session_ids[${j}]`)),
      sessions: sessions.map((s, j) => ({
        id: str(ids[j], `${id} haystack_session_ids[${j}]`),
        date: str(dates[j], `${id} haystack_dates[${j}]`),
        turns: arr(s, `${id} session ${j}`).map((t, k) => {
          const tt = t as Record<string, unknown> | null;
          const role = tt?.role;
          if (role !== "user" && role !== "assistant") throw new DataError(`${id} session ${j} turn ${k}: unknown role`);
          return { role, content: str(tt?.content, `${id} session ${j} turn ${k} content`) };
        }),
      })),
    };
  });
}

export function writeQuestions(path: string, qs: readonly Question[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, qs.map((q) => `${JSON.stringify(q)}\n`).join(""));
}

export function readQuestions(path: string): Question[] {
  if (!existsSync(path)) throw new DataError(`no converted data at ${path}: run the download and convert steps first (see eval/longmemeval/README.md)`);
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as Question);
}

/** Distinct ids of the sessions that hold at least one user turn, in haystack order: what every arm can rank. */
export function rankableSessions(q: Question): string[] {
  const out: string[] = [];
  for (const s of q.sessions) if (s.turns.some((t) => t.role === "user") && !out.includes(s.id)) out.push(s.id);
  return out;
}

export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * Put the raw file in place: from `from` (a local copy) or by downloading LME_URL. Either way the bytes must hash to
 * LME_SHA256, checked before the file is kept. Returns where it is.
 */
export async function fetchRaw(dataDir: string, from: string | undefined, log: (s: string) => void): Promise<string> {
  const dest = rawPath(dataDir);
  mkdirSync(dirname(dest), { recursive: true });
  if (existsSync(dest) && sha256File(dest) === LME_SHA256) {
    log(`already present and verified: ${LME_FILE}`);
    return dest;
  }
  const tmp = `${dest}.part`;
  rmSync(tmp, { force: true });
  const hash = createHash("sha256");
  let bytes = 0;
  const out = createWriteStream(tmp);
  const put = (chunk: Uint8Array): Promise<void> => {
    bytes += chunk.byteLength;
    if (bytes > LME_BYTES) throw new DataError(`more than the expected ${LME_BYTES} bytes`);
    hash.update(chunk);
    return new Promise((res, rej) => out.write(chunk, (e) => (e ? rej(e) : res())));
  };
  try {
    if (from !== undefined) {
      await put(readFileSync(from));
    } else {
      log(`downloading ${LME_URL}`);
      const r = await fetch(LME_URL);
      if (!r.ok || r.body === null) throw new DataError(`download failed: HTTP ${r.status}`);
      for await (const chunk of r.body) await put(chunk as Uint8Array);
    }
    await new Promise<void>((res, rej) => out.end((e?: Error | null) => (e ? rej(e) : res())));
    const got = hash.digest("hex");
    if (got !== LME_SHA256) throw new DataError(`sha256 mismatch: got ${got}, expected ${LME_SHA256}`);
    renameSync(tmp, dest);
  } catch (e) {
    out.destroy();
    rmSync(tmp, { force: true });
    throw e;
  }
  log(`verified sha256 ${LME_SHA256} (${bytes} bytes)`);
  return dest;
}
