// The inputs: corpus, questions, regression set, aliases (formats: ./README.md). Everything is checked before anything
// runs; a problem names the record's id or line and the rule, never what the record says.
import { readFileSync } from "node:fs";
import { isTimestamp } from "../../src/conditions/parse.js";
import { hasLoneSurrogate } from "../../src/conditions/text.js";
import { sha256Hex } from "../../src/jcs.js";
import type { ObservationPayload } from "../../src/log/index.js";
import { normalize, orderOf, pageOf, scoreField, stated } from "./score.js";
import type { Field, Gold, Known } from "./score.js";

export const KINDS = ["quote_speaker", "audio_speaker", "locate", "plot", "beat_order", "line_scene", "scene_order", "quote_text", "speech_nature"] as const;
export type Kind = (typeof KINDS)[number];
export const MODALITIES = ["text", "audio", "image", "video", "plot"] as const;
export const STABILITIES = ["volatile", "control"] as const;

export interface CorpusRecord {
  id: string;
  unit: string;
  order: number;
  occurred_at: string;
  text: string;
  speaker?: string;
  listener?: string;
  place?: string;
  image?: string;
}

export interface Question {
  id: string;
  set: "main" | "regression";
  unit: string;
  modality: (typeof MODALITIES)[number];
  kind: Kind;
  stability: (typeof STABILITIES)[number];
  prompt: string;
  gold: Gold;
  /** Fields scored; empty when the answer lacks what its kind needs. */
  fields: Field[];
  /** Corpus records that hold the answer; empty when there is no link. */
  links: string[];
  drifted: unknown[];
  /** `evidence.note`, for the judge only. */
  note?: string;
}

export interface Data {
  corpus: CorpusRecord[];
  questions: Question[];
  known: Known;
  /** The values `speech_nature` answers take, given to the answerer as the closed list to choose from. */
  natures: string[];
  /** Every text no result may hold. */
  texts: string[];
  /** sha256 over the input files. */
  digest: string;
}

export interface Paths {
  corpus: string;
  questions: string;
  regression?: string;
  aliases?: string;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && normalize(v) !== "";
const ID = /^[\p{L}\p{N}][\p{L}\p{N}._:#/-]{0,127}$/u;
const CORPUS_KEYS = new Set(["id", "unit", "order", "occurred_at", "sequence", "text", "speaker", "listener", "place", "image"]);
/** `sequence` n is n minutes after this. */
const EPOCH = Date.UTC(2000, 0, 1);
const MAX_SEQUENCE = 10_000_000;
/** Longest `unit`, `speaker`, `listener`, `place` and `image`; with the longest `text`, an observation still fits the log. */
const MAX_FIELD = 1024;
const ABSOLUTE = /^(?:[a-z]:|[\\/~]|[a-z]+:\/\/)/i;

/** The log refuses such a string. */
const BROKEN = "a text holds half of a surrogate pair (a character cut in two)";

/** Every string inside a JSON value. */
const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(strings) : isObj(v) ? Object.values(v).flatMap(strings) : []);

/** The scored fields of an answer object by kind, from its known keys; empty when what the kind needs is missing. */
export function goldOf(kind: Kind, a: Obj, unit: string): Gold {
  const s = (...keys: string[]) => keys.map((k) => a[k]).find((v): v is string => text(v) && stated(v) !== null);
  const one = (field: "speaker" | "line" | "nature" | "answer", v: string | undefined): Gold => (v === undefined ? {} : { [field]: v });
  switch (kind) {
    case "quote_speaker": {
      const [speaker, listener] = [s("speaker"), s("listener")];
      return speaker === undefined ? {} : { speaker, ...(listener === undefined ? {} : { listener }) };
    }
    case "audio_speaker":
      return one("speaker", s("speaker"));
    case "locate": {
      const page = pageOf(a.img ?? a.page);
      const chapter = stated(a.chapter ?? unit);
      return page === null || chapter === null ? {} : { location: { chapter, page } };
    }
    case "beat_order":
    case "scene_order": {
      const order = orderOf(a.order);
      return order === null || order.length < 2 || new Set(order).size < order.length ? {} : { order };
    }
    case "quote_text":
      // Any words can be a line, "I don't know" too.
      return one("line", [a.line, a.answer].find(text));
    case "speech_nature":
      return one("nature", s("nature", "answer"));
    default:
      return one("answer", s("answer", "scene"));
  }
}

/**
 * One listed wrong answer of a question, as the wrong values of its scored fields. A field in which it agrees with
 * the source is left out: that part was not the error. Empty when no wrong value can be read from it.
 */
export function knownWrong(q: Pick<Question, "fields" | "gold">, d: unknown, known: Known): Gold {
  const out: Gold = {};
  for (const f of q.fields) {
    const one: Gold = {};
    if (f === "location") Object.assign(one, isObj(d) ? goldOf("locate", d, q.gold.location?.chapter ?? "") : {});
    else if (f === "order") Object.assign(one, goldOf("scene_order", isObj(d) ? d : { order: d }, ""));
    else {
      // A bare string is the speaker, the line or the answer; never the listener.
      const v = !isObj(d) ? (f === "listener" ? undefined : d) : f === "speaker" || f === "listener" ? d[f] : (d[f] ?? d.answer);
      if (typeof v === "string") one[f] = v;
    }
    if (scoreField(f, q.gold, { ...one, ...one.location }, known).label !== "correct") Object.assign(out, one);
  }
  return out;
}

/** The corpus records a question's evidence points at, inside its unit: `path` ends with the record's image, or `srt_index` is its order. */
function linkByEvidence(evidence: unknown, unit: string, records: readonly CorpusRecord[]): string[] {
  const out = new Set<string>();
  for (const e of Array.isArray(evidence) ? evidence : [evidence]) {
    if (!isObj(e)) continue;
    const paths = strings(e.path).map((p) => `/${p.replaceAll("\\", "/")}`);
    const index = new Set((Array.isArray(e.srt_index) ? (e.srt_index as unknown[]) : [e.srt_index]).flatMap((x) => (Number.isSafeInteger(x) || (typeof x === "string" && /^\d+$/.test(x)) ? [Number(x)] : [])));
    for (const r of records) if (r.unit === unit && (paths.some((p) => r.image !== undefined && p.endsWith(`/${r.image}`)) || index.has(r.order))) out.add(r.id);
  }
  return [...out];
}

/** Read and check the inputs. `data` is null when there is any problem. */
export function loadData(paths: Paths, now: Date = new Date()): { data: Data | null; problems: string[]; ignored: number } {
  const problems: string[] = [];
  const hash: string[] = [];
  const read = (path: string): string => {
    const s = readFileSync(path, "utf8");
    hash.push(sha256Hex(s));
    return s;
  };
  /** The objects of a JSONL file with a usable id not seen before in it, each with a function to report a problem. */
  const records = (path: string, name: string, seen: Set<string>): { o: Obj; id: string; bad: (why: string) => void }[] =>
    read(path)
      .replace(/^\uFEFF/, "")
      .split(/\r?\n/)
      .flatMap((line, i) => {
        if (line.trim() === "") return [];
        let o: unknown;
        try {
          o = JSON.parse(line);
        } catch {
          o = undefined;
        }
        const at = `${name} line ${i + 1}`;
        if (!isObj(o)) return problems.push(`${at}: not a JSON object`), [];
        const id = o.id;
        if (typeof id !== "string" || !ID.test(id)) return problems.push(`${at}: id must be 1..128 letters, digits and ._:#/-`), [];
        if (seen.has(id)) return problems.push(`${at}: id ${id} is used twice`), [];
        seen.add(id);
        return [{ o, id, bad: (why: string) => void problems.push(`${name} ${id}: ${why}`) }];
      });

  const corpus: CorpusRecord[] = [];
  const places = new Set<string>();
  const byId = new Set<string>();
  for (const { o, bad } of records(paths.corpus, "corpus", byId)) {
    if (Object.keys(o).some((k) => !CORPUS_KEYS.has(k))) bad(`unknown field; the fields are ${[...CORPUS_KEYS].join(", ")}`);
    const unit = typeof o.unit === "number" ? String(o.unit) : o.unit;
    if (!text(unit)) bad("unit is missing");
    if (!Number.isSafeInteger(o.order)) bad("order must be an integer");
    if (places.has(`${String(unit)} ${String(o.order)}`)) bad("unit and order are used twice");
    places.add(`${String(unit)} ${String(o.order)}`);
    if (typeof o.text !== "string" || o.text.trim() === "" || o.text.length > 8192) bad("text must be 1..8192 characters");
    for (const k of ["speaker", "listener", "place", "image"]) if (o[k] !== undefined && !text(o[k])) bad(`${k} must be text when given`);
    for (const k of ["unit", "speaker", "listener", "place", "image"]) if (typeof o[k] === "string" && o[k].length > MAX_FIELD) bad(`${k} must be at most ${MAX_FIELD} characters`);
    if (strings(o).some(hasLoneSurrogate)) bad(BROKEN);
    // It is stored and sent to the model as text, so it must not tell where the files are.
    if (typeof o.image === "string" && ABSOLUTE.test(o.image)) bad("image must be a relative reference, not an absolute path");
    const seq = o.sequence;
    let when = "";
    if ((o.occurred_at === undefined) === (seq === undefined)) bad("give either occurred_at or sequence");
    else if (seq !== undefined) {
      if (Number.isSafeInteger(seq) && (seq as number) >= 0 && (seq as number) <= MAX_SEQUENCE) when = new Date(EPOCH + (seq as number) * 60_000).toISOString();
      else bad(`sequence must be an integer in 0..${MAX_SEQUENCE}`);
    } else if (typeof o.occurred_at === "string" && isTimestamp(o.occurred_at) && o.occurred_at <= now.toISOString()) when = o.occurred_at;
    else bad("occurred_at must be a YYYY-MM-DDTHH:MM:SS.sssZ timestamp, not in the future");
    corpus.push({ ...(o as unknown as CorpusRecord), unit: String(unit), occurred_at: when });
  }
  if (corpus.length === 0) problems.push("corpus: no records");

  const questions: Question[] = [];
  const hidden: string[] = [];
  const seen = new Set<string>();
  const QUESTION_KEYS = new Set(["id", "unit", "source", "modality", "kind", "stability", "prompt", "answer", "evidence", "confidence", "gold", "drifted_answer", "cause"]);
  let ignored = 0;
  for (const set of ["main", "regression"] as const) {
    const path = set === "main" ? paths.questions : paths.regression;
    if (path === undefined) continue;
    for (const { o, id, bad } of records(path, set === "main" ? "questions" : "regression", seen)) {
      ignored += Object.keys(o).filter((k) => !QUESTION_KEYS.has(k)).length;
      const unit = typeof o.unit === "number" ? String(o.unit) : o.unit;
      const before = problems.length;
      if (!text(unit)) bad("unit is missing");
      for (const [k, allowed] of [["kind", KINDS], ["modality", MODALITIES], ["stability", STABILITIES]] as const) if (!(allowed as readonly unknown[]).includes(o[k])) bad(`${k} must be one of ${allowed.join(", ")}`);
      if (!text(o.prompt) || o.prompt.length > 8192) bad("prompt must be 1..8192 characters");
      if (!isObj(o.answer)) bad("answer must be an object");
      if (o.gold !== undefined && !(Array.isArray(o.gold) && o.gold.every((g) => typeof g === "string" && byId.has(g)))) bad("gold must be a list of corpus ids");
      if (o.drifted_answer !== undefined && !Array.isArray(o.drifted_answer)) bad("drifted_answer must be a list");
      if (strings([o.unit, o.prompt, o.answer, o.evidence, o.drifted_answer]).some(hasLoneSurrogate)) bad(BROKEN);
      if (problems.length > before) continue;
      const gold = goldOf(o.kind as Kind, o.answer as Obj, unit as string);
      const note = isObj(o.evidence) && text(o.evidence.note) ? { note: o.evidence.note } : {};
      questions.push({
        id,
        set,
        unit: unit as string,
        kind: o.kind as Kind,
        modality: o.modality as Question["modality"],
        stability: o.stability as Question["stability"],
        prompt: o.prompt as string,
        gold,
        fields: Object.keys(gold) as Field[],
        links: (o.gold as string[] | undefined) ?? linkByEvidence(o.evidence, unit as string, corpus),
        drifted: (o.drifted_answer as unknown[] | undefined) ?? [],
        ...note,
      });
      hidden.push(...strings([o.prompt, o.answer, o.evidence, o.drifted_answer]));
    }
  }
  if (questions.length === 0) problems.push("questions: no usable question");

  const names = [...corpus.flatMap((r) => [r.speaker, r.listener]), ...questions.flatMap((q) => [q.gold.speaker, q.gold.listener])].filter(text);
  const people = new Map<string, string>();
  if (paths.aliases !== undefined) {
    let a: unknown;
    try {
      a = JSON.parse(read(paths.aliases));
    } catch {
      a = undefined;
    }
    if (!isObj(a) || !Object.entries(a).every(([k, v]) => text(k) && text(v) && !hasLoneSurrogate(k) && !hasLoneSurrogate(v))) problems.push("aliases: must be a JSON object of name to person id");
    else
      for (const [name, id] of Object.entries(a as Record<string, string>)) {
        // An id is itself a name of its person.
        for (const n of [name, id]) {
          if ((people.get(normalize(n)) ?? normalize(id)) !== normalize(id)) problems.push("aliases: one name (width, case and punctuation aside) has two person ids");
          people.set(normalize(n), normalize(id));
        }
        names.push(name);
      }
  }
  for (const n of names) if (!people.has(normalize(n))) people.set(normalize(n), normalize(n));
  const texts = [...new Set([...corpus.flatMap((r) => [r.text, r.place]), ...names, ...hidden].filter(text))];
  const natures = [...new Set(questions.flatMap((q) => q.gold.nature ?? []))].sort();
  const known: Known = { person: (n) => people.get(normalize(n)), lines: corpus.map((r) => r.text) };
  return { data: problems.length > 0 ? null : { corpus, questions, known, natures, texts, digest: sha256Hex(hash.join("\n")) }, problems, ignored };
}

/** What memory gets for one record: where it is, who speaks to whom, and the words. File channel: a transcript, never the user's own statement. */
export function observation(r: CorpusRecord, session: string): ObservationPayload {
  const where = [`unit ${r.unit}`, `order ${r.order}`, ...(r.image === undefined ? [] : [`image ${r.image}`]), ...(r.place === undefined ? [] : [`place ${r.place}`])].join(" | ");
  const who = r.speaker === undefined ? "" : `${r.speaker}${r.listener === undefined ? "" : ` -> ${r.listener}`}: `;
  return { channel: "file", session, content: `[${where}] ${who}"${r.text}"`, occurred_at: r.occurred_at };
}

/** One observation per record in file order, one session per unit. */
export function observations(corpus: readonly CorpusRecord[]): ObservationPayload[] {
  const units = [...new Set(corpus.map((r) => r.unit))];
  const session = new Map(units.map((u, i) => [u, `u${i + 1}`]));
  return corpus.map((r) => observation(r, session.get(r.unit) as string));
}

/** Counts of `items` by a key, keys sorted. */
export function tally<T>(items: readonly T[], key: (x: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of items.map(key).sort()) out[k] = (out[k] ?? 0) + 1;
  return out;
}
