// Vector retrieval in recall: the host's embedder behind a
// projection-side cache keyed by seed id and version, fused with BM25 by RRF.
// Covers: no embeddings means recall behaves exactly as before; the cache is
// invalidated by version, retract and purge, and never keeps a vector of a seed
// the projection no longer has (property test over generated logs); fusion is
// a fixed, deterministic rule; the evaluation order does not depend on it.
// The embedder is a deterministic fake (hashed terms); all data is synthetic.
import { describe, expect, it } from "vitest";
import { Alaya, ProjectionError, replayLog, StaleListenerError } from "../src/alaya/index.js";
import { PURGEABLE } from "../src/log/index.js";
import { Bm25Retriever, EmbeddingCache, EmbeddingError, recall } from "../src/index.js";
import type { Embedder, RecallResult, Retriever } from "../src/index.js";
import { DEFAULT_MAX_CACHE_ENTRIES, EMBED_BATCH, fuse, MAX_EMBED_TEXTS_PER_RECALL, MAX_RETRIES_PER_RECALL, RRF_K, terms, UNEMBEDDABLE_RETRY_RECALLS } from "../src/recall/index.js";
import { sha256Hex } from "../src/jcs.js";
import { HIT_VECTOR_WEIGHT, newAllowance, vectorFuse } from "../src/recall/vector.js";
import type { Pooled } from "../src/recall/vector.js";
import { generate } from "./fixtures/alaya/generate.js";
import { MemLog, NS } from "./fixtures/alaya/memlog.js";
import { prng } from "./fixtures/log/helpers.js";

const NOW = "2026-11-21T00:00:00.000Z";
const CTX = { ns: NS, now: NOW };
const DIM = 64;
/** Words the fake model treats as one concept, so vectors find what keywords miss. */
const CONCEPT: Record<string, string> = { beverage: "drink", drinks: "drink", drank: "drink", cuppa: "tea", 饮品: "drink", 喝: "drink" };

function fnv(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

/** Deterministic fake embedder: hashed concept counts. Records every batch it was asked for. */
function fakeEmbedder(name = "fake-embed@1", during?: (texts: readonly string[]) => void): Embedder & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    name,
    calls,
    embed: async (texts) => {
      calls.push([...texts]);
      await Promise.resolve();
      during?.(texts);
      return texts.map((t) => {
        const v = new Array<number>(DIM).fill(0);
        for (const term of terms(t)) {
          const k = fnv(CONCEPT[term] ?? term) % DIM;
          v[k] = (v[k] ?? 0) + 1;
        }
        return v;
      });
    },
  };
}

const ids = (r: RecallResult) => r.items.map((i) => i.seed_id);
const texts = (e: { calls: string[][] }) => e.calls.flat();

/** Every cached entry belongs to an active seed of this projection, at the version it was computed for. */
function backed(cache: EmbeddingCache, alaya: Alaya): void {
  for (const id of cache.ids()) {
    const s = alaya.seed(id);
    expect(s?.state, id).toBe("active");
    expect(cache.versionOf(id), id).toBe(s?.version);
  }
}

function teaLog() {
  const m = new MemLog();
  m.config();
  const a = m.typed("I only drink green tea.", "s1");
  const b = m.typed("I enjoy a hot beverage after lunch.", "s1");
  const c = m.typed("My bike is red.", "s2");
  const fact = `p${m.perfume("I only drink green tea.", [a])}`;
  const bev = `p${m.perfume("I enjoy a hot beverage after lunch.", [b])}`;
  const bike = `p${m.perfume("My bike is red.", [c], { ceiling: "model" })}`;
  return { m, a, b, c, fact, bev, bike };
}

describe("recall without embeddings behaves exactly as before", () => {
  const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];
  it.each(SEEDS)("seed %i: same items and trace as the plain BM25 recall, for every seed's content as query", async (seed) => {
    const m = generate({ seed, ops: 90 });
    const queries = [...new Set(m.alaya.seeds().map((s) => s.content))].slice(0, 12);
    for (const text of ["tea", "茶", ...queries]) {
      const q = { text, limit: 256 };
      const plain = await recall(m.alaya, q, CTX);
      expect(plain.trace.retriever).toBe("bm25@1");
      // An explicit undefined, as a JavaScript caller may pass it.
      expect(await recall(m.alaya, q, CTX, { embeddings: undefined } as never)).toEqual(plain);
      expect(await recall(m.alaya, q, CTX, { retriever: new Bm25Retriever() })).toEqual(plain);
    }
  });
});

describe("vector retrieval and RRF fusion", () => {
  it("finds a seed with no keyword overlap, and fuses by rank: 1 / (60 + rank) per list", async () => {
    const { m, fact, bev } = teaLog();
    const bm25 = await recall(m.alaya, { text: "beverage" }, CTX);
    expect(ids(bm25)).toEqual([bev]);
    const cache = new EmbeddingCache(fakeEmbedder());
    // "drinks" shares no BM25 term with either seed; the fake model maps drink / drinks / beverage to one concept.
    expect(ids(await recall(m.alaya, { text: "drinks" }, CTX))).toEqual([]);
    const r = await recall(m.alaya, { text: "drinks" }, CTX, { embeddings: cache });
    expect(new Set(ids(r))).toEqual(new Set([fact, bev]));
    expect(r.trace.retriever).toBe("rrf@2(bm25@1,vector:fake-embed@1)");
    expect(r.items.map((i) => i.score)).toEqual([1 / (RRF_K + 1), 1 / (RRF_K + 2)]);
    expect(r.trace.vector).toEqual({ status: "used", sent: 4, pending: 0, unembeddable: 0, errors: { threw: 0, malformed: 0 } });

    // "beverage": BM25 ranks bev 1st; vectors rank fact 1st (shorter text, same concept) and bev 2nd. bev is a
    // user-tier keyword hit, so it is kept first with 1 + (1 / (60 + its keyword rank) + 4 / (60 + its vector
    // rank)); fact, found by the vectors only, gets its RRF score.
    const both = await recall(m.alaya, { text: "beverage" }, CTX, { embeddings: cache });
    expect(both.items.map((i) => [i.seed_id, i.score])).toEqual([
      [bev, 1 + (1 / (RRF_K + 1) + HIT_VECTOR_WEIGHT / (RRF_K + 2))],
      [fact, 1 / (RRF_K + 1)],
    ]);
  });

  it("vectors reorder the user-tier keyword hits by weighted RRF, but a web seed they rank higher stays behind every hit", async () => {
    const pooled = (id: string, content: string, tier: number): Pooled => ({ id, version: 1, content, digest: sha256Hex(content), tier });
    // Keyword order u1, u2, w1. Vector order (cosine to "tea"; "cuppa" is tea to the fake model): u2 and w1 at 1
    // (id order), then u1 (its other terms lower its cosine).
    const pool = [pooled("u1", "tea tea tea lemon honey biscuits", 0), pooled("u2", "cuppa", 0), pooled("w1", "tea", 1)];
    const kw = [
      { seed_id: "u1", score: 3 },
      { seed_id: "u2", score: 2 },
      { seed_id: "w1", score: 1 },
    ];
    const { list, report } = await vectorFuse(new EmbeddingCache(fakeEmbedder()), "tea", pool, kw, 8, newAllowance());
    expect(report.status).toBe("used");
    expect(list).toEqual([
      // u2: keyword rank 2, vector rank 1; u1: keyword rank 1, vector rank 3. The weight on the vector list decides.
      { seed_id: "u2", score: 1 + (1 / (RRF_K + 2) + HIT_VECTOR_WEIGHT / (RRF_K + 1)) },
      { seed_id: "u1", score: 1 + (1 / (RRF_K + 1) + HIT_VECTOR_WEIGHT / (RRF_K + 3)) },
      // w1: keyword rank 3, vector rank 2 (above u1 there); not tier 0, so plain RRF, below every hit.
      { seed_id: "w1", score: 1 / (RRF_K + 3) + 1 / (RRF_K + 2) },
    ]);
  });

  it("fuse is a fixed rule: sum of reciprocal ranks, then seed id; input order inside a list is the rank", () => {
    const a = [{ seed_id: "p3", score: 9 }, { seed_id: "p1", score: 5 }, { seed_id: "p2", score: 1 }];
    const b = [{ seed_id: "p2", score: 0.9 }, { seed_id: "p3", score: 0.1 }];
    expect(fuse([a, b], 10)).toEqual([
      { seed_id: "p3", score: 1 / 61 + 1 / 62 },
      { seed_id: "p2", score: 1 / 63 + 1 / 61 },
      { seed_id: "p1", score: 1 / 62 },
    ]);
    expect(fuse([b, a], 10)).toEqual(fuse([a, b], 10));
    // Equal fused scores: seed id decides.
    expect(fuse([[{ seed_id: "p9", score: 1 }], [{ seed_id: "p8", score: 1 }]], 10).map((c) => c.seed_id)).toEqual(["p8", "p9"]);
    expect(fuse([a, b], 2)).toHaveLength(2);
  });

  it("is deterministic: same items and trace on repeat, cold or warm cache, and for a shuffled, padded keyword list", async () => {
    const m = generate({ seed: 3, ops: 90 });
    const q = { text: "用户喜欢喝茶 tea", limit: 256 };
    const warm = new EmbeddingCache(fakeEmbedder());
    // trace.vector.sent says how many texts this recall sent: all of them cold, only the query warm.
    const same = (x: RecallResult) => ({ ...x, trace: { ...x.trace, vector: { ...x.trace.vector, sent: 0 } } });
    const first = await recall(m.alaya, q, CTX, { embeddings: warm });
    expect(first.items.length).toBeGreaterThan(0);
    const again = await recall(m.alaya, q, CTX, { embeddings: warm });
    expect(again.trace.vector?.sent).toBe(1);
    expect(same(again)).toEqual(same(first));
    expect(await recall(m.alaya, q, CTX, { embeddings: new EmbeddingCache(fakeEmbedder()) })).toEqual(first);
    const r = prng(7);
    const shuffled: Retriever = {
      name: "bm25@1",
      retrieve: (input) => {
        const list = [...new Bm25Retriever().retrieve(input)];
        for (let i = list.length - 1; i > 0; i--) {
          const j = Math.floor(r() * (i + 1));
          [list[i], list[j]] = [list[j] as never, list[i] as never];
        }
        return [...list, { seed_id: "nope", score: 99 }, { seed_id: list[0]?.seed_id ?? "x", score: -1 }, { seed_id: "p0", score: Number.NaN }];
      },
    };
    // Same items and evaluation; the 3 invalid entries the keyword retriever added are counted as dropped,
    // as recall counts them without vectors.
    const padded = await recall(m.alaya, q, CTX, { embeddings: warm, retriever: shuffled });
    expect(same(padded)).toEqual(same({ ...first, trace: { ...first.trace, counts: { ...first.trace.counts, dropped: first.trace.counts.dropped + 3 } } }));
    const plainPadded = await recall(m.alaya, q, CTX, { retriever: shuffled });
    expect(plainPadded.trace.counts.dropped).toBe((await recall(m.alaya, q, CTX)).trace.counts.dropped + 3);
  });

  it("fusion changes only the returned order, never the evaluation order", async () => {
    const m = generate({ seed: 5, ops: 90 });
    const q = { text: "用户喜欢喝茶 推荐饮品 tea", limit: 256 };
    const fused = await recall(m.alaya, q, CTX, { embeddings: new EmbeddingCache(fakeEmbedder()), candidates: 256 });
    const cands = fused.items.length;
    expect(cands).toBeGreaterThan(1);
    // The same candidates ranked in the opposite order, without vectors: identical evaluation trace.
    const evaluated = fused.trace.items.map((i) => i.seed_id);
    const reversed: Retriever = { name: "fixed@1", retrieve: () => evaluated.map((seed_id, i) => ({ seed_id, score: i })) };
    const plain = await recall(m.alaya, q, CTX, { retriever: reversed, candidates: 256 });
    expect(plain.trace.items).toEqual(fused.trace.items);
    expect(plain.trace.budget).toEqual(fused.trace.budget);
    expect(new Set(ids(plain))).toEqual(new Set(ids(fused)));
  });
});

describe("the vector cache: invalidated by seed id and version", () => {
  it("embeds each seed once; a reinforced or updated seed (new version) is embedded again, others are not", async () => {
    const { m, a, c, fact, bev, bike } = teaLog();
    const e = fakeEmbedder();
    const cache = new EmbeddingCache(e);
    await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache });
    expect(cache.ids()).toEqual([fact, bev, bike].sort());
    expect(texts(e)).toHaveLength(4); // query + 3 seeds
    e.calls.length = 0;
    await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache });
    expect(texts(e)).toEqual(["tea"]);

    m.perfume("I only drink green tea.", [a]); // reinforcement: version 2, same content
    expect(m.alaya.seed(fact)?.version).toBe(2);
    expect(cache.versionOf(fact)).toBe(1);
    e.calls.length = 0;
    await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache });
    expect(texts(e)).toEqual(["tea", "I only drink green tea."]);
    expect(cache.versionOf(fact)).toBe(2);

    // A dream update (new conditions): version 2 again, so the vector is recomputed.
    m.switch(m.dream([{ op: "update", seed_id: bike, base_version: 1, target_content: "My bike is red.", kind: "naming", content: "My bike is red.", conditions: [{ keyword: "bike" }], evidence: [c] }] as never));
    expect(m.alaya.seed(bike)?.version).toBe(2);
    e.calls.length = 0;
    const r = await recall(m.alaya, { text: "bike" }, CTX, { embeddings: cache });
    expect(texts(e)).toEqual(["bike", "My bike is red."]);
    expect(cache.versionOf(bike)).toBe(2);
    expect(r.items.find((i) => i.seed_id === bike)).toMatchObject({ version: 2 });
    backed(cache, m.alaya);
  });

  it("a retracted seed leaves the cache at the next recall and is not returned; a retract during embedding too", async () => {
    const { m, a, b, fact, bev, bike } = teaLog();
    const cache = new EmbeddingCache(fakeEmbedder());
    await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache });
    m.retract(a);
    expect(cache.ids()).toContain(fact);
    const r = await recall(m.alaya, { text: "drinks tea" }, CTX, { embeddings: cache });
    expect(ids(r)).not.toContain(fact);
    expect(cache.ids()).toEqual([bev, bike].sort());

    // Cold cache; the retract lands while the embedder runs.
    let done = false;
    const during = fakeEmbedder("fake-embed@1", () => {
      if (!done) m.retract(b);
      done = true;
    });
    const cold = new EmbeddingCache(during);
    const r2 = await recall(m.alaya, { text: "beverage" }, CTX, { embeddings: cold });
    expect(ids(r2)).not.toContain(bev);
    expect(r2.trace.items.map((i) => i.seed_id)).not.toContain(bev);
    expect(cold.ids()).toEqual([bike]);
    backed(cold, m.alaya);
  });

  it("a purge during embedding fails the recall with ProjectionError and empties the cache", async () => {
    const m = new MemLog();
    m.config();
    const o = m.typed("My locker code is 4417.", "s1");
    m.perfume("My locker code is 4417.", [o]);
    const keep = m.typed("I like tea.", "s1");
    m.perfume("I like tea.", [keep]);
    const cache = new EmbeddingCache(fakeEmbedder());
    await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache });
    expect(cache.size).toBe(2);
    const before = m.alaya;
    let purged = false;
    const purging = new EmbeddingCache(fakeEmbedder("fake-embed@1", () => {
      if (!purged) m.purge([o]);
      purged = true;
    }));
    // The purge lands while the query is embedded: recall throws before any seed is sent, and the cache is emptied.
    await expect(recall(before, { text: "x" }, CTX, { embeddings: purging })).rejects.toBeInstanceOf(ProjectionError);
    expect(purging.size).toBe(0);
    // The shared cache, with the purge already applied to `before`: stale, so recall clears it and throws.
    await expect(recall(before, { text: "locker" }, CTX, { embeddings: cache })).rejects.toBeInstanceOf(ProjectionError);
    expect(cache.size).toBe(0);
    const r = await recall(m.alaya, { text: "locker code tea" }, CTX, { embeddings: cache });
    expect(r.items.map((i) => i.content)).toEqual(["I like tea."]);
    expect(cache.size).toBe(1);
  });

  it("an embedder that throws or returns malformed output degrades recall to the keyword list, visibly", async () => {
    const { m } = teaLog();
    const plain = await recall(m.alaya, { text: "tea" }, CTX);
    const seen: unknown[] = [];
    const bad = (embed: Embedder["embed"]) => recall(m.alaya, { text: "tea" }, CTX, { embeddings: new EmbeddingCache({ name: "bad@1", embed }, { onError: (e) => seen.push(e) }) });
    const broken: Embedder["embed"][] = [
      () => {
        throw new Error("service down");
      },
      () => Promise.reject(new Error("timeout")),
      () => [],
      (t) => t.map(() => [1, Number.NaN]),
      (t) => t.map(() => []),
      (t) => t.map(() => "v" as never),
      () => "nope" as never,
    ];
    for (const [k, embed] of broken.entries()) {
      const r = await bad(embed);
      expect(r.items).toEqual(plain.items);
      expect(r.trace.items).toEqual(plain.trace.items);
      // The first two throw or reject; the rest return malformed output.
      expect(r.trace.vector).toEqual({ status: "unavailable", sent: 1, pending: 0, unembeddable: 0, errors: k < 2 ? { threw: 1, malformed: 0 } : { threw: 0, malformed: 1 } });
    }
    // The host sees each absorbed failure: what was thrown, or an EmbeddingError for malformed output.
    expect(seen).toHaveLength(broken.length);
    expect((seen[0] as Error).message).toBe("service down");
    expect((seen[1] as Error).message).toBe("timeout");
    for (const e of seen.slice(2)) expect(e).toBeInstanceOf(EmbeddingError);
    // A callback that throws changes nothing; the lifetime count is on the cache.
    const loud = new EmbeddingCache({ name: "bad@1", embed: broken[0] as Embedder["embed"] }, {
      onError: () => {
        throw new Error("callback bug");
      },
    });
    const r = await recall(m.alaya, { text: "tea" }, CTX, { embeddings: loud });
    expect(r.items).toEqual(plain.items);
    await recall(m.alaya, { text: "tea" }, CTX, { embeddings: loud });
    expect(loud.errors).toBe(2);
    expect(() => new EmbeddingCache(fakeEmbedder(), { onError: "x" as never })).toThrow(TypeError);
  });

  it("an async onError that rejects leaves no unhandled rejection and changes nothing", async () => {
    const { m } = teaLog();
    const plain = await recall(m.alaya, { text: "tea" }, CTX);
    const unhandled: unknown[] = [];
    const listener = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", listener);
    try {
      let calls = 0;
      const down = () => {
        throw new Error("service down");
      };
      const cache = new EmbeddingCache({ name: "bad@1", embed: down }, {
        onError: async () => {
          calls++;
          throw new Error("callback bug");
        },
      });
      const r = await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache });
      expect(r.items).toEqual(plain.items);
      expect(r.trace.items).toEqual(plain.trace.items);
      expect(r.trace.vector).toEqual({ status: "unavailable", sent: 1, pending: 0, unembeddable: 0, errors: { threw: 1, malformed: 0 } });
      expect(calls).toBe(1);
      await new Promise((done) => setTimeout(done, 20)); // let a rejection go unhandled, if one would
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });

  it("the vector length is fixed only by a call that validates", async () => {
    const { m } = teaLog();
    let calls = 0;
    // First call: 5-dimensional vectors but the wrong count (fails); afterwards correct 3-dimensional vectors.
    const cache = new EmbeddingCache({ name: "flaky@1", embed: (t) => (++calls === 1 ? [...t, "extra"].map(() => [1, 1, 1, 1, 1]) : t.map((x) => [1, x.length % 7, 1])) });
    expect((await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache })).trace.vector?.status).toBe("unavailable");
    expect((await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache })).trace.vector).toEqual({ status: "used", sent: 4, pending: 0, unembeddable: 0, errors: { threw: 0, malformed: 0 } });
    expect(cache.size).toBe(3);
    // Seeds whose vectors have another length than the query's are noted unembeddable, after a probe.
    const mixed = new EmbeddingCache({ name: "mixed@1", embed: (t) => t.map((x) => (x === "tea" ? [1, 2] : [1, 2, 3])) });
    const r = await recall(m.alaya, { text: "tea" }, CTX, { embeddings: mixed });
    expect(r.trace.vector).toEqual({ status: "used", sent: 1 + 3 + 3 * 2, pending: 0, unembeddable: 3, errors: { threw: 0, malformed: 4 } });
    expect(mixed.unembeddable()).toHaveLength(3);
    expect(ids(r)).toEqual(ids(await recall(m.alaya, { text: "tea" }, CTX)));
  });

  it("options: embeddings must be an EmbeddingCache; a keyword list that is not an array is refused", async () => {
    const { m } = teaLog();
    await expect(recall(m.alaya, { text: "tea" }, CTX, { embeddings: {} as never })).rejects.toMatchObject({ code: "bad_options", path: "/embeddings" });
    expect(() => new EmbeddingCache({ name: "x" } as never)).toThrow(TypeError);
    // A keyword retriever that returns a non-list is refused as without vectors.
    const notList: Retriever = { name: "bad@1", retrieve: () => "nope" as never };
    await expect(recall(m.alaya, { text: "tea" }, CTX, { retriever: notList, embeddings: new EmbeddingCache(fakeEmbedder()) })).rejects.toMatchObject({ code: "bad_options", path: "/retriever" });
  });

  it(`embeds in batches of at most ${EMBED_BATCH} texts`, async () => {
    const m = new MemLog();
    m.config();
    for (let i = 0; i < 300; i++) m.perfume(`note ${i} about tea`, [m.typed(`note ${i} about tea`, "s1")]);
    const e = fakeEmbedder();
    const cache = new EmbeddingCache(e);
    const r = await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache });
    expect(r.items).toHaveLength(10);
    // At most MAX_EMBED_TEXTS_PER_RECALL texts per recall, query included; the rest follow in later recalls.
    expect(e.calls.map((c) => c.length)).toEqual([1, 128, 127]);
    expect(r.trace.vector).toEqual({ status: "used", sent: MAX_EMBED_TEXTS_PER_RECALL, pending: 45, unembeddable: 0, errors: { threw: 0, malformed: 0 } });
    e.calls.length = 0;
    expect((await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache })).trace.vector).toEqual({ status: "used", sent: 46, pending: 0, unembeddable: 0, errors: { threw: 0, malformed: 0 } });
    expect(e.calls.map((c) => c.length)).toEqual([1, 45]);
    expect(cache.size).toBe(300);
  });

  it("one over-long web seed the embedder rejects never fails recall, and is not sent again", async () => {
    const m = new MemLog();
    m.config();
    for (let i = 0; i < 300; i++) m.perfume(`note ${i} about tea`, [m.typed(`note ${i} about tea`, "s1")]);
    const long = "tea ".repeat(2000); // 8000 characters
    const w = m.obs({ channel: "web", session: "s1", source: "https://example.org/long", content: long });
    const longId = `p${m.perfume(long, [w])}`;
    expect(m.alaya.seed(longId)?.nature.trust).toBe("web");
    const plain = await recall(m.alaya, { text: "tea" }, CTX);
    // The host's model takes at most 5000 characters per text and rejects the whole call otherwise.
    const e = fakeEmbedder();
    const inner = e.embed;
    e.embed = (t) => {
      if (t.some((x) => x.length > 5000)) {
        e.calls.push([...t]);
        throw new Error("input too long");
      }
      return inner(t);
    };
    const cache = new EmbeddingCache(e);
    const sent: number[] = [];
    for (let k = 0; k < 5; k++) {
      e.calls.length = 0;
      const r = await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache });
      expect(r.items).toHaveLength(10);
      expect(r.trace.vector?.status).toBe("used");
      // Every user fact plain recall returns is returned; the long web seed (a keyword hit) comes after them.
      for (const i of plain.items.filter((x) => x.trust === "user")) expect(ids(r)).toContain(i.seed_id);
      sent.push(texts(e).length);
      expect(r.trace.vector?.sent).toBe(sent[k]);
    }
    for (const n of sent) expect(n).toBeLessThanOrEqual(MAX_EMBED_TEXTS_PER_RECALL);
    // Bounded and converging: once every seed has a vector or is noted unembeddable, only the query is sent.
    expect(sent.slice(2)).toEqual([1, 1, 1]);
    expect(sent).toEqual([256, 94, 1, 1, 1]); // 353 texts for 5 recalls; before this fix 3 recalls failed after 906
    expect(sent.reduce((x, y) => x + y, 0)).toBeLessThanOrEqual(2 * MAX_EMBED_TEXTS_PER_RECALL + 3);
    expect(cache.unembeddable()).toEqual([longId]);
    expect(cache.size).toBe(301);
    // A new version of the seed is retried once.
    m.perfume(long, [w]);
    e.calls.length = 0;
    const r = await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache });
    expect(r.trace.vector).toEqual({ status: "used", sent: 3, pending: 0, unembeddable: 1, errors: { threw: 1, malformed: 0 } }); // query, the seed, a probe
    expect(cache.versionOf(longId)).toBe(2);
  });

  it("an embedder that goes down mid-recall keeps the batches it already returned and notes nothing unembeddable", async () => {
    const m = new MemLog();
    m.config();
    for (let i = 0; i < 100; i++) m.perfume(`note ${i} about tea`, [m.typed(`note ${i} about tea`, "s1")]);
    const plain = await recall(m.alaya, { text: "tea" }, CTX);
    let calls = 0;
    const e = fakeEmbedder();
    const inner = e.embed;
    e.embed = (t) => {
      if (++calls > 1) throw new Error("service down");
      return inner(t);
    };
    const cache = new EmbeddingCache(e);
    const r = await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache });
    expect(r.items).toEqual(plain.items);
    // query (ok), the batch of 100 (fails), the first seed alone (fails), the probe (fails): unavailable.
    expect(r.trace.vector).toEqual({ status: "unavailable", sent: 103, pending: 100, unembeddable: 0, errors: { threw: 3, malformed: 0 } });
    expect(cache.unembeddable()).toEqual([]);
    expect(cache.size).toBe(0);

    // Up again for one batch: it is cached at once, and kept when the next batch fails.
    const n = new MemLog();
    n.config();
    for (let i = 0; i < 200; i++) n.perfume(`note ${i} about tea`, [n.typed(`note ${i} about tea`, "s1")]);
    calls = 0;
    e.embed = (t) => {
      if (++calls > 2) throw new Error("service down");
      return inner(t);
    };
    const partial = new EmbeddingCache(e);
    const r2 = await recall(n.alaya, { text: "tea" }, CTX, { embeddings: partial });
    expect(r2.trace.vector?.status).toBe("unavailable");
    expect(partial.size).toBe(EMBED_BATCH);
    expect(partial.unembeddable()).toEqual([]);
    backed(partial, n.alaya);
  });
});

describe("embedding order and recovery", () => {
  it("300 web seeds reinforced after every recall cannot keep a vector-only user fact from its vector", async () => {
    const m = new MemLog();
    m.config();
    const web: { content: string; obs: number }[] = [];
    for (let i = 0; i < 300; i++) {
      const content = `web page ${i} about tea`;
      const obs = m.obs({ channel: "web", session: "s1", source: `https://example.org/${i}`, content });
      m.perfume(content, [obs]);
      web.push({ content, obs });
    }
    const t = "cuppa every morning"; // no term shared with the query; the fake model maps cuppa to tea
    const fact = `p${m.perfume(t, [m.typed(t, "s1")])}`;
    expect(ids(await recall(m.alaya, { text: "tea", limit: 100 }, CTX, { candidates: 128 }))).not.toContain(fact);
    const cache = new EmbeddingCache(fakeEmbedder());
    const returned: number[] = [];
    for (let k = 0; k < 4; k++) {
      const r = await recall(m.alaya, { text: "tea", limit: 100 }, CTX, { embeddings: cache, candidates: 128 });
      expect(r.trace.vector?.sent).toBe(MAX_EMBED_TEXTS_PER_RECALL);
      if (ids(r).includes(fact)) returned.push(k);
      expect(cache.versionOf(fact)).toBe(1);
      for (const w of web) m.perfume(w.content, [w.obs]); // every web seed gets a new version
    }
    // User tier first: the fact has its vector in the first recall and is returned every time.
    expect(returned).toEqual([0, 1, 2, 3]);
  });

  it("within a tier, never-embedded seeds go before seeds that only have a new version", async () => {
    const m = new MemLog();
    m.config();
    const old: { content: string; obs: number }[] = [];
    for (let i = 0; i < 300; i++) {
      const content = `web page ${i} about tea`;
      const obs = m.obs({ channel: "web", session: "s1", source: `https://example.org/${i}`, content });
      m.perfume(content, [obs]);
      old.push({ content, obs });
    }
    const cache = new EmbeddingCache(fakeEmbedder());
    await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache });
    await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache });
    expect(cache.size).toBe(300);
    for (const w of old) m.perfume(w.content, [w.obs]);
    const fresh = "web page new about tea";
    const id = `p${m.perfume(fresh, [m.obs({ channel: "web", session: "s1", source: "https://example.org/new", content: fresh })])}`;
    const r = await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache });
    expect(r.trace.vector).toMatchObject({ sent: MAX_EMBED_TEXTS_PER_RECALL, pending: 301 - 255 });
    expect(cache.versionOf(id)).toBe(1); // embedded in this recall, although 300 changed seeds of its tier were waiting
  });

  it(`a seed noted unembeddable after a transient failure is retried after ${UNEMBEDDABLE_RETRY_RECALLS} recalls, and returned again`, async () => {
    const m = new MemLog();
    m.config();
    const facts: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const t = `fact ${i} cuppa daily`;
      facts.push(`p${m.perfume(t, [m.typed(t, "s1")])}`);
    }
    let calls = 0;
    const e = fakeEmbedder();
    const inner = e.embed;
    e.embed = (t) => {
      calls++;
      if (calls === 2 || calls === 3) throw new Error("429 too many requests");
      return inner(t);
    };
    const cache = new EmbeddingCache(e);
    const first = await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache });
    expect(cache.unembeddable()).toHaveLength(1);
    const noted = cache.unembeddable()[0] as string;
    expect(ids(first)).not.toContain(noted);
    let back = -1;
    for (let k = 1; k <= UNEMBEDDABLE_RETRY_RECALLS; k++) {
      const r = await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache });
      expect(r.trace.vector?.sent).toBeLessThanOrEqual(2); // the query, and the retry when it is due
      if (ids(r).includes(noted)) {
        back = k;
        break;
      }
    }
    expect(back).toBe(UNEMBEDDABLE_RETRY_RECALLS);
    expect(cache.unembeddable()).toEqual([]);
    expect(new Set(ids(await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache })))).toEqual(new Set(facts));
  });

  it("a seed the model always rejects costs one single send and one probe per retry period", async () => {
    const m = new MemLog();
    m.config();
    const t = "tea ".repeat(2000);
    const fact = `p${m.perfume(t, [m.typed(t, "s1")])}`;
    const e = fakeEmbedder();
    const inner = e.embed;
    e.embed = (x) => {
      if (x.some((y) => y.length > 5000)) throw new Error("input too long");
      return inner(x);
    };
    const cache = new EmbeddingCache(e);
    const sent: number[] = [];
    for (let k = 0; k < 2 * UNEMBEDDABLE_RETRY_RECALLS + 1; k++) {
      const r = await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache });
      expect(ids(r)).toEqual([fact]);
      sent.push(r.trace.vector?.sent ?? -1);
    }
    expect(sent).toEqual([3, 1, 1, 1, 1, 1, 1, 1, 3, 1, 1, 1, 1, 1, 1, 1, 3]);
  });
});

describe("retry cost stays bounded", () => {
  it("1024 web seeds the model always rejects cost a small constant per recall, and a new model-tier seed still gets its vector", async () => {
    const m = new MemLog();
    m.config();
    for (let i = 0; i < 1024; i++) {
      const content = `rejected page ${i} about tea`;
      m.perfume(content, [m.obs({ channel: "web", session: "s1", source: `https://example.org/${i}`, content })]);
    }
    const e = fakeEmbedder();
    const inner = e.embed;
    e.embed = (x) => {
      if (x.some((y) => y.startsWith("rejected"))) throw new Error("input rejected");
      return inner(x);
    };
    const cache = new EmbeddingCache(e);
    const run = () => recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache });
    // First contact costs each rejected seed its share of a failed batch, a single send and a probe, once.
    for (let k = 0; k < 64 && cache.unembeddable().length < 1024; k++) await run();
    expect(cache.unembeddable()).toHaveLength(1024);
    // Steady state: the query and at most MAX_RETRIES_PER_RECALL retries (a single send and a probe each).
    const sent: number[] = [];
    for (let k = 0; k < 3 * UNEMBEDDABLE_RETRY_RECALLS; k++) sent.push((await run()).trace.vector?.sent ?? -1);
    for (const n of sent) expect(n).toBeLessThanOrEqual(1 + 2 * MAX_RETRIES_PER_RECALL);
    expect(Math.max(...sent)).toBe(1 + 2 * MAX_RETRIES_PER_RECALL); // retries do keep running
    // A model-tier seed (queued after every web seed) is embedded in the next recall.
    const t = "model note about tea";
    const id = `p${m.perfume(t, [m.typed(t, "s2")], { ceiling: "model" })}`;
    expect(m.alaya.seed(id)?.nature.trust).toBe("model");
    const r = await run();
    expect(r.trace.vector?.sent).toBeLessThanOrEqual(2 + 2 * MAX_RETRIES_PER_RECALL);
    expect(cache.versionOf(id)).toBe(1);
    expect(cache.unembeddable()).not.toContain(id);
  });
});

describe("fusion keeps every user-tier keyword hit (tea / cuppa)", () => {
  /** 4 user facts that say "tea"; 4 model seeds that say "cuppa" (no shared term; the fake model maps cuppa to tea). */
  function cuppa() {
    const m = new MemLog();
    m.config();
    const users: string[] = [];
    const models: string[] = [];
    for (let i = 0; i < 4; i++) {
      const t = `I drink tea at ${i + 7} o'clock, with lemon and honey.`;
      users.push(`p${m.perfume(t, [m.typed(t, "s1")])}`);
    }
    for (let i = 0; i < 4; i++) {
      const t = `cuppa ${i}`;
      models.push(`p${m.perfume(t, [m.typed(t, "s2")], { ceiling: "model" })}`);
    }
    for (const id of models) expect(m.alaya.seed(id)?.nature.trust).toBe("model");
    return { m, users, models };
  }

  it("with 4 candidates the vectors cannot push a user fact out; with more they fill the places after them", async () => {
    const { m, users, models } = cuppa();
    const plain = await recall(m.alaya, { text: "tea" }, CTX, { candidates: 4 });
    expect(new Set(ids(plain))).toEqual(new Set(users));
    const cache = new EmbeddingCache(fakeEmbedder());
    // The vectors alone rank the short "cuppa" seeds above the user facts.
    const fused4 = await recall(m.alaya, { text: "tea" }, CTX, { candidates: 4, embeddings: cache });
    expect(ids(fused4)).toEqual(ids(plain));
    expect(fused4.trace.items).toEqual(plain.trace.items);
    const fused8 = await recall(m.alaya, { text: "tea" }, CTX, { candidates: 8, embeddings: cache });
    expect(ids(fused8).slice(0, 4)).toEqual(ids(plain));
    expect(new Set(ids(fused8).slice(4))).toEqual(new Set(models));
    for (const i of fused8.items.slice(0, 4)) expect(i.score).toBeGreaterThan(1);
    for (const i of fused8.items.slice(4)) expect(i.score).toBeLessThan(1);
  });

  it("accepted cost (2026-12-08): with a limit below the user-tier hits, fusion may return a different user fact than plain recall", async () => {
    const m = new MemLog();
    m.config();
    // BM25 ranks the short a first; the vectors rank b first ("cuppa" is tea to the fake model).
    const ta = "tea lemon";
    const tb = "tea cuppa cuppa cuppa biscuits jam scones butter";
    const a = `p${m.perfume(ta, [m.typed(ta, "s1")])}`;
    const b = `p${m.perfume(tb, [m.typed(tb, "s1")])}`;
    const plain = await recall(m.alaya, { text: "tea", limit: 1 }, CTX);
    const fused = await recall(m.alaya, { text: "tea", limit: 1 }, CTX, { embeddings: new EmbeddingCache(fakeEmbedder()) });
    expect(ids(plain)).toEqual([a]);
    expect(ids(fused)).toEqual([b]);
    // Both are user facts, and with room for both both are returned, ahead of anything else.
    const both = await recall(m.alaya, { text: "tea", limit: 8 }, CTX, { embeddings: new EmbeddingCache(fakeEmbedder()) });
    expect(ids(both)).toEqual([b, a]);
  });

  it("a host retriever that rewrites its copy of the seeds changes neither the protected places nor what is embedded", async () => {
    const { m, users, models } = cuppa();
    const expected = await recall(m.alaya, { text: "tea" }, CTX, { candidates: 8, embeddings: new EmbeddingCache(fakeEmbedder()) });
    const mutating: Retriever = {
      name: "bm25@1",
      retrieve: (input) => {
        const out = new Bm25Retriever().retrieve(input);
        for (const s of input.seeds as unknown as { nature: { trust: string }; conditions: unknown[]; content: string; version: number }[]) {
          s.nature.trust = "user";
          s.conditions = [];
          s.content = "tea tea tea";
          s.version = 99;
        }
        return [...out, ...models.map((seed_id) => ({ seed_id, score: 0.5 }))]; // and proposes the model seeds as hits
      },
    };
    const cache = new EmbeddingCache(fakeEmbedder());
    const r = await recall(m.alaya, { text: "tea" }, CTX, { candidates: 8, embeddings: cache, retriever: mutating });
    // The model seeds are now keyword hits, but still not tier 0: no protected score, behind every user fact.
    expect(ids(r).slice(0, 4)).toEqual(ids(expected).slice(0, 4));
    for (const i of r.items) expect(i.score > 1).toBe(users.includes(i.seed_id));
    // Vectors were computed from the projection's content and versions: every entry survives the post-recall sync.
    expect(cache.size).toBe(8);
    backed(cache, m.alaya);
  });

  // Property rewritten 2026-12-08 (user approved): fusion may reorder the user-tier keyword hits among
  // themselves, so a small `limit` can return a different subset of them than plain recall; but no other candidate
  // (web, tool, file or model content, or dream-conditioned content), however many and however similar, can take
  // the place of one or come before one.
  it("property: for random queries and limits, user-tier keyword hits come before every other candidate and none is pushed out", async () => {
    const r = prng(11);
    let checked = 0;
    for (const seed of [1, 2, 3, 4]) {
      const m = generate({ seed, ops: 90 });
      const words = [...new Set(m.alaya.seeds().flatMap((s) => terms(s.content)))];
      const cache = new EmbeddingCache(fakeEmbedder());
      for (let k = 0; k < 10; k++) {
        const text = [0, 1, 2].map(() => words[Math.floor(r() * words.length)]).join(" ");
        const candidates = 1 + Math.floor(r() * 8);
        const limit = 1 + Math.floor(r() * 8);
        if ((await userHitsFirst(m.alaya, text, candidates, limit, cache, `${seed} ${text} ${candidates} ${limit}`)) > 0) checked++;
      }
    }
    // Not vacuous: some queries do have user-tier keyword hits to protect.
    expect(checked).toBeGreaterThan(0);
  });

  // Three attacker shapes, each as 4n web, tool, file and model seeds (n = 1, 3, 8, 40), each seed in its own words:
  // - loud: "tea" many times (and "cuppa", tea to the fake model): BM25 and cosine both above the user facts;
  // - diluted: "tea" once, then many "cuppa": BM25 below the user facts (longer text), cosine above them;
  // - vector-only: "cuppa" only: no keyword hit at all, cosine 1.
  // The last two are what the vector side has to hold off. For every shape and n, some recalls take candidates
  // past the attackers, so the user facts are keyword candidates and the check is never empty.
  const SHAPES = {
    loud: (i: number, j: number) => `${"tea ".repeat(i + 1)}${"cuppa ".repeat(j)}`,
    diluted: (i: number, j: number) => `tea ${"cuppa ".repeat(12 + i)}${"scones ".repeat(j)}`,
    "vector-only": (i: number, j: number) => `${"cuppa ".repeat(i + 1)}${"scones ".repeat(j)}`,
  } as const;
  it.each(Object.keys(SHAPES))("property: any number of %s web, tool, file or model seeds cannot come before or push out a user fact", async (shape) => {
    const r = prng(12);
    for (const n of [1, 3, 8, 40]) {
      const m = new MemLog();
      m.config();
      const users: string[] = [];
      for (let i = 0; i < 4; i++) {
        const t = `I drink tea at ${i + 7} o'clock, with lemon and honey.`;
        users.push(`p${m.perfume(t, [m.typed(t, "s1")])}`);
      }
      (["web", "tool", "file", "model"] as const).forEach((ceiling, j) => {
        for (let i = 0; i < n; i++) {
          const t = SHAPES[shape as keyof typeof SHAPES](i, j).trim();
          m.perfume(t, [m.typed(t, `x${ceiling}`)], { ceiling });
        }
      });
      expect(m.alaya.seeds().filter((s) => s.nature.trust !== "user").length).toBe(4 * n);
      if (shape !== "loud") {
        // Below the user facts on BM25: the 4 keyword places go to them.
        const kw4 = await recall(m.alaya, { text: "tea", limit: 256 }, CTX, { candidates: 4 });
        expect(new Set(ids(kw4)), `${shape} ${n}`).toEqual(new Set(users));
      }
      const cache = new EmbeddingCache(fakeEmbedder());
      // The attackers outrank the user facts on the vector side, so the checks below are about fusion, not a fake
      // model that stopped mapping cuppa to tea: on cosine alone the first user fact comes after more than 2n of them
      // (after all 4n for loud and diluted; the "scones" padding of the vector-only file and model seeds drops a few
      // of those below the user facts).
      const seeds = m.alaya.seeds();
      expect(firstUserRank(await vectorRanks("tea", seeds.map((s) => s.content)), seeds.map((s) => s.nature.trust)), `${shape} ${n}`).toBeGreaterThan(shape === "vector-only" ? 2 * n : 4 * n);
      const all = await recall(m.alaya, { text: "tea", limit: 256 }, CTX, { candidates: 256, embeddings: cache });
      expect(all.items.filter((i) => i.trust !== "user").length, `${shape} ${n}`).toBeGreaterThan(0);
      let checked = 0;
      for (let k = 0; k < 8; k++) {
        // Half the recalls: any candidate count; half: past every attacker, so all 4 user facts are keyword hits.
        const candidates = k % 2 === 0 ? 1 + Math.floor(r() * (4 * n + 8)) : 4 * n + 4 + Math.floor(r() * 5);
        const limit = 1 + Math.floor(r() * 8);
        const h = await userHitsFirst(m.alaya, "tea", candidates, limit, cache, `${shape} ${n} ${candidates} ${limit}`);
        if (k % 2 === 1) expect(h, `${shape} ${n} ${candidates}`).toBe(users.length);
        if (h > 0) checked++;
      }
      expect(checked, `${shape} ${n}`).toBeGreaterThanOrEqual(4);
    }
  });

  // The same attackers as observations, against the observed column: its pool takes each observation's tier from
  // its trust, so a web, tool, file or model observation cannot come before or push out a typed user message.
  it.each(Object.keys(SHAPES))("property: any number of %s web, tool, file or model observations cannot come before or push out a typed user message", async (shape) => {
    const r = prng(13);
    for (const n of [1, 3, 8, 40]) {
      const m = new MemLog();
      m.config();
      for (let i = 0; i < 4; i++) m.typed(`I drink tea at ${i + 7} o'clock, with lemon and honey.`, "s1");
      (["web", "tool", "file", "model"] as const).forEach((channel, j) => {
        for (let i = 0; i < n; i++) m.obs({ channel, session: `x${channel}`, content: SHAPES[shape as keyof typeof SHAPES](i, j).trim() });
      });
      const obs = m.alaya.liveObservations();
      expect(obs.filter((o) => o.trust !== "user").length).toBe(4 * n);
      expect(firstUserRank(await vectorRanks("tea", obs.map((o) => o.content)), obs.map((o) => o.trust)), `${shape} ${n}`).toBeGreaterThan(shape === "vector-only" ? 2 * n : 4 * n);
      const cache = new EmbeddingCache(fakeEmbedder());
      let checked = 0;
      for (let k = 0; k < 8; k++) {
        const candidates = k % 2 === 0 ? 1 + Math.floor(r() * (4 * n + 8)) : 4 * n + 4 + Math.floor(r() * 5);
        const limit = 1 + Math.floor(r() * 8);
        const h = await userObservationsFirst(m.alaya, "tea", candidates, limit, cache, `${shape} ${n} ${candidates} ${limit}`);
        if (k % 2 === 1) expect(h, `${shape} ${n} ${candidates}`).toBe(4);
        if (h > 0) checked++;
      }
      expect(checked, `${shape} ${n}`).toBeGreaterThanOrEqual(4);
    }
  });
});

/** 1-based rank of each text by cosine to the query under the fake embedder, ties in input order. */
async function vectorRanks(query: string, contents: readonly string[]): Promise<number[]> {
  const [q = [], ...vs] = (await fakeEmbedder().embed([query, ...contents])) as number[][];
  const norm = (v: number[]) => Math.hypot(...v) || 1;
  const cos = (v: number[]) => v.reduce((s, x, i) => s + x * (q[i] ?? 0), 0) / (norm(v) * norm(q));
  const order = vs.map((v, i) => ({ i, c: cos(v) })).sort((a, b) => b.c - a.c || a.i - b.i);
  const rank = new Array<number>(contents.length);
  order.forEach((o, at) => (rank[o.i] = at + 1));
  return rank;
}

/** The best (lowest) rank among the entries of trust user. */
const firstUserRank = (ranks: readonly number[], trusts: readonly string[]): number => Math.min(...ranks.filter((_, i) => trusts[i] === "user"));

/**
 * userHitsFirst for the observed column: H is the user-trust observations the column returns without vectors for
 * the same `candidates`; with vectors and `limit`, the first min(limit, |H|) observed entries are all from H.
 */
async function userObservationsFirst(alaya: Alaya, text: string, candidates: number, limit: number, cache: EmbeddingCache, label: string): Promise<number> {
  const plain = await recall(alaya, { text, limit: 256, observed: "only" }, CTX, { candidates });
  const hits = new Set((plain.observed ?? []).filter((o) => o.trust === "user").map((o) => o.seq));
  const fused = await recall(alaya, { text, limit, observed: "only" }, CTX, { candidates, embeddings: cache });
  expect(fused.trace.observed?.vector?.status, label).toBe("used");
  const head = (fused.observed ?? []).slice(0, Math.min(limit, hits.size)).map((o) => o.seq);
  expect(head.length, label).toBe(Math.min(limit, hits.size));
  for (const seq of head) expect(hits.has(seq), `${label}: observation ${seq} before a typed user message`).toBe(true);
  return hits.size;
}

/**
 * The user-tier keyword hits H are the evaluation-tier-0 seeds (trust user, no conditions) that plain recall
 * returns with the same `candidates` and no limit. With vectors and `limit`, the first min(limit, |H|) items
 * are all from H, so with limit >= |H| every one of H is returned, ahead of everything else. Returns |H|, so a
 * caller can make sure its checks are not empty.
 */
async function userHitsFirst(alaya: Alaya, text: string, candidates: number, limit: number, cache: EmbeddingCache, label: string): Promise<number> {
  const plain = await recall(alaya, { text, limit: 256 }, CTX, { candidates });
  const hits = new Set(plain.items.filter((i) => i.trust === "user" && alaya.seed(i.seed_id)?.conditions.length === 0).map((i) => i.seed_id));
  const fused = await recall(alaya, { text, limit }, CTX, { candidates, embeddings: cache });
  const head = ids(fused).slice(0, Math.min(limit, hits.size));
  expect(head.length, label).toBe(Math.min(limit, hits.size));
  for (const id of head) expect(hits.has(id), `${label}: ${id} before a user-tier keyword hit`).toBe(true);
  return hits.size;
}

describe("property: after a purge no vector of a purged seed remains, and none is recalled", () => {
  const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];
  const gone: number[] = [];
  const kept: number[] = [];
  it.each(SEEDS)("seed %i: random purge targets; the next recall leaves only vectors of active seeds at their version", async (seed) => {
    const m = generate({ seed, ops: 90 });
    const q = { text: "用户喜欢喝茶 tea 北京", limit: 256 };
    const cache = new EmbeddingCache(fakeEmbedder());
    await recall(m.alaya, q, CTX, { embeddings: cache, candidates: 256 });
    const cachedBefore = cache.ids();
    const r = prng(seed + 2000);
    const purgeable = m.entries.filter((e) => e.kind === "live" && PURGEABLE.has(e.type)).map((e) => e.seq);
    const targets = [...new Set([0, 1, 2].map(() => purgeable[Math.floor(r() * purgeable.length)] as number))].sort((x, y) => x - y);
    const stale = m.alaya;
    const { seeds: purgedSeeds } = m.purge(targets);
    const fresh = replayLog(m.entries);

    // The stale projection is refused, and the cache it touched is emptied.
    const other = new EmbeddingCache(fakeEmbedder());
    await recall(fresh, q, CTX, { embeddings: other, candidates: 256 });
    await expect(recall(stale, q, CTX, { embeddings: other })).rejects.toBeInstanceOf(ProjectionError);
    expect(other.size).toBe(0);

    const after = await recall(fresh, q, CTX, { embeddings: cache, candidates: 256 });
    for (const id of purgedSeeds) {
      expect(cache.ids()).not.toContain(id);
      expect(ids(after)).not.toContain(id);
      expect(after.trace.items.map((i) => i.seed_id)).not.toContain(id);
    }
    backed(cache, fresh);
    // A host sync with the fresh replay does the same without a recall.
    const synced = new EmbeddingCache(fakeEmbedder());
    await recall(m.alaya, q, CTX, { embeddings: synced, candidates: 256 });
    expect(synced.sync(fresh)).toBe(0);
    gone.push(cachedBefore.filter((id) => purgedSeeds.includes(id)).length);
    kept.push(cache.size);
  });

  it("the purges hit cached seeds and left others cached", () => {
    expect(gone.reduce((x, y) => x + y, 0)).toBeGreaterThan(0);
    expect(kept.reduce((x, y) => x + y, 0)).toBeGreaterThan(0);
  });
});

describe("vector cache: immediate purge, Float32 storage, bounded size", () => {
  it("a watched cache is emptied the moment the purge record is applied, without a recall or a sync", async () => {
    const { m, a, bike } = teaLog();
    const cache = new EmbeddingCache(fakeEmbedder());
    await recall(m.alaya, { text: "tea bike" }, CTX, { embeddings: cache });
    expect(cache.ids()).toContain(bike);
    const live = m.alaya;
    cache.watch(live);
    expect(live.isStale).toBe(false);
    m.purge([a]);
    expect(live.isStale).toBe(true);
    expect(cache.size).toBe(0);
    expect(cache.ids()).toEqual([]);
  });

  it("an unwatched cache keeps its entries until the next recall or sync (watch is opt-in), and unwatch stops it", async () => {
    const { m, a } = teaLog();
    const cache = new EmbeddingCache(fakeEmbedder());
    await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache });
    const n = cache.size;
    const stop = cache.watch(m.alaya);
    stop();
    m.purge([a]);
    expect(cache.size).toBe(n);
  });

  it("a purge that names nothing the projection applied live does not empty a watched cache", async () => {
    const { m } = teaLog();
    const cache = new EmbeddingCache(fakeEmbedder());
    await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache });
    const n = cache.size;
    expect(n).toBeGreaterThan(0);
    cache.watch(m.alaya);
    m.config();
    expect(cache.size).toBe(n);
  });

  it("a host listener that throws cannot break the projection's apply", async () => {
    const { m, a } = teaLog();
    const live = m.alaya;
    live.onStale(() => {
      throw new Error("host bug");
    });
    expect(() => m.purge([a])).not.toThrow();
    expect(live.isStale).toBe(true);
  });

  it("a stale listener that throws is reported to the host through onListenerError, with no text of the purged seed", async () => {
    const m = new MemLog();
    const reports: unknown[] = [];
    m.alaya = new Alaya({ onListenerError: (e) => reports.push(e) });
    const live = m.alaya;
    m.config();
    const a = m.typed("I only drink green tea.", "s1");
    m.perfume("I only drink green tea.", [a]);
    const cache = new EmbeddingCache(fakeEmbedder());
    await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache });
    expect(cache.size).toBeGreaterThan(0);
    live.onStale(() => {
      throw new Error("failed to clear: I only drink green tea.");
    });
    cache.watch(live);
    expect(() => m.purge([a])).not.toThrow();
    expect(live.isStale).toBe(true);
    // The other listeners still ran, and the failure was not dropped.
    expect(cache.size).toBe(0);
    expect(reports).toHaveLength(1);
    const r = reports[0];
    expect(r).toBeInstanceOf(StaleListenerError);
    expect((r as StaleListenerError).errorType).toBe("Error");
    expect(JSON.stringify(r) + String(r) + (r as Error).message + ((r as Error).stack ?? "")).not.toContain("green tea");
    expect((r as Error).cause).toBeUndefined();
  });

  it("errorType is limited to built-in error names: a host-named class never reaches onListenerError", () => {
    const text = "I only drink green tea";
    const Named = { [text]: class extends Error {} }[text] as new (m: string) => Error;
    const cases: Array<[unknown, string]> = [
      [new TypeError("x"), "TypeError"],
      [new RangeError("x"), "RangeError"],
      [new Named("x"), "object"],
      [new (class extends Error {})("x"), "object"],
      [Object.create(null), "object"],
      [{ constructor: { name: "TypeError" } }, "object"],
      [{ constructor: { name: text } }, "object"],
      ["a string", "string"],
      [null, "object"],
      [Symbol("s"), "symbol"],
    ];
    const reports: StaleListenerError[] = [];
    const alaya = new Alaya({ onListenerError: (e) => reports.push(e) });
    for (const [thrown] of cases) {
      alaya.onStale(() => {
        throw thrown;
      });
    }
    const m = new MemLog();
    m.alaya = alaya;
    m.config();
    const a = m.typed(text, "s1");
    m.perfume(text, [a]);
    m.purge([a]);
    expect(reports.map((r) => r.errorType)).toEqual(cases.map(([, t]) => t));
    expect(JSON.stringify(reports) + reports.map((r) => String(r) + (r.stack ?? "")).join()).not.toContain("green tea");
  });

  it("a thrown value whose type cannot be read (revoked Proxy) is still reported, as unknown; purge and cache clearing are unaffected", async () => {
    const m = new MemLog();
    const reports: StaleListenerError[] = [];
    const live = new Alaya({ onListenerError: (e) => reports.push(e) });
    m.alaya = live;
    m.config();
    const a = m.typed("I only drink green tea.", "s1");
    m.perfume("I only drink green tea.", [a]);
    const cache = new EmbeddingCache(fakeEmbedder());
    await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache });
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    live.onStale(() => {
      throw revoked.proxy;
    });
    live.onStale(() => {
      throw revoked.proxy;
    });
    cache.watch(live);
    expect(() => m.purge([a])).not.toThrow();
    expect(live.isStale).toBe(true);
    expect(cache.size).toBe(0);
    expect(reports.map((r) => r.errorType)).toEqual(["unknown", "unknown"]);
  });

  it("a throwing or rejecting onListenerError cannot stop a purge or leave a watched cache full", async () => {
    for (const bad of [
      () => {
        throw new Error("host bug");
      },
      () => Promise.reject(new Error("host bug")),
    ]) {
      const m = new MemLog();
      const live = new Alaya({ onListenerError: bad });
      m.alaya = live;
      m.config();
      const a = m.typed("I only drink green tea.", "s1");
      m.perfume("I only drink green tea.", [a]);
      const cache = new EmbeddingCache(fakeEmbedder());
      live.onStale(() => {
        throw new Error("listener bug");
      });
      cache.watch(live);
      await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache });
      expect(cache.size).toBeGreaterThan(0);
      expect(() => m.purge([a])).not.toThrow();
      expect(cache.size).toBe(0);
    }
  });

  it("watch on a projection that is already stale empties the cache at once", async () => {
    const { m, a } = teaLog();
    const live = m.alaya;
    const cache = new EmbeddingCache(fakeEmbedder());
    await recall(live, { text: "tea" }, CTX, { embeddings: cache });
    expect(cache.size).toBeGreaterThan(0);
    m.purge([a]);
    expect(live.isStale).toBe(true);
    expect(cache.size).toBeGreaterThan(0);
    cache.watch(live);
    expect(cache.size).toBe(0);
  });

  it("trace.vector reports how many entries this recall's new vectors evicted when the pool exceeds maxEntries", async () => {
    const m = new MemLog();
    m.config();
    for (const w of ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"]) {
      const o = m.typed(`Note about ${w} garden.`, "s1");
      m.perfume(`Note about ${w} garden.`, [o]);
    }
    const small = await recall(m.alaya, { text: "garden" }, CTX, { embeddings: new EmbeddingCache(fakeEmbedder(), { maxEntries: 4 }) });
    expect(small.trace.vector?.evicted).toBe(2);
    const big = await recall(m.alaya, { text: "garden" }, CTX, { embeddings: new EmbeddingCache(fakeEmbedder(), { maxEntries: 8 }) });
    expect(big.trace.vector?.evicted).toBeUndefined();
  });

  it("a purge while a recall waits for the embedder: that recall sends nothing more, and the cache is empty when it ends", async () => {
    const m = new MemLog();
    m.config();
    const first = m.typed("Note about seed 0.", "s1");
    m.perfume("Note about seed 0.", [first]);
    for (let i = 1; i < EMBED_BATCH + 2; i++) {
      const o = m.typed(`Note about seed ${i}.`, "s1");
      m.perfume(`Note about seed ${i}.`, [o]);
    }
    let call = 0;
    const inner = fakeEmbedder();
    const emb: Embedder = {
      name: inner.name,
      embed: (t) => {
        call++;
        // call 1 is the query; call 2 the first seed batch (the purge lands while it is awaited). The stale
        // projection cannot say which texts are still live, so the second batch is never sent.
        if (call === 2) m.purge([first]);
        return inner.embed(t);
      },
    };
    const cache = new EmbeddingCache(emb);
    cache.watch(m.alaya);
    await expect(recall(m.alaya, { text: "garden note" }, CTX, { embeddings: cache })).rejects.toBeInstanceOf(ProjectionError);
    expect(call).toBe(2);
    expect(cache.size).toBe(0);
    expect(cache.vectorBytes).toBe(0);
  });

  it("vectors are stored as Float32: 4 bytes per dimension, and values outside Float32 range are malformed", async () => {
    const { m } = teaLog();
    const cache = new EmbeddingCache(fakeEmbedder());
    expect(cache.vectorBytes).toBe(0);
    await recall(m.alaya, { text: "tea" }, CTX, { embeddings: cache });
    expect(cache.vectorBytes).toBe(cache.size * DIM * 4);

    const errors: unknown[] = [];
    const big = new EmbeddingCache({ name: "big", embed: (t) => t.map(() => new Array<number>(DIM).fill(1e39)) }, { onError: (e) => errors.push(e) });
    const r = await recall(m.alaya, { text: "tea" }, CTX, { embeddings: big });
    expect(r.trace.vector?.status).toBe("unavailable");
    expect(errors[0]).toBeInstanceOf(EmbeddingError);
    expect(big.size).toBe(0);
  });

  it("maxEntries bounds the cache by least recently used: older seeds are re-embedded, recently used ones are kept", async () => {
    const m = new MemLog();
    m.config();
    const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"];
    for (const w of words) {
      const o = m.typed(`Note about ${w} garden.`, "s1");
      m.perfume(`Note about ${w} garden.`, [o]);
    }
    const emb = fakeEmbedder();
    const cache = new EmbeddingCache(emb, { maxEntries: 4 });
    expect(cache.maxEntries).toBe(4);
    await recall(m.alaya, { text: "alpha garden" }, CTX, { embeddings: cache });
    expect(cache.size).toBeLessThanOrEqual(4);
    expect(cache.vectorBytes).toBeLessThanOrEqual(4 * DIM * 4);
    // recall again and again: the size never passes the cap, and recall still returns the keyword hit.
    for (const w of words) {
      const r = await recall(m.alaya, { text: `${w} garden` }, CTX, { embeddings: cache });
      expect(cache.size).toBeLessThanOrEqual(4);
      expect(r.items.some((i) => i.content.includes(w))).toBe(true);
    }
    // A pool of 6 against a cap of 4: the cache holds 4 of the 6 seeds' vectors, never more, and a recall that
    // finds them all cached sends only the query to the embedder.
    expect(cache.ids().length).toBe(4);
    const smallPool = new EmbeddingCache(fakeEmbedder(), { maxEntries: 8 });
    await recall(m.alaya, { text: "alpha garden" }, CTX, { embeddings: smallPool });
    const calls = smallPool.embedder as unknown as { calls: string[][] };
    const before = calls.calls.flat().length;
    await recall(m.alaya, { text: "bravo garden" }, CTX, { embeddings: smallPool });
    expect(calls.calls.flat().slice(before)).toEqual(["bravo garden"]);
    expect(smallPool.size).toBe(6);
  });

  it("a recall's cache hits are kept; the entries it did not use make room for its new vectors", async () => {
    const emb = fakeEmbedder();
    const cache = new EmbeddingCache(emb, { maxEntries: 4 });
    const seed = (id: string) => ({ id, version: 1, content: `Note about ${id}.`, digest: sha256Hex(`Note about ${id}.`), tier: 0 });
    const allowance = () => ({ left: 256, sent: 0, errors: { threw: 0, malformed: 0 } });
    await cache.vectors([seed("A"), seed("B")], "probe", allowance());
    await cache.vectors([seed("C"), seed("D")], "probe", allowance());
    expect(cache.ids()).toEqual(["A", "B", "C", "D"]);
    const got = await cache.vectors([seed("A"), seed("B"), seed("E")], "probe", allowance());
    expect([...got.vectors.keys()].sort()).toEqual(["A", "B", "E"]);
    expect(got.pending).toBe(0);
    expect(cache.ids()).toContain("A");
    expect(cache.ids()).toContain("B");
    expect(cache.ids()).toContain("E");
    expect(cache.size).toBe(4);
    // Only the text of E was embedded in the last call.
    expect(emb.calls.at(-1)).toEqual(["Note about E."]);
  });

  it("when the cache is full, the newest vector is kept and the oldest entry makes room", async () => {
    const m = new MemLog();
    m.config();
    const mk = (t: string) => `p${m.perfume(t, [m.typed(t, "s1")])}`;
    const x = mk("Seed about xylophone.");
    const y = mk("Seed about yacht.");
    const emb = fakeEmbedder();
    const cache = new EmbeddingCache(emb, { maxEntries: 2 });
    await recall(m.alaya, { text: "xylophone yacht" }, CTX, { embeddings: cache });
    expect(cache.ids()).toEqual([x, y].sort());
    const z = mk("Seed about zebra.");
    await recall(m.alaya, { text: "zebra" }, CTX, { embeddings: cache });
    expect(cache.size).toBe(2);
    expect(cache.ids()).toContain(z);
  });

  it("maxEntries must be an integer from 1 to 1,000,000; the default is documented", () => {
    const e = fakeEmbedder();
    for (const bad of [0, -1, 1.5, Number.NaN, 1_000_001, "5"]) expect(() => new EmbeddingCache(e, { maxEntries: bad as number })).toThrow(TypeError);
    expect(new EmbeddingCache(e).maxEntries).toBe(DEFAULT_MAX_CACHE_ENTRIES);
    expect(DEFAULT_MAX_CACHE_ENTRIES).toBe(20_000);
  });
});
