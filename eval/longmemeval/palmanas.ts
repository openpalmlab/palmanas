// The palmanas arms. Per question: a fresh namespace in a temporary directory, every user turn of the haystack
// observed in order through the typed user channel (one observation per turn, the session as the observation's
// session), then one recall with the observed column only (`observed: "only"`), query = the question text. The
// session ranking is the distinct sessions of the returned observations in rank order. Only public APIs are used.
// `palmanas-bm25`: the default keyword retrieval. `palmanas-fused`: the same plus `embeddings` with a local embedder.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replayLog } from "../../src/alaya/index.js";
import { EmbeddingCache, recall } from "../../src/index.js";
import type { Embedder, RecallResult } from "../../src/index.js";
import { LogWriter } from "../../src/log/index.js";
import type { ObservationPayload } from "../../src/log/index.js";
import type { Question } from "./data.js";

/** The log schema's limit on an observation's content, in code points. */
export const MAX_CONTENT = 65536;
/** recall's maxima for `limit` and `candidates`: a question's whole haystack (about 250 user turns) fits. */
export const RECALL_LIMIT = 256;
/** Recalls a fused question may spend filling the vector cache before the scored recall. */
export const MAX_WARM_RECALLS = 8;
const NS = "lme";
const NOW = "2024-01-01T00:00:00.000Z";

/** Split a text into pieces of at most `max` code points (an empty text gives none). */
export function pieces(text: string, max = MAX_CONTENT): string[] {
  const cps = Array.from(text);
  const out: string[] = [];
  for (let i = 0; i < cps.length; i += max) out.push(cps.slice(i, i + max).join(""));
  return out;
}

/**
 * The observations of one question: each user turn of each session, typed user channel. Session ids are aliased
 * `s<n>` (the dataset's ids need not fit the log's id pattern); a turn longer than the log accepts becomes
 * consecutive observations of the same session; an empty turn is skipped.
 */
export function observations(q: Question): { payloads: ObservationPayload[]; alias: Map<string, string>; split: number; skipped: number } {
  const alias = new Map<string, string>();
  const payloads: ObservationPayload[] = [];
  let split = 0;
  let skipped = 0;
  for (const s of q.sessions) {
    if (!alias.has(s.id)) alias.set(s.id, `s${alias.size}`);
    const session = alias.get(s.id) as string;
    for (const t of s.turns) {
      if (t.role !== "user") continue;
      const ps = pieces(t.content);
      if (ps.length === 0) skipped++;
      if (ps.length > 1) split++;
      for (const content of ps) payloads.push({ channel: "user", input_mode: "typed", session, message_id: `m${payloads.length}`, content });
    }
  }
  return { payloads, alias, split, skipped };
}

export interface ArmOptions {
  /** Present for the fused arm. */
  embedder?: Embedder;
}

/** Rank one question's sessions. */
export async function rankQuestion(q: Question, opts: ArmOptions = {}): Promise<{ ranking: string[]; info: Record<string, number | string> }> {
  const { payloads, alias, split, skipped } = observations(q);
  const back = new Map([...alias].map(([id, a]) => [a, id]));
  const root = mkdtempSync(join(tmpdir(), "palmanas-lme-"));
  try {
    const w = LogWriter.open(root, NS);
    let alaya;
    try {
      w.appendObservations(payloads);
      alaya = replayLog(w.log());
    } finally {
      w.close();
    }
    const query = { text: q.question, observed: "only" as const, limit: RECALL_LIMIT };
    const ctx = { ns: NS, now: NOW };
    const info: Record<string, number | string> = { observed: payloads.length, split_turns: split, empty_turns: skipped };
    let r: RecallResult;
    if (opts.embedder === undefined) {
      r = await recall(alaya, query, ctx, { candidates: RECALL_LIMIT });
    } else {
      const cache = new EmbeddingCache(opts.embedder);
      // One recall sends at most 256 texts to the embedder; repeat until every observation has its vector.
      let warm = 0;
      for (;;) {
        r = await recall(alaya, query, ctx, { candidates: RECALL_LIMIT, embeddings: cache });
        const v = r.trace.observed?.vector;
        if (v === undefined || v.status !== "used") throw new Error(`${q.id}: the embedder was unavailable (errors ${JSON.stringify(v?.errors ?? null)})`);
        if (v.pending === 0) {
          info.unembeddable = v.unembeddable;
          break;
        }
        if (++warm > MAX_WARM_RECALLS) throw new Error(`${q.id}: ${v.pending} observations still without a vector after ${MAX_WARM_RECALLS} recalls`);
      }
      info.warm_recalls = warm;
      info.retriever = r.trace.observed?.retriever ?? "";
    }
    const ranking = (r.observed ?? []).map((o) => back.get(o.session) ?? o.session);
    info.returned = r.observed?.length ?? 0;
    // recall's query sanitizing (on by default): a question over 200 code points is retrieved by its last question or sentence.
    info.sanitized = r.trace.query.sanitized?.rule ?? "none";
    return { ranking, info };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
