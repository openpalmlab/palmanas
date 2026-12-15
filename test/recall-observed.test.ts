// recall's observed column (src/recall/README.md, spec/README.md section 3): live observation records retrieved
// verbatim next to the seed results. Off by default, with results byte-identical to a query without the field;
// labelled `observed` with the channel's trust, never `fact`; a retracted or purged observation is never
// returned, also when the retract or purge lands while retrieval runs; the trace record written to the log
// holds no observation text. All data is synthetic.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ProjectionError, replayLog, replayNamespace, toReplayRecord } from "../src/alaya/index.js";
import { canonicalize, headerHash, payloadCommit, sha256Hex } from "../src/jcs.js";
import type { Json } from "../src/jcs.js";
import { LogWriter, resolveCitation } from "../src/log/index.js";
import type { LiveEntry } from "../src/log/index.js";
import { EmbeddingCache, recall, RecallError, TracedRecall } from "../src/index.js";
import type { Embedder, RecallQuery, RecallResult, Retriever } from "../src/index.js";
import { MAX_EMBED_TEXTS_PER_RECALL, terms } from "../src/recall/index.js";
import { proposalOf } from "../src/rules.js";
import type { Change } from "../src/rules.js";
import { habitOf, MemLog, NS } from "./fixtures/alaya/memlog.js";
import { call, inProcess } from "./fixtures/mcp.js";
import { fenceMemory } from "../src/recall/index.js";
import { prng, seededSalt, tempRoot } from "./fixtures/log/helpers.js";

const NOW = "2026-11-21T00:00:00.000Z";
const CTX = { ns: NS, now: NOW };

/** Typed user messages, a pasted one, a web page, the agent's own words, a retracted message, one user fact. */
function base() {
  const m = new MemLog();
  m.config();
  const a = m.typed("I only drink green tea.", "s1");
  const b = m.typed("Green tea in the morning, every day.", "s2");
  const pasted = m.obs({ channel: "user", input_mode: "pasted", session: "s2", message_id: "m-pasted", content: "Green tea recipe: steep for two minutes." });
  const w = m.obs({ channel: "web", session: "s1", source: "https://example.org/tea", content: "Green tea has less caffeine than coffee." });
  const said = m.obs({ channel: "model", session: "s1", content: "You told me you like green tea." });
  const coffee = m.typed("Coffee keeps me awake at night.", "s3");
  const r = m.typed("I like oolong tea too, a green tea cousin.", "s1");
  m.retract(r);
  const fact = `p${m.perfume("I only drink green tea.", [a])}`;
  return { m, a, b, pasted, w, said, coffee, r, fact };
}

const seqs = (r: RecallResult) => (r.observed ?? []).map((o) => o.seq);

/** Deterministic fake embedder (hashed terms), as in test/recall-vector.test.ts; `during` runs inside each call. */
function fakeEmbedder(during?: (texts: readonly string[]) => void): Embedder & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    name: "fake-embed@1",
    calls,
    embed: async (texts) => {
      calls.push([...texts]);
      await Promise.resolve();
      during?.(texts);
      return texts.map((t) => {
        const v = new Array<number>(32).fill(0);
        for (const term of terms(t)) {
          let h = 0x811c9dc5;
          for (let i = 0; i < term.length; i++) h = Math.imul(h ^ term.charCodeAt(i), 0x01000193) >>> 0;
          v[h % 32] = (v[h % 32] ?? 0) + 1;
        }
        return v;
      });
    },
  };
}

/**
 * One namespace on disk and a traced recall over it, with an injected clock and salt: the returned result and
 * the segment bytes after the trace are a fingerprint of recall's default output. The constant below was taken
 * from the code before the observed column existed (origin/main 5a352e3), so it pins "off is byte-identical".
 */
async function fingerprint(query: RecallQuery): Promise<string> {
  const { m } = base();
  const root = tempRoot();
  mkdirSync(join(root, NS));
  writeFileSync(join(root, NS, "000001.jsonl"), m.segmentText());
  const writer = LogWriter.open(root, NS, { salt: seededSalt(prng(11)), clock: () => new Date(NOW) });
  const alaya = replayLog(writer.log());
  const traced = new TracedRecall(writer, { now: () => new Date(NOW) });
  const r = await traced.recall(alaya, "s9", query, { session_tags: ["home"] });
  const plain = await recall(replayLog(writer.log()), query, CTX);
  writer.close();
  const raw = readFileSync(join(root, NS, "000001.jsonl"), "utf8");
  const v1 = asSchemaV1(raw);
  // The normalization touches schema_version only; prev and hash are recomputed from the result, not dropped.
  const strip = (line: string) => {
    const o = JSON.parse(line) as { header: { [k: string]: Json } };
    return { ...o, header: Object.fromEntries(Object.entries(o.header).filter(([k]) => k !== "schema_version" && k !== "prev" && k !== "hash")) };
  };
  expect(v1.text.split("\n").map((l) => (l === "" ? l : strip(l)))).toEqual(raw.split("\n").map((l) => (l === "" ? l : strip(l))));
  // The result lists the trace record it wrote (log.written), header included: the same version-1 header there.
  // First it must be exactly the header on disk for that seq, so a result whose header differs from what was
  // written still fails here instead of being overwritten by the recomputed one.
  const onDisk = raw
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => (JSON.parse(l) as { header: { [k: string]: Json } }).header);
  let replaced = 0;
  const asV1 = (key: string, value: unknown): unknown => {
    if (key !== "header" || value === null || typeof value !== "object" || !("seq" in value)) return value;
    const seq = (value as { seq: number }).seq;
    expect(value).toEqual(onDisk[seq]);
    const h = v1.headers[seq] as { prev: Json; hash: Json };
    replaced += 1;
    return { ...value, schema_version: 1, prev: h.prev, hash: h.hash };
  };
  const result = JSON.stringify(r, asV1);
  expect(replaced).toBeGreaterThan(0);
  return sha256Hex(result + JSON.stringify(plain) + v1.text);
}

/**
 * The segment as a writer before spec section 12.1 wrote it: every record with schema_version 1 and the hash chain
 * recomputed over those headers. Since 12.1 the writer writes version 2, which changes nothing else in a record, so
 * the fingerprint below stays pinned to the code before the observed column existed.
 */
function asSchemaV1(text: string): { text: string; headers: { [k: string]: Json }[] } {
  let prev: string | null = null;
  const headers: { [k: string]: Json }[] = [];
  const out = text
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => {
      const o = JSON.parse(l) as { header: { [k: string]: Json } } & { [k: string]: Json };
      const header: { [k: string]: Json } = { ...o.header, schema_version: 1, prev };
      header.hash = headerHash(header);
      prev = header.hash;
      headers.push(header);
      return `${canonicalize({ ...o, header })}\n`;
    })
    .join("");
  return { text: out, headers };
}
const BEFORE_OBSERVED = "140f44983bca0668a1bbd87cf62dffc3fbe5a0ce5e28f638b624f5b0d85614ed";

describe("observed column: off by default", () => {
  it("without the field, or with off, the result has no observed column and is byte-identical to before", async () => {
    const q = { text: "green tea", limit: 5 };
    const off = await fingerprint({ ...q, observed: "off" });
    expect(await fingerprint(q)).toBe(off);
    expect(off).toBe(BEFORE_OBSERVED);
    // On a log already at version 1 (written by main before 12.1) the normalization is the identity, byte for byte.
    const old = readFileSync(new URL("./fixtures/log/schema-v1/v0-generated.jsonl", import.meta.url), "utf8").replaceAll("\r\n", "\n"); // LF as written, whatever core.autocrlf did
    expect(asSchemaV1(old).text).toBe(old);
    const { m } = base();
    const r = await recall(m.alaya, q, CTX);
    expect(r).not.toHaveProperty("observed");
    expect(r.trace).not.toHaveProperty("observed");
  });

  it("observed must be off, also or only", async () => {
    const { m } = base();
    for (const v of ["on", true, 1, null, ["also"]]) {
      await expect(recall(m.alaya, { text: "tea", observed: v as never }, CTX)).rejects.toMatchObject({ code: "bad_query", path: "/observed" });
    }
    await expect(recall(m.alaya, { text: "tea", observed: "on" as never }, CTX)).rejects.toBeInstanceOf(RecallError);
  });
});

describe("observed column: what it returns", () => {
  it("also: the seed results are unchanged; live observations come verbatim, labelled observed with the channel's trust", async () => {
    const { m, a, b, pasted, w, said, r: retracted, fact } = base();
    const off = await recall(m.alaya, { text: "green tea", limit: 10 }, CTX);
    const on = await recall(m.alaya, { text: "green tea", limit: 10, observed: "also" }, CTX);
    expect(on.items).toEqual(off.items);
    expect(on.items.map((i) => i.seed_id)).toContain(fact);
    expect(new Set(seqs(on))).toEqual(new Set([a, b, pasted, w, said]));
    expect(seqs(on)).not.toContain(retracted);
    const by = new Map((on.observed ?? []).map((o) => [o.seq, o]));
    expect(by.get(a)).toMatchObject({ session: "s1", channel: "user", trust: "user", content: "I only drink green tea.", status: "observed" });
    // Pasted user input is web-level, as in spec section 4; the agent's own words are model.
    expect(by.get(pasted)).toMatchObject({ channel: "user", trust: "web" });
    expect(by.get(w)).toMatchObject({ channel: "web", trust: "web" });
    expect(by.get(said)).toMatchObject({ channel: "model", trust: "model" });
    for (const o of on.observed ?? []) {
      expect(o.status).toBe("observed");
      expect(o.status).not.toBe("fact");
      expect(o.label).toBe(`observed: the log recorded this verbatim (channel ${o.channel}, source trust ${o.trust}); not established as fact`);
      expect(o.label.startsWith("fact")).toBe(false);
      expect(o.citations).toEqual([toReplayRecord(m.entries[o.seq] as LiveEntry).ref]);
      expect(o.ts).toBe((m.entries[o.seq] as LiveEntry).header.ts);
    }
    // Ranked: score descending, at most `limit`.
    const scores = (on.observed ?? []).map((o) => o.score);
    expect([...scores].sort((x, y) => y - x)).toEqual(scores);
    expect((await recall(m.alaya, { text: "green tea", limit: 2, observed: "also" }, CTX)).observed).toHaveLength(2);
  });

  it("citations resolve against the stored log to the observation's own line", async () => {
    const { m } = base();
    const root = tempRoot();
    mkdirSync(join(root, NS), { recursive: true });
    writeFileSync(join(root, NS, "000001.jsonl"), m.segmentText());
    const r = await recall(replayNamespace(root, NS), { text: "green tea", observed: "only" }, CTX);
    expect(r.observed?.length).toBeGreaterThan(0);
    for (const o of r.observed ?? []) {
      const res = resolveCitation(root, o.citations[0] as string);
      expect(res.result).toBe("ok");
      if (res.result === "ok") expect(res.entries.map((e) => e.line)).toEqual([(m.entries[o.seq] as LiveEntry).line]);
    }
  });

  it("only: no seed is retrieved or evaluated; the column alone", async () => {
    const { m, a } = base();
    const never: Retriever = {
      name: "never@1",
      retrieve: () => {
        throw new Error("the seed retriever must not run");
      },
    };
    const r = await recall(m.alaya, { text: "green tea", observed: "only" }, CTX, { retriever: never });
    expect(r.items).toEqual([]);
    expect(r.trace.items).toEqual([]);
    expect(r.trace.counts).toMatchObject({ pool: 0, candidates: 0, evaluated: 0, returned: 0 });
    expect(r.trace.budget.spent).toBe(0);
    expect(seqs(r)).toContain(a);
  });

  it("trusts and ingested filter the column (trust derived from the channel, window over the record's ts)", async () => {
    const { m, a, b, w, said } = base();
    const user = await recall(m.alaya, { text: "green tea", observed: "only", trusts: ["user"] }, CTX);
    expect(new Set(seqs(user))).toEqual(new Set([a, b]));
    const fromB = (m.entries[b] as LiveEntry).header.ts;
    const toSaid = (m.entries[said] as LiveEntry).header.ts;
    const window = await recall(m.alaya, { text: "green tea", observed: "only", ingested: { from: fromB, to: toSaid } }, CTX);
    expect(seqs(window)).not.toContain(a);
    expect(seqs(window)).not.toContain(said);
    expect(seqs(window)).toContain(w);
  });
});

describe("observed column: retracted and purged observations never come back", () => {
  it("a retracted observation is not returned, and one retracted while the column's embedder runs is dropped", async () => {
    const { m, a, b, r: retracted } = base();
    const content = "Green tea in the morning, every day.";
    // Retract b while the observed column embeds it: b is already among the column's candidates by then.
    const cache = new EmbeddingCache(fakeEmbedder((texts) => {
      if (texts.includes(content) && m.alaya.liveObservations().some((o) => o.seq === b)) m.retract(b);
    }));
    const r = await recall(m.alaya, { text: "green tea", observed: "also" }, CTX, { embeddings: cache });
    expect(seqs(r)).toContain(a);
    expect(seqs(r)).not.toContain(retracted);
    expect(seqs(r)).not.toContain(b);
    expect(r.trace.observed?.dropped).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(r)).not.toContain("every day");
  });

  it("after a purge (fresh replay) the purged observation and its text are gone; a stale projection is refused", async () => {
    const { m, a } = base();
    const stale = m.alaya;
    m.purge([a]);
    await expect(recall(stale, { text: "green tea", observed: "only" }, CTX)).rejects.toBeInstanceOf(ProjectionError);
    const r = await recall(m.alaya, { text: "green tea", observed: "also" }, CTX);
    expect(seqs(r)).not.toContain(a);
    expect(JSON.stringify(r)).not.toContain("I only drink green tea.");
  });

  it("a purge while the seed retriever runs makes recall throw ProjectionError", async () => {
    const { m, a } = base();
    const slow: Retriever = {
      name: "slow@1",
      retrieve: async () => {
        await new Promise((r) => setTimeout(r, 5));
        m.purge([a]);
        return [];
      },
    };
    await expect(recall(m.alaya, { text: "green tea", observed: "also" }, CTX, { retriever: slow })).rejects.toBeInstanceOf(ProjectionError);
  });

  it("a purge while the embedder runs for the observed column makes recall throw ProjectionError", async () => {
    const { m, a } = base();
    let calls = 0;
    // The first embed call is the seed side's query; purge during the observed column's calls.
    const cache = new EmbeddingCache(fakeEmbedder(() => {
      calls++;
      if (calls === 3) m.purge([a]);
    }));
    const stale = m.alaya;
    await expect(recall(stale, { text: "green tea", observed: "also" }, CTX, { embeddings: cache })).rejects.toBeInstanceOf(ProjectionError);
    expect(cache.size).toBe(0);
  });
});

describe("observed column: trace", () => {
  it("the returned trace names seqs and counts only; the trace record in the log holds no observation text", async () => {
    const { m } = base();
    const root = tempRoot();
    mkdirSync(join(root, NS));
    writeFileSync(join(root, NS, "000001.jsonl"), m.segmentText());
    const before = readFileSync(join(root, NS, "000001.jsonl"), "utf8");
    const writer = LogWriter.open(root, NS, { salt: seededSalt(prng(3)), clock: () => new Date(NOW) });
    const traced = new TracedRecall(writer, { now: () => new Date(NOW) });
    const on = await traced.recall(replayLog(writer.log()), "s9", { text: "green tea", observed: "also" }, {});
    const off = await traced.recall(replayLog(writer.log()), "s9", { text: "green tea" }, {});
    writer.close();
    expect(on.trace.observed).toMatchObject({ mode: "also", retriever: "bm25@1", returned: seqs(on) });
    expect(on.trace.observed?.pool).toBe(6);
    const traceText = JSON.stringify(on.trace);
    for (const o of on.observed ?? []) expect(traceText).not.toContain(o.content);
    const added = readFileSync(join(root, NS, "000001.jsonl"), "utf8").slice(before.length).split("\n").filter(Boolean);
    expect(added).toHaveLength(2);
    const [recOn, recOff] = added.map((l) => JSON.parse(l) as { salt: string; payload: { items: unknown[]; query_digest: string } });
    // Same seed results and trace items with and without the column; the column only adds `observed` to the
    // digested request (and without it the request is the one spec section 3 always had).
    expect(on.items).toEqual(off.items);
    expect(recOn?.payload.items).toEqual(recOff?.payload.items);
    const request = { mode: "raw", query: "green tea", session_tags: [], entities: [] };
    expect(recOn?.payload.query_digest).toBe(payloadCommit(recOn?.salt as string, { ...request, observed: "also" }));
    expect(recOff?.payload.query_digest).toBe(payloadCommit(recOff?.salt as string, request));
    for (const o of on.observed ?? []) for (const line of added) expect(line).not.toContain(o.content);
    for (const line of added) expect(line).not.toMatch(/green tea/i);
  });
});

describe("observed column: vectors", () => {
  it("fuses BM25 with the observations' vectors in the same cache under keys no seed id can take, and drops them when retracted", async () => {
    const { m, a, b } = base();
    const embedder = fakeEmbedder();
    const cache = new EmbeddingCache(embedder);
    const r = await recall(m.alaya, { text: "green tea", observed: "also" }, CTX, { embeddings: cache });
    expect(r.trace.observed?.retriever).toBe("rrf@2(bm25@1,vector:fake-embed@1)");
    expect(r.trace.observed?.vector?.status).toBe("used");
    expect(cache.ids()).toContain(`#${a}`);
    expect(cache.ids()).toContain(`#${b}`);
    // The seed side is as without the column.
    const plain = await recall(m.alaya, { text: "green tea" }, CTX, { embeddings: new EmbeddingCache(fakeEmbedder()) });
    expect(r.items).toEqual(plain.items);
    m.retract(b);
    cache.sync(m.alaya);
    expect(cache.ids()).toContain(`#${a}`);
    expect(cache.ids()).not.toContain(`#${b}`);
    const again = await recall(m.alaya, { text: "green tea", observed: "only" }, CTX, { embeddings: cache });
    expect(seqs(again)).not.toContain(b);
  });
});

describe("observed column: one embedder allowance per recall", () => {
  it("with also, seed side and column together send at most MAX_EMBED_TEXTS_PER_RECALL texts", async () => {
    const m = new MemLog();
    m.config();
    // 200 seeds and 300 observations, all matching: each side alone would send more than 256 texts.
    for (let i = 0; i < 300; i++) {
      const o = m.typed(`green tea note number ${i}`, `s${i % 7}`);
      if (i < 200) m.perfume(`green tea note number ${i}`, [o]);
    }
    const embedder = fakeEmbedder();
    const r = await recall(m.alaya, { text: "green tea", observed: "also" }, CTX, { embeddings: new EmbeddingCache(embedder) });
    const sent = embedder.calls.flat().length;
    expect(sent).toBeLessThanOrEqual(MAX_EMBED_TEXTS_PER_RECALL);
    expect(sent).toBe(MAX_EMBED_TEXTS_PER_RECALL);
    expect((r.trace.vector?.sent ?? 0) + (r.trace.observed?.vector?.sent ?? 0)).toBe(sent);
    expect(r.trace.vector?.sent).toBe(201);
    expect(r.trace.observed?.vector?.sent).toBe(55);
    // With only, the seed side sends nothing and the column has the whole allowance, still no more.
    const only = fakeEmbedder();
    await recall(m.alaya, { text: "green tea", observed: "only" }, CTX, { embeddings: new EmbeddingCache(only) });
    expect(only.calls.flat().length).toBe(MAX_EMBED_TEXTS_PER_RECALL);
  });
});

describe("observed column: only runs no host column", () => {
  it("over MCP started with habits and others on, only returns no habits or others, spends no budget and traces no habit", async () => {
    const m = new MemLog();
    m.config();
    const a = m.typed("I only drink green tea.", "s1");
    const b = m.typed("I usually only drink green tea.", "s2");
    const batch = m.alaya.nextBatchId();
    const change = { op: "create" as const, seed_id: `${batch}.c1`, base_version: null, kind: "habit" as const, ...habitOf(m, [a, b], { keyword: "drinks" }, "green tea"), evidence: [a, b], quotes: [a, b] };
    const rel = m.relevance(batch, "c1", proposalOf({ change_id: "c1", ...change } as unknown as Change), [a, b]);
    m.switch(m.dream([{ ...change, relevance: rel }], { from: a, base_seeds: [] }));
    expect(m.alaya.seed(`${batch}.c1`)?.kind).toBe("habit");
    const root = tempRoot();
    mkdirSync(join(root, NS));
    writeFileSync(join(root, NS, "000001.jsonl"), m.segmentText());
    // The same column in process: with habits on, also evaluates the habit; only does not.
    const also = await recall(replayNamespace(root, NS), { text: "green tea drinks", observed: "also" }, CTX, { habits: true, others: true });
    expect(also.habits?.map((h) => h.seed_id)).toEqual([`${batch}.c1`]);
    expect(also.trace.budget.spent).toBeGreaterThan(0);
    const only = await recall(replayNamespace(root, NS), { text: "green tea drinks", observed: "only" }, CTX, { habits: true, others: true });
    expect(only).not.toHaveProperty("habits");
    expect(only).not.toHaveProperty("others");
    expect(only.trace.budget.spent).toBe(0);
    expect(only.trace.items).toEqual([]);
    expect(seqs(only)).toEqual(expect.arrayContaining([a, b]));
    const s = await inProcess({ root, habits: true, others: true });
    try {
      const before = s.ns.writer.nextSeq;
      const r = await call(s.client, "recall", { query: "green tea drinks", observed: "only" });
      expect(r.isError).toBe(false);
      expect(r.body).not.toHaveProperty("habits");
      expect(r.body).not.toHaveProperty("others");
      expect((r.body.observed as unknown[]).length).toBeGreaterThan(0);
      const traces = s.ns.writer.log().slice(before).filter((e): e is LiveEntry => e.kind === "live" && e.type === "trace");
      expect(traces).toHaveLength(1);
      expect((traces[0]?.payload as { items: unknown[] }).items).toEqual([]);
      // With also, the host's habits column runs as before.
      const withSeeds = await call(s.client, "recall", { query: "green tea drinks", observed: "also" });
      expect((withSeeds.body.habits as { seed_id: string }[]).map((h) => h.seed_id)).toEqual([`${batch}.c1`]);
    } finally {
      await s.close();
    }
  });
});

describe("observed column: MCP recall tool", () => {
  it("offers observed, returns the column, refuses other values; no write tool is added", async () => {
    const root = tempRoot();
    const s = await inProcess({ root });
    try {
      const o = s.ns.writer.appendObservation({ channel: "user", input_mode: "typed", session: "s1", message_id: "m1", content: "I only drink green tea." }).seq;
      const tools = (await s.client.listTools()).tools;
      expect(tools.map((t) => t.name)).toEqual(["recall", "perfume"]);
      expect((tools[0]?.inputSchema.properties as Record<string, unknown>).observed).toEqual({ type: "string", enum: ["off", "also", "only"] });
      const on = await call(s.client, "recall", { query: "green tea", observed: "also" });
      expect(on.isError).toBe(false);
      // The MCP rendering fences memory text by its content hash (spec 11.12); the library's content is unchanged.
      expect(on.body.observed).toEqual([expect.objectContaining({ seq: o, status: "observed", trust: "user", content: fenceMemory("I only drink green tea.") })]);
      const off = await call(s.client, "recall", { query: "green tea" });
      expect(off.body).not.toHaveProperty("observed");
      expect(await call(s.client, "recall", { query: "green tea", observed: "yes" })).toMatchObject({ isError: true, body: { error: "recall.bad_arguments", field: "observed" } });
    } finally {
      await s.close();
    }
  });
});
