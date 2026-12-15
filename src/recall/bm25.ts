// Deterministic BM25 over seed content (keyword part).
// No randomness, no clock, no model call: the same seeds and query always give
// the same scores. Text goes through the same matching form as activation
// conditions (src/conditions/text.ts matchForm), so case, width and NFC/NFD
// spelling do not change retrieval either.
import type { Seed } from "../alaya/index.js";
import { matchForm } from "../conditions/index.js";

/** One candidate a retriever proposes: a seed id and a finite score (higher is better). */
export interface Candidate {
  seed_id: string;
  score: number;
}

/** What recall hands a retriever. `query` is already repaired (no lone surrogates) and cut to 8192 code points. */
export interface RetrieveInput {
  query: string;
  /** Active seeds that passed the structural filters, sorted by id. */
  seeds: readonly Seed[];
  /** Most candidates recall will keep. */
  limit: number;
}

/**
 * Candidate retrieval. Recall trusts a retriever for nothing but ranking: ids
 * it returns that are not in `seeds` are dropped, duplicates and non-finite
 * scores are dropped, the order is recomputed (score descending, then seed id),
 * and every kept candidate still goes through activation conditions under the
 * recall's budget. Vector retrieval is fused with it by RRF (./vector.ts).
 */
export interface Retriever {
  readonly name: string;
  retrieve(input: RetrieveInput): readonly Candidate[] | Promise<readonly Candidate[]>;
}

const K1 = 1.2;
const B = 0.75;
/** Distinct query terms used, in order of first appearance; later ones are ignored. */
export const MAX_QUERY_TERMS = 1024;
/** Longer word terms are cut to their first this many code points (query and seeds alike). */
export const MAX_TERM_CODE_POINTS = 64;

const WORD = /[\p{L}\p{M}\p{N}]+/gu;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function cut(word: string): string {
  let n = 0;
  let i = 0;
  for (const ch of word) {
    if (n === MAX_TERM_CODE_POINTS) return word.slice(0, i);
    n++;
    i += ch.length;
  }
  return word;
}

/**
 * Terms of a text: the matching form is split into runs of letters, marks and
 * digits; inside a run, CJK characters give one term per character plus one
 * per adjacent pair (no word segmentation needed), and every other stretch is
 * one word term, cut to 64 code points.
 */
export function terms(text: string): string[] {
  const out: string[] = [];
  for (const run of matchForm(text).match(WORD) ?? []) {
    let word = "";
    let prev: string | undefined;
    for (const ch of run) {
      if (CJK.test(ch)) {
        if (word) out.push(cut(word));
        word = "";
        out.push(ch);
        if (prev !== undefined) out.push(prev + ch);
        prev = ch;
      } else {
        word += ch;
        prev = undefined;
      }
    }
    if (word) out.push(cut(word));
  }
  return out;
}

/**
 * Okapi BM25 (k1 = 1.2, b = 0.75, idf = ln(1 + (N - df + 0.5) / (df + 0.5))) over the seeds it is given.
 * Cost is linear in the total terms of the query and the seeds: document frequencies are counted while
 * the seeds are tokenized, and each seed is scored over its own matching terms only, never over every
 * query term. At most 1024 distinct query terms are used.
 */
export class Bm25Retriever implements Retriever {
  readonly name = "bm25@1";

  retrieve({ query, seeds, limit }: RetrieveInput): Candidate[] {
    return bm25Rank(query, seeds, limit);
  }
}

/**
 * The BM25 ranking of `Bm25Retriever` over any documents with an id and a content (recall's observed column
 * ranks observations with it): candidates with a score above 0, score descending then id, at most `limit`.
 */
export function bm25Rank(query: string, docs: readonly { id: string; content: string }[], limit: number): Candidate[] {
  const wanted = new Set<string>();
  for (const t of terms(query)) {
    if (wanted.size === MAX_QUERY_TERMS) break;
    wanted.add(t);
  }
  if (wanted.size === 0 || docs.length === 0) return [];
  const df = new Map<string, number>();
  let total = 0;
  const scored = docs.map((s) => {
    const tf = new Map<string, number>();
    const t = terms(s.content);
    for (const term of t) {
      if (!wanted.has(term)) continue;
      const f = tf.get(term);
      if (f === undefined) df.set(term, (df.get(term) ?? 0) + 1);
      tf.set(term, (f ?? 0) + 1);
    }
    total += t.length;
    return { id: s.id, len: t.length, tf };
  });
  const n = scored.length;
  const avg = total / n || 1;
  const out: Candidate[] = [];
  for (const d of scored) {
    let score = 0;
    for (const [term, f] of d.tf) {
      const k = df.get(term) ?? 0;
      score += Math.log(1 + (n - k + 0.5) / (k + 0.5)) * ((f * (K1 + 1)) / (f + K1 * (1 - B + (B * d.len) / avg)));
    }
    if (score > 0) out.push({ seed_id: d.id, score });
  }
  out.sort(byRank);
  return out.slice(0, limit);
}

/** Score descending, then seed id ascending (UTF-16 code units). */
export function byRank(a: Candidate, b: Candidate): number {
  if (a.score !== b.score) return b.score - a.score;
  return a.seed_id < b.seed_id ? -1 : a.seed_id > b.seed_id ? 1 : 0;
}
