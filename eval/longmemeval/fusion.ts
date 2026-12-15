// Fusion study for the observed column (`npm run eval:lme -- fusion --split tune`). Per question it builds the
// same log as the palmanas arms, takes the keyword list recall's observed column computes (BM25 over the
// sanitized question, cut to 256) and the vector list `vectorFuse` computes (cosine to all-MiniLM-L6-v2 vectors,
// above 0, cut to 256), and ranks the sessions under several fusion rules side by side, offline. `current` is
// recall's rule up to rrf@1 (user-tier keyword hits first, in keyword order; here every observation is user tier);
// `kwfirst-wrrf-v4` is the rule recall ships since rrf@2 (`vectorFuse`). Vectors
// are kept per question under data/vectors/ (gitignored), so a second run embeds nothing.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replayLog } from "../../src/alaya/index.js";
import type { LiveObservation } from "../../src/alaya/index.js";
import type { Embedder } from "../../src/index.js";
import { LogWriter } from "../../src/log/index.js";
import { bm25Rank, byRank, terms } from "../../src/recall/bm25.js";
import type { Candidate } from "../../src/recall/bm25.js";
import { sanitizeQuery } from "../../src/recall/sanitize.js";
import { fuse, RRF_K } from "../../src/recall/vector.js";
import type { Question } from "./data.js";
import { scoreQuestion } from "./metrics.js";
import type { QuestionResult } from "./metrics.js";
import { observations, RECALL_LIMIT } from "./palmanas.js";

/** A fusion rule: the keyword list and the vector list (each ranked, at most 256) to one ranked list. */
export type FusionRule = (kw: readonly Candidate[], vec: readonly Candidate[], query: string, content: ReadonlyMap<string, string>) => Candidate[];

/** Candidates in `first` (keyword order) ahead of the RRF ranking of the rest: `vectorFuse`'s shape. */
function keywordFirst(kw: readonly Candidate[], vec: readonly Candidate[], first: (c: Candidate, rank: number) => boolean): Candidate[] {
  const out: Candidate[] = [];
  const kept = new Set<string>();
  kw.forEach((c, i) => {
    if (!first(c, i)) return;
    kept.add(c.seed_id);
    out.push({ seed_id: c.seed_id, score: 1 + 1 / (RRF_K + i + 1) });
  });
  for (const c of fuse([kw, vec], Number.POSITIVE_INFINITY)) if (!kept.has(c.seed_id)) out.push(c);
  return out;
}

/** RRF with a weight per list: score = wk / (K + keyword rank) + wv / (K + vector rank). */
export function weightedRrf(kw: readonly Candidate[], vec: readonly Candidate[], wk: number, wv: number): Candidate[] {
  const score = new Map<string, number>();
  kw.forEach((c, i) => score.set(c.seed_id, (score.get(c.seed_id) ?? 0) + wk / (RRF_K + i + 1)));
  vec.forEach((c, i) => score.set(c.seed_id, (score.get(c.seed_id) ?? 0) + wv / (RRF_K + i + 1)));
  return [...score].map(([seed_id, s]) => ({ seed_id, score: s })).sort(byRank);
}

/** Every keyword hit ahead of every other candidate, each part in the order of `fused`. */
function hitsFirst(kw: readonly Candidate[], fused: readonly Candidate[]): Candidate[] {
  const hits = new Set(kw.map((c) => c.seed_id));
  return [...fused.filter((c) => hits.has(c.seed_id)).map((c) => ({ ...c, score: 1 + c.score })), ...fused.filter((c) => !hits.has(c.seed_id))];
}

/** Share of the query's distinct terms that occur in a text. */
export function coverage(query: string, text: string): number {
  const q = new Set(terms(query));
  if (q.size === 0) return 0;
  const t = new Set(terms(text));
  let hit = 0;
  for (const x of q) if (t.has(x)) hit++;
  return hit / q.size;
}

/** The rules compared. `kwfirst-wrrf-v4` must equal what recall returns since rrf@2 (checked against the palmanas-fused arm); `current` is the rrf@1 rule. */
export const RULES: Record<string, FusionRule> = {
  bm25: (kw) => [...kw],
  vector: (_kw, vec) => [...vec],
  current: (kw, vec) => keywordFirst(kw, vec, () => true),
  rrf: (kw, vec) => fuse([kw, vec], Number.POSITIVE_INFINITY),
  // The current rule's guarantee (every user-tier keyword hit ahead of every other candidate) with the keyword
  // hits ordered among themselves by RRF, so vectors can reorder user facts but never push one out.
  "kwfirst-rrf": (kw, vec) => hitsFirst(kw, weightedRrf(kw, vec, 1, 1)),
  "kwfirst-wrrf-v2": (kw, vec) => hitsFirst(kw, weightedRrf(kw, vec, 1, 2)),
  "kwfirst-wrrf-v4": (kw, vec) => hitsFirst(kw, weightedRrf(kw, vec, 1, 4)),
  "wrrf-v0.5": (kw, vec) => weightedRrf(kw, vec, 1, 0.5),
  "wrrf-v2": (kw, vec) => weightedRrf(kw, vec, 1, 2),
  "wrrf-v4": (kw, vec) => weightedRrf(kw, vec, 1, 4),
  "kwfirst-score0.5": (kw, vec) => keywordFirst(kw, vec, (c) => c.score >= 0.5 * (kw[0]?.score ?? 0)),
  "kwfirst-score0.8": (kw, vec) => keywordFirst(kw, vec, (c) => c.score >= 0.8 * (kw[0]?.score ?? 0)),
  "kwfirst-cover0.5": (kw, vec, q, content) => keywordFirst(kw, vec, (c) => coverage(q, content.get(c.seed_id) ?? "") >= 0.5),
  "kwfirst-cover0.8": (kw, vec, q, content) => keywordFirst(kw, vec, (c) => coverage(q, content.get(c.seed_id) ?? "") >= 0.8),
};

/** The question's live observations, from a log built exactly as the palmanas arms build it. */
function liveObservations(q: Question): { docs: LiveObservation[]; back: Map<string, string> } {
  const { payloads, alias } = observations(q);
  const root = mkdtempSync(join(tmpdir(), "palmanas-lme-"));
  try {
    const w = LogWriter.open(root, "lme");
    try {
      w.appendObservations(payloads);
      return { docs: replayLog(w.log()).liveObservations(), back: new Map([...alias].map(([id, a]) => [a, id])) };
    } finally {
      w.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const pack = (v: readonly number[]) => Buffer.from(new Float32Array(v).buffer).toString("base64");
const unpack = (s: string) => new Float32Array(new Uint8Array(Buffer.from(s, "base64")).buffer);

/** Vectors of `texts` (by sha256), from data/vectors/<id>.json or the embedder (batches of 128, as recall sends). */
async function vectorsFor(dir: string, id: string, texts: readonly string[], embedder: Embedder): Promise<Map<string, Float32Array>> {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.json`);
  const stored: Record<string, string> = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, string>) : {};
  const missing = [...new Set(texts.map(sha))].filter((h) => stored[h] === undefined);
  if (missing.length > 0) {
    const byHash = new Map(texts.map((t) => [sha(t), t]));
    for (let i = 0; i < missing.length; i += 128) {
      const batch = missing.slice(i, i + 128);
      const vs = await embedder.embed(batch.map((h) => byHash.get(h) as string));
      batch.forEach((h, k) => (stored[h] = pack(vs[k] as number[])));
    }
    writeFileSync(path, JSON.stringify(stored));
  }
  return new Map(Object.entries(stored).map(([h, s]) => [h, unpack(s)]));
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += (a[i] as number) * (b[i] as number);
    na += (a[i] as number) ** 2;
    nb += (b[i] as number) ** 2;
  }
  return na === 0 || nb === 0 ? 0 : dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** One question under every rule: rule name to its scored result. */
export async function fuseQuestion(q: Question, embedder: Embedder, vectorDir: string, sanitize = true): Promise<Record<string, QuestionResult>> {
  const { docs, back } = liveObservations(q);
  const query = sanitize ? sanitizeQuery(q.question) : { text: q.question, rule: "none" as const };
  const items = docs.map((o) => ({ id: `#${o.seq}`, content: o.content }));
  const content = new Map(items.map((d) => [d.id, d.content]));
  const session = new Map(docs.map((o) => [`#${o.seq}`, back.get(o.session) ?? o.session]));
  const kw = bm25Rank(query.text, items, RECALL_LIMIT);
  const vs = await vectorsFor(vectorDir, q.id, [query.text, ...items.map((d) => d.content)], embedder);
  const qv = vs.get(sha(query.text)) as Float32Array;
  const vec = items
    .map((d) => ({ seed_id: d.id, score: cosine(qv, vs.get(sha(d.content)) as Float32Array) }))
    .filter((c) => c.score > 0)
    .sort(byRank)
    .slice(0, RECALL_LIMIT);
  const out: Record<string, QuestionResult> = {};
  for (const [name, rule] of Object.entries(RULES)) {
    const ranked = rule(kw, vec, query.text, content).slice(0, RECALL_LIMIT);
    out[name] = scoreQuestion(q, ranked.map((c) => session.get(c.seed_id) as string), { sanitized: query.rule });
  }
  return out;
}
