// Vector retrieval (vector part). The host supplies the
// embedding function; this repository never calls a network service. Vectors
// are a projection-side cache keyed by seed id and version: never written to
// the log, never a vector store of their own, and dropped as soon as recall
// sees that the seed changed, was invalidated or was purged. An embedder that
// fails never fails a recall: the seed it cannot embed is retrieved by keyword
// only, and an embedder that is down leaves the recall to the keyword list.
import type { Alaya, Seed } from "../alaya/index.js";
import { sha256Hex } from "../jcs.js";
import { byRank } from "./bm25.js";
import type { Candidate, Retriever, RetrieveInput } from "./bm25.js";

/**
 * An embedding function the host provides (an external model or service).
 * `embed` gets texts and returns one vector per text, in order: finite
 * numbers, the same length for every call made through one cache. It may
 * throw (or reject) for any reason; recall then degrades, it does not fail.
 */
export interface Embedder {
  /** Identifies the model; part of the fused retriever's name in the trace. */
  readonly name: string;
  embed(texts: readonly string[]): readonly (readonly number[])[] | Promise<readonly (readonly number[])[]>;
}

export interface EmbeddingCacheOptions {
  /**
   * Most entries kept (vectors and unembeddable notes together); the least recently used go first. Integer,
   * 1..1,000,000; default DEFAULT_MAX_CACHE_ENTRIES. Should be at least the largest pool of one recall, or
   * seeds beyond it are embedded again in later recalls.
   */
  maxEntries?: number;
  /**
   * Called with every embedder failure recall absorbed: what the embedder threw, or an `EmbeddingError` for
   * output that is not one finite vector of the cache's length per text. For the host's logs and metrics;
   * it is not awaited, and what it throws or a promise it returns rejects with is ignored.
   */
  onError?: (error: unknown) => unknown;
}

/** RRF constant: a candidate at rank r (1-based) in one list adds 1 / (RRF_K + r). */
export const RRF_K = 60;
/**
 * Weight of the vector list among the user-tier keyword hits: a hit at keyword rank k and vector rank v scores
 * 1 + (1 / (RRF_K + k) + HIT_VECTOR_WEIGHT / (RRF_K + v)) (kwfirst-wrrf-v4, eval/longmemeval/fusion.ts).
 */
export const HIT_VECTOR_WEIGHT = 4;
/** Most texts in one `embed` call. */
export const EMBED_BATCH = 128;
/** Most texts one recall sends to the embedder: the query, seed batches, single retries and probes together. */
export const MAX_EMBED_TEXTS_PER_RECALL = 256;
/** A seed noted unembeddable is sent again (alone) once this many recalls through the cache have passed. */
export const UNEMBEDDABLE_RETRY_RECALLS = 8;
/** Most unembeddable seeds one recall retries (each costs at most a single send and a probe); the rest wait. */
export const MAX_RETRIES_PER_RECALL = 8;
/** Default `maxEntries` of a cache. */
export const DEFAULT_MAX_CACHE_ENTRIES = 20_000;
/** Largest `maxEntries` accepted. */
export const MAX_CACHE_ENTRIES_LIMIT = 1_000_000;
/** Longest vector accepted. */
export const MAX_EMBEDDING_DIMENSIONS = 8192;

/** Output of the embedder that is not one finite vector of the cache's length per text (passed to `onError`). */
export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

interface Entry {
  version: number;
  /** sha256 of the content embedded: the cache keeps no seed text. */
  digest: string;
  /** Absent: the embedder could not embed this content ("unembeddable"). */
  vector?: Float32Array;
  norm: number;
  /** The cache's recall count when this entry was written. */
  at: number;
}

/** What the vector side needs of a pool seed (or observation), copied before the keyword retriever sees the seeds. */
export interface Pooled {
  id: string;
  version: number;
  content: string;
  digest: string;
  /** Recall's evaluation tier (0 = user). */
  tier: number;
}

/** Cache keys of observations start with this character, which no seed id can start with (spec log-record id pattern). */
const OBSERVATION_KEY = "#";
/** The cache key of observation `seq` (recall's observed column). */
export function observationKey(seq: number): string {
  return `${OBSERVATION_KEY}${seq}`;
}

/** Queue position inside a tier: never embedded, embedded at an older version, unembeddable and due for a retry. */
const NEW = 0;
const CHANGED = 1;
const RETRY = 2;

/** What the vector side of one recall did. Returned in `trace.vector`; never written to the log. */
export interface VectorReport {
  /**
   * `unavailable`: the embedder failed on the query or on a probe; this recall used the keyword list alone.
   * `allowance_exhausted`: nothing was sent because the recall's allowance was already spent (the observed column
   * after a seed side that used all MAX_EMBED_TEXTS_PER_RECALL texts); this list is keyword only, but the embedder
   * did not fail. Only `unavailable` says anything about the embedder's health.
   */
  status: "used" | "unavailable" | "allowance_exhausted";
  /** Texts sent to the embedder in this recall (at most MAX_EMBED_TEXTS_PER_RECALL). */
  sent: number;
  /** Seeds of the pool left without a vector in this recall because the per-recall limit was reached. */
  pending: number;
  /** Seeds of the pool noted unembeddable at their current version after this recall (keyword only). */
  unembeddable: number;
  /** Embedder calls in this recall that failed, by coarse cause: thrown or rejected, or malformed output. No error text. */
  errors: { threw: number; malformed: number };
  /** Present only when above 0: entries this recall's new vectors pushed out of the cache because `maxEntries` is below the pool; raise it. */
  evicted?: number;
  /** Keyword retriever output dropped: unknown or filtered ids, duplicates, non-finite scores, beyond the limit. */
  dropped: number;
}

/**
 * What one recall may still send, shared by everything that recall embeds (the seed side and the observed
 * column): MAX_EMBED_TEXTS_PER_RECALL texts and MAX_RETRIES_PER_RECALL retries in all, one recall counted
 * toward UNEMBEDDABLE_RETRY_RECALLS, and once the embedder is down nothing more is sent.
 */
export interface Allowance {
  left: number;
  sent: number;
  /** Entries evicted by this recall's stores. */
  evicted?: number;
  errors: { threw: number; malformed: number };
  /** Unembeddable entries retried so far in this recall (absent: none). */
  retries?: number;
  /** This recall was counted toward UNEMBEDDABLE_RETRY_RECALLS (absent: not yet). */
  counted?: boolean;
  /** The embedder failed on the query or a probe in this recall (absent: not). */
  down?: boolean;
}

/**
 * Recall's liveness check, run right before every embedder call that may send record text. It brings the
 * projection up to the log the way recall does after a wait (and throws `ProjectionError` when a purge made it
 * stale), then returns whether a pool id (seed id or `#<seq>`) is still live: recall's own snapshot rule, so a
 * retracted record is skipped and a purge fails the recall before anything more is sent.
 */
export type Liveness = () => (id: string) => boolean;

/** A fresh allowance for one recall. */
export function newAllowance(): Allowance {
  return { left: MAX_EMBED_TEXTS_PER_RECALL, sent: 0, errors: { threw: 0, malformed: 0 }, retries: 0, counted: false, down: false };
}

/**
 * Seed vectors for one namespace's projection, computed with one embedder.
 * An entry is valid only for the seed id, version and content it was computed
 * from. `sync` drops every entry whose seed is no longer active at that version
 * (updated, reinforced, invalidated, purged), and everything when the projection
 * is stale after a purge. Recall calls `sync` before retrieval and again after
 * it, whether retrieval succeeded or not; a host that wants a purged seed's
 * vector gone before its next recall calls `sync` with the fresh replay itself.
 * Use one cache per namespace: seed ids are only unique within one.
 */
export class EmbeddingCache {
  private readonly entries = new Map<string, Entry>();
  /** Active seeds whose vector was dropped for a new version: queued after never-embedded seeds of their tier. */
  private readonly changed = new Set<string>();
  private dims: number | undefined;
  private recalls = 0;
  private failures = 0;
  private readonly onError: EmbeddingCacheOptions["onError"];
  readonly maxEntries: number;
  private bytes = 0;

  constructor(
    readonly embedder: Embedder,
    opts: EmbeddingCacheOptions = {},
  ) {
    if (typeof embedder !== "object" || embedder === null || typeof embedder.embed !== "function" || typeof embedder.name !== "string") {
      throw new TypeError("embedder must have a name and an embed function");
    }
    if (opts.onError !== undefined && typeof opts.onError !== "function") throw new TypeError("onError must be a function");
    this.onError = opts.onError;
    const max = opts.maxEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
    if (!Number.isInteger(max) || max < 1 || max > MAX_CACHE_ENTRIES_LIMIT) throw new TypeError(`maxEntries must be an integer from 1 to ${MAX_CACHE_ENTRIES_LIMIT}`);
    this.maxEntries = max;
  }

  /** Bytes held by cached vectors (4 per dimension); the entries' other fields and the map are not counted. */
  get vectorBytes(): number {
    return this.bytes;
  }

  /**
   * Empty the cache the moment a purge makes `alaya` stale (a purge record applied to this projection),
   * instead of at the next recall or `sync`. A purge may have cleared any seed, so all entries go; the next
   * recall on the fresh replay embeds again what it needs. Returns a function that stops watching. Watch the
   * live projection the host applies the writer's records to; a projection rebuilt by a fresh replay is a new
   * object and needs its own `watch`.
   */
  watch(alaya: Alaya): () => void {
    // Already stale (a purge came before the watch): the listener would never fire, so empty now.
    if (alaya.isStale) this.clear();
    return alaya.onStale(() => this.clear());
  }

  /** Cached entries, unembeddable ones included. */
  get size(): number {
    return this.entries.size;
  }

  /** Embedder calls that failed through this cache, over its lifetime. */
  get errors(): number {
    return this.failures;
  }

  /** Seed ids with a cached entry (a vector, or the note that the embedder could not embed it), sorted. */
  ids(): string[] {
    return [...this.entries.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  /** Seed ids the embedder could not embed at their cached version, sorted. */
  unembeddable(): string[] {
    return this.ids().filter((id) => this.entries.get(id)?.vector === undefined);
  }

  /** The seed version the cached entry of `id` was computed for, if any. */
  versionOf(id: string): number | undefined {
    return this.entries.get(id)?.version;
  }

  clear(): void {
    this.entries.clear();
    this.changed.clear();
    this.bytes = 0;
  }

  private drop(id: string): void {
    this.bytes -= this.entries.get(id)?.vector?.byteLength ?? 0;
    this.entries.delete(id);
  }

  /** Drop every entry the projection no longer backs (all of them when it is stale). Returns how many went. */
  sync(alaya: Alaya): number {
    const before = this.entries.size;
    if (alaya.isStale) {
      this.clear();
      return before;
    }
    const live = new Map(alaya.seeds().map((s) => [s.id, s]));
    for (const id of this.changed) if (live.get(id)?.state !== "active") this.changed.delete(id);
    // Observation entries (recall's observed column, key `#<seq>`): kept only while the observation is live.
    let observed: Map<string, string> | undefined;
    for (const [id, e] of this.entries) {
      if (id.startsWith(OBSERVATION_KEY)) {
        observed ??= new Map(alaya.liveObservations().map((o) => [observationKey(o.seq), o.content]));
        const content = observed.get(id);
        if (content === undefined || sha256Hex(content) !== e.digest) this.drop(id);
        continue;
      }
      const s = live.get(id);
      if (s === undefined || s.state !== "active") this.drop(id);
      else if (s.version !== e.version || sha256Hex(s.content) !== e.digest) {
        // Only the id is remembered, and only while the seed is active: no vector, no digest of the old content.
        this.drop(id);
        this.changed.add(id);
      }
    }
    return before - this.entries.size;
  }

  private fail(error: unknown, cause: "threw" | "malformed", allowance: Allowance): void {
    this.failures++;
    allowance.errors[cause]++;
    try {
      const r: unknown = this.onError?.(error);
      // An async callback that rejects must not become an unhandled rejection.
      if ((typeof r === "object" || typeof r === "function") && r !== null && typeof (r as PromiseLike<unknown>).then === "function") {
        (r as PromiseLike<unknown>).then(undefined, () => undefined);
      }
    } catch {
      // The host's callback is for observation only; it cannot change what recall does.
    }
  }

  /**
   * One `embed` call, validated as a whole; undefined when the embedder throws or returns anything but one
   * finite vector of the cache's length per text. The length is fixed by the first call that validates,
   * never by a call that fails.
   */
  private async attempt(texts: readonly string[], allowance: Allowance): Promise<Float32Array[] | undefined> {
    allowance.left -= texts.length;
    allowance.sent += texts.length;
    let got: unknown;
    try {
      got = await this.embedder.embed(texts);
    } catch (e) {
      this.fail(e, "threw", allowance);
      return undefined;
    }
    const bad = (why: string) => {
      this.fail(new EmbeddingError(`embedder ${this.embedder.name}: ${why}`), "malformed", allowance);
      return undefined;
    };
    if (!Array.isArray(got) || got.length !== texts.length) return bad("must return one vector per text");
    const dims = this.dims ?? (Array.isArray(got[0]) ? (got[0] as unknown[]).length : 0);
    const out: Float32Array[] = [];
    for (const v of got as unknown[]) {
      const x = vectorOf(v, dims);
      if (x === undefined) return bad(`every vector must be ${dims > 0 ? dims : `1..${MAX_EMBEDDING_DIMENSIONS}`} finite numbers`);
      out.push(x);
    }
    this.dims ??= dims;
    return out;
  }

  /** The query's vector, or undefined when the embedder fails on it. The caller checks the allowance first. */
  async query(text: string, allowance: Allowance): Promise<Float32Array | undefined> {
    return (await this.attempt([text], allowance))?.[0];
  }

  private store(p: Pooled, vector: Float32Array | undefined, allowance: Allowance): void {
    this.drop(p.id);
    this.entries.set(p.id, { version: p.version, digest: p.digest, norm: vector === undefined ? 0 : norm(vector), at: this.recalls, ...(vector === undefined ? {} : { vector }) });
    this.changed.delete(p.id);
    if (vector !== undefined) this.bytes += vector.byteLength;
    allowance.evicted = (allowance.evicted ?? 0) + this.evict();
  }

  /** Least recently used entries go until at most maxEntries remain (Map order is use order: see `touch`). */
  private evict(): number {
    let n = 0;
    while (this.entries.size > this.maxEntries) {
      this.drop(this.entries.keys().next().value as string);
      n++;
    }
    // Ids of changed seeds are bounded the same way (oldest first).
    while (this.changed.size > this.maxEntries) this.changed.delete(this.changed.values().next().value as string);
    return n;
  }

  /** Mark an entry as just used: it moves to the back of the eviction order. */
  private touch(id: string): void {
    const e = this.entries.get(id);
    if (e === undefined) return;
    this.entries.delete(id);
    this.entries.set(id, e);
  }

  /**
   * Vectors of the pool seeds. Cached entries are used when id, version and content match. The rest queue by
   * evaluation tier (user first), then never embedded before embedded at an older version before unembeddable
   * seeds due for a retry, then id; they are sent while the allowance lasts. New and changed seeds go in
   * batches of EMBED_BATCH, each cached as soon as it validates. A batch that fails is retried one text at a
   * time; a retry of an unembeddable seed is always sent alone. A text that fails alone is checked with a
   * probe (the query again): if the probe succeeds the seed is noted unembeddable at this version and sent
   * again only after UNEMBEDDABLE_RETRY_RECALLS recalls or at a new version; if the probe fails too the
   * embedder is down (`unavailable`), and nothing more is sent or noted. At most MAX_RETRIES_PER_RECALL due
   * seeds are retried per recall (in queue order, so user tier first); the others stay due, and the seeds
   * queued after them (lower tiers) still get the allowance. With `live`, it is asked right before every send of
   * pool text, and a text whose record is no longer live is not sent (nor cached).
   */
  async vectors(pool: readonly Pooled[], probe: string, allowance: Allowance, live?: Liveness): Promise<{ vectors: Map<string, Entry>; unavailable: boolean; pending: number; unembeddable: number }> {
    if (allowance.counted !== true) {
      this.recalls++;
      allowance.counted = true;
    }
    const queue: { p: Pooled; kind: number }[] = [];
    for (const p of pool) {
      const e = this.entries.get(p.id);
      if (e !== undefined && e.version === p.version && e.digest === p.digest) {
        // Hits are marked used before anything is stored, so this recall's new vectors evict entries it did not use.
        this.touch(p.id);
        if (e.vector === undefined && this.recalls - e.at >= UNEMBEDDABLE_RETRY_RECALLS) queue.push({ p, kind: RETRY });
      } else queue.push({ p, kind: e !== undefined || this.changed.has(p.id) ? CHANGED : NEW });
    }
    queue.sort((x, y) => x.p.tier - y.p.tier || x.kind - y.kind || (x.p.id < y.p.id ? -1 : x.p.id > y.p.id ? 1 : 0));

    /** A text that failed (or is a retry): sent alone unless `sent`, then probed. */
    const alone = async (p: Pooled, sent: boolean): Promise<"done" | "stop" | "down"> => {
      if (!sent) {
        if (allowance.left < 1) return "stop";
        if (live !== undefined && !live()(p.id)) return "done";
        const one = await this.attempt([p.content], allowance);
        if (one !== undefined) {
          this.store(p, one[0], allowance);
          return "done";
        }
      }
      if (allowance.left < 1) return "stop";
      // The probe sends only the query, but nothing at all is sent after a purge.
      live?.();
      if ((await this.attempt([probe], allowance)) === undefined) return "down";
      this.store(p, undefined, allowance);
      return "done";
    };

    let unavailable = false;
    outer: for (let i = 0; i < queue.length && allowance.left > 0; ) {
      const head = queue[i] as { p: Pooled; kind: number };
      if (head.kind === RETRY) {
        i++;
        // Past the per-recall retry limit the seed stays due and waits for a later recall; seeds after it still go.
        if ((allowance.retries ?? 0) >= MAX_RETRIES_PER_RECALL) continue;
        allowance.retries = (allowance.retries ?? 0) + 1;
        const r = await alone(head.p, false);
        if (r === "down") unavailable = true;
        if (r !== "done") break;
        continue;
      }
      const batch: Pooled[] = [];
      const room = Math.min(EMBED_BATCH, allowance.left);
      const alive = live?.();
      while (i < queue.length && batch.length < room && (queue[i] as { kind: number }).kind !== RETRY) {
        const p = (queue[i++] as { p: Pooled }).p;
        if (alive?.(p.id) ?? true) batch.push(p);
      }
      if (batch.length === 0) continue;
      const vs = await this.attempt(
        batch.map((p) => p.content),
        allowance,
      );
      if (vs !== undefined) {
        batch.forEach((p, k) => this.store(p, vs[k], allowance));
        continue;
      }
      for (const p of batch) {
        const r = await alone(p, batch.length === 1);
        if (r === "down") unavailable = true;
        if (r !== "done") break outer;
      }
    }

    const vectors = new Map<string, Entry>();
    let pending = 0;
    let unembeddable = 0;
    for (const p of pool) {
      const e = this.entries.get(p.id);
      if (e === undefined || e.version !== p.version || e.digest !== p.digest) pending++;
      else if (e.vector === undefined) unembeddable++;
      else vectors.set(p.id, e);
    }
    return { vectors, unavailable, pending, unembeddable };
  }
}

function vectorOf(v: unknown, dims: number): Float32Array | undefined {
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_EMBEDDING_DIMENSIONS || v.length !== dims) return undefined;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) {
    const x: unknown = v[i];
    if (typeof x !== "number" || !Number.isFinite(x)) return undefined;
    out[i] = x;
    // A value beyond Float32 range became Infinity: the vector is malformed, not silently clipped.
    if (!Number.isFinite(out[i])) return undefined;
  }
  return out;
}

function norm(v: Float32Array): number {
  let s = 0;
  for (const x of v) s += x * x;
  return Math.sqrt(s);
}

function cosine(q: Float32Array, qn: number, e: Entry): number {
  if (e.vector === undefined || qn === 0 || e.norm === 0) return 0;
  let dot = 0;
  for (let i = 0; i < q.length; i++) dot += (q[i] as number) * (e.vector[i] as number);
  return dot / (qn * e.norm);
}

/**
 * Reciprocal rank fusion of ranked lists (each already in rank order, no duplicates):
 * score = sum over lists of 1 / (RRF_K + rank), rank 1-based; then score descending,
 * seed id ascending, at most `limit`. Only ranks matter, never the lists' own scores.
 */
export function fuse(lists: readonly (readonly Candidate[])[], limit: number): Candidate[] {
  const score = new Map<string, number>();
  for (const list of lists) list.forEach((c, i) => score.set(c.seed_id, (score.get(c.seed_id) ?? 0) + 1 / (RRF_K + i + 1)));
  return [...score].map(([seed_id, s]) => ({ seed_id, score: s })).sort(byRank).slice(0, limit);
}

/**
 * A ranked list from an untrusted retriever: ids among `known`, finite scores, first occurrence, score then id,
 * at most `limit`; `dropped` counts everything else.
 */
function ranked(proposed: readonly unknown[], known: ReadonlyMap<string, unknown>, limit: number): { list: Candidate[]; dropped: number } {
  const seen = new Set<string>();
  const out: Candidate[] = [];
  let dropped = 0;
  for (const c of proposed) {
    const id = typeof c === "object" && c !== null ? (c as Candidate).seed_id : undefined;
    const score = typeof c === "object" && c !== null ? (c as Candidate).score : undefined;
    if (typeof id !== "string" || !known.has(id) || seen.has(id) || typeof score !== "number" || !Number.isFinite(score)) {
      dropped++;
      continue;
    }
    seen.add(id);
    out.push({ seed_id: id, score });
  }
  out.sort(byRank);
  return { list: out.slice(0, limit), dropped: dropped + Math.max(0, out.length - limit) };
}

/**
 * Keyword retrieval (BM25 or the host's retriever) and vector retrieval over the same seeds, fused with RRF.
 * Both lists are cut to `limit` before fusion. Keyword hits in tier 0 (recall passes its evaluation tier:
 * user content without dream-written conditions) are always kept and come first, ordered among themselves by
 * weighted RRF, score 1 + (1 / (RRF_K + keyword rank) + HIT_VECTOR_WEIGHT / (RRF_K + vector rank)), the vector
 * term only for a hit the vector list holds; the other fused candidates (RRF score, below 1) fill the remaining
 * places. So no seed that only the vector side proposes, or that the vector side lifts, can push a user-tier
 * keyword hit out of the candidates or ahead of it; vectors only reorder those hits. Tiers, ids, versions and
 * content are read before the keyword retriever gets the seeds, so it cannot change them. One instance serves one recall: `report` describes it
 * afterwards. Recall still checks the result like any retriever's.
 */
export class FusedRetriever implements Retriever {
  readonly name: string;
  report: VectorReport = { status: "used", sent: 0, pending: 0, unembeddable: 0, errors: { threw: 0, malformed: 0 }, dropped: 0 };
  /** The embedder allowance of the last `retrieve` (one per call); recall passes it on to the observed column, so the two share one limit. */
  allowance: Allowance = newAllowance();
  /** Recall's liveness check (see `vectorFuse`), set by recall before `retrieve`. */
  live: Liveness | undefined;

  constructor(
    private readonly keyword: Retriever,
    private readonly cache: EmbeddingCache,
    private readonly tierOf: (s: Seed) => number,
  ) {
    this.name = `rrf@2(${keyword.name},vector:${cache.embedder.name})`;
  }

  async retrieve(input: RetrieveInput): Promise<Candidate[]> {
    this.allowance = newAllowance();
    const pool: Pooled[] = input.seeds.map((s) => ({ id: s.id, version: s.version, content: s.content, digest: sha256Hex(s.content), tier: this.tierOf(s) }));
    const byId = new Map(pool.map((p) => [p.id, p]));
    const proposed: unknown = await this.keyword.retrieve(input);
    // Not a list: hand it on unchanged, so recall refuses it exactly as without vectors (bad_options).
    if (!Array.isArray(proposed)) return proposed as Candidate[];
    const { list: kw, dropped } = ranked(proposed, byId, input.limit);
    const v = await vectorFuse(this.cache, input.query, pool, kw, input.limit, this.allowance, this.live);
    this.report = { ...v.report, dropped };
    return v.list;
  }
}

/**
 * The vector side of one retrieval over `pool`, fused with the keyword list `kw` (already ranked, ids from the
 * pool, at most `limit`) by the rules of `FusedRetriever`: tier-0 keyword hits first (by weighted RRF), then RRF.
 * It spends from `allowance`, which one recall shares between its seed side and its observed column, so a recall
 * never sends more than MAX_EMBED_TEXTS_PER_RECALL texts; the report counts this call's share only. Observations are cached
 * under `#<seq>` keys, which can never be seed ids. With `live`, the check runs before the query is embedded and
 * before every send of pool text (`EmbeddingCache.vectors`): a record purged or retracted during an earlier wait
 * is never sent. A batch already handed to the embedder cannot be taken back.
 */
export async function vectorFuse(cache: EmbeddingCache, query: string, pool: readonly Pooled[], kw: readonly Candidate[], limit: number, allowance: Allowance, live?: Liveness): Promise<{ list: Candidate[]; report: Omit<VectorReport, "dropped"> }> {
  const byId = new Map(pool.map((p) => [p.id, p]));
  const start = { sent: allowance.sent, threw: allowance.errors.threw, malformed: allowance.errors.malformed, evicted: allowance.evicted ?? 0 };
  const report = (status: VectorReport["status"], pending: number, unembeddable: number): Omit<VectorReport, "dropped"> => {
    const evicted = (allowance.evicted ?? 0) - start.evicted;
    return {
      status,
      sent: allowance.sent - start.sent,
      pending,
      unembeddable,
      errors: { threw: allowance.errors.threw - start.threw, malformed: allowance.errors.malformed - start.malformed },
      ...(evicted ? { evicted } : {}),
    };
  };
  if (pool.length === 0) return { list: [...kw], report: report("used", 0, 0) };
  // The embedder already failed earlier in this recall (the seed side): send nothing more.
  if (allowance.down === true) return { list: [...kw], report: report("unavailable", 0, 0) };
  // Nothing left to send: keyword only, but the embedder did not fail, so it is not marked down.
  if (allowance.left < 1) return { list: [...kw], report: report("allowance_exhausted", 0, 0) };
  live?.();
  const q = await cache.query(query, allowance);
  if (q === undefined) {
    allowance.down = true;
    return { list: [...kw], report: report("unavailable", 0, 0) };
  }
  const got = await cache.vectors(pool, query, allowance, live);
  const done = report(got.unavailable ? "unavailable" : "used", got.pending, got.unembeddable);
  if (got.unavailable) {
    allowance.down = true;
    return { list: [...kw], report: done };
  }
  const qn = norm(q);
  const vec: Candidate[] = [];
  for (const p of pool) {
    const e = got.vectors.get(p.id);
    const score = e === undefined ? 0 : cosine(q, qn, e);
    if (score > 0) vec.push({ seed_id: p.id, score });
  }
  vec.sort(byRank);
  const vlist = vec.slice(0, limit);
  const fused = fuse([kw, vlist], Number.POSITIVE_INFINITY);
  const vecRank = new Map(vlist.map((c, i) => [c.seed_id, i + 1]));
  const kept = new Set<string>();
  const hits: Candidate[] = [];
  kw.forEach((c, i) => {
    if (byId.get(c.seed_id)?.tier !== 0) return;
    kept.add(c.seed_id);
    const v = vecRank.get(c.seed_id);
    hits.push({ seed_id: c.seed_id, score: v === undefined ? 1 / (RRF_K + i + 1) : 1 / (RRF_K + i + 1) + HIT_VECTOR_WEIGHT / (RRF_K + v) });
  });
  // Ranked by the weighted score itself, then lifted above every other candidate (whose RRF score is below 1).
  const out: Candidate[] = hits.sort(byRank).map((c) => ({ seed_id: c.seed_id, score: 1 + c.score }));
  for (const c of fused) {
    if (out.length >= limit) break;
    if (!kept.has(c.seed_id)) out.push(c);
  }
  return { list: out, report: done };
}
