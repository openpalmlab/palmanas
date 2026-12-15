// A purge or retract that lands between the awaits inside retrieval (the keyword retriever, the query embedding,
// one embedder batch and the next): the record's text is never sent to the embedder after that, on the plain path
// and through TracedRecall, and it is in no result column. Without such a write the embedder calls and the result
// are the same as before (spec/README.md section 3; src/recall/README.md). All data is synthetic.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ProjectionError, replayLog, toReplayRecord } from "../src/alaya/index.js";
import type { Alaya } from "../src/alaya/index.js";
import { LogWriter } from "../src/log/index.js";
import { Bm25Retriever, EmbeddingCache, recall, TracedRecall } from "../src/index.js";
import type { Embedder, RecallResult, Retriever } from "../src/index.js";
import { EMBED_BATCH, terms } from "../src/recall/index.js";
import { MemLog, NS } from "./fixtures/alaya/memlog.js";
import { prng, seededSalt, tempRoot } from "./fixtures/log/helpers.js";

const NOW = "2026-11-21T00:00:00.000Z";
const SHED = "Ming has a spare key to the shed.";
const KEY = "Lin keeps the spare key under the blue pot.";
const GARDEN = "Lin keeps a spare key in the garden.";
const QUERY = "spare key";
const CTX = { ns: NS, now: NOW };

/** lin's typed messages and a user fact derived from the first one; `extra` messages after them (seq by text). */
function namespace(extra: readonly string[] = []) {
  const m = new MemLog();
  m.config();
  const a = m.typed(SHED, "s1");
  const key = m.typed(KEY, "s2");
  const perf = m.perfume(GARDEN, [a]);
  const seqOf = new Map(extra.map((t) => [t, m.typed(t, "s3")]));
  const root = tempRoot();
  mkdirSync(join(root, NS));
  writeFileSync(join(root, NS, "000001.jsonl"), m.segmentText());
  return { root, a, key, fact: `p${perf}`, seqOf };
}
const notes = (n: number) => Array.from({ length: n }, (_, i) => `Note ${i} about the spare key.`);

function open(root: string) {
  const writer = LogWriter.open(root, NS, { salt: seededSalt(prng(5)), clock: () => new Date(NOW) });
  return { writer, alaya: replayLog(writer.log()), traced: new TracedRecall(writer, { now: () => new Date(NOW) }) };
}

/** The host applies what it wrote to its live projection (the plain path reads that projection). */
function apply(writer: LogWriter, alaya: Alaya): void {
  const log = writer.log();
  for (let s = alaya.nextSeq; s < log.length; s++) alaya.apply(toReplayRecord(log[s] as (typeof log)[number]));
}

function purge(writer: LogWriter, alaya: Alaya, target: number): void {
  const plan = alaya.purgeCascade([target]);
  if ("error" in plan) throw new Error(plan.error);
  writer.purge({ targets: [target], cascade: plan.cascade, reason: "user_request", requested_by: "user" });
}

const retract = (w: LogWriter, target: number) => w.appendRetract({ target, reason: "user_request", requested_by: "user" });

/** BM25, after running `during` once (the host writing while the keyword retriever waits). */
function retrieverDuring(during: () => void): Retriever {
  const bm25 = new Bm25Retriever();
  let done = false;
  return {
    name: bm25.name,
    retrieve: async (input) => {
      await Promise.resolve();
      if (!done) {
        done = true;
        during();
      }
      return bm25.retrieve(input);
    },
  };
}

/** Deterministic fake embedder (hashed terms) that records every call; `during` runs inside each call; `rejects` fails it. */
function recordingEmbedder(calls: string[][], during?: (texts: readonly string[], n: number) => void, rejects?: (texts: readonly string[]) => boolean): Embedder {
  return {
    name: "fake-embed@1",
    embed: async (texts) => {
      calls.push([...texts]);
      await Promise.resolve();
      during?.(texts, calls.length);
      if (rejects?.(texts) === true) throw new Error("rejected");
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

/** Runs `during` inside the observed column's query embedding: the second call that sends the query alone. */
function onColumnQuery(during: () => void): (texts: readonly string[]) => void {
  let queries = 0;
  return (texts) => {
    if (texts.length === 1 && texts[0] === QUERY && ++queries === 2) during();
  };
}

const sentText = (calls: string[][]) => calls.flat().join("\n");
const seqs = (r: Pick<RecallResult, "observed">) => (r.observed ?? []).map((o) => o.seq);
const ids = (r: { items: { seed_id: string }[] }) => r.items.map((i) => i.seed_id);

/** Plain recall over the host's live projection, and TracedRecall over the writer's log. */
const paths = [
  {
    name: "plain recall",
    run: (env: ReturnType<typeof open>, opts: Parameters<typeof recall>[3], observed: "off" | "also" = "also") => recall(env.alaya, { text: QUERY, observed }, CTX, opts),
    write: (env: ReturnType<typeof open>, f: () => void) => {
      f();
      apply(env.writer, env.alaya);
    },
  },
  {
    name: "TracedRecall",
    run: (env: ReturnType<typeof open>, opts: Parameters<typeof recall>[3], observed: "off" | "also" = "also") => env.traced.recall(env.alaya, "s9", { text: QUERY, observed }, {}, opts),
    write: (_env: ReturnType<typeof open>, f: () => void) => f(),
  },
] as const;

describe.each(paths)("$name: a write between the inner awaits of retrieval", ({ run, write }) => {
  it("a seed's source purged while the keyword retriever waits: its text is never sent to the embedder", async () => {
    const { root, a } = namespace();
    const env = open(root);
    const calls: string[][] = [];
    const cache = new EmbeddingCache(recordingEmbedder(calls));
    const retriever = retrieverDuring(() => write(env, () => purge(env.writer, env.alaya, a)));
    await expect(run(env, { retriever, embeddings: cache }, "off")).rejects.toThrow(ProjectionError);
    expect(sentText(calls)).not.toContain("in the garden");
    expect(sentText(calls)).not.toContain("to the shed");
    env.writer.close();
  });

  it("an observation purged while the observed column embeds the query: its text is never sent to the embedder", async () => {
    const { root, key } = namespace();
    const env = open(root);
    const calls: string[][] = [];
    const cache = new EmbeddingCache(recordingEmbedder(calls, onColumnQuery(() => write(env, () => purge(env.writer, env.alaya, key)))));
    await expect(run(env, { embeddings: cache })).rejects.toThrow(ProjectionError);
    expect(calls.filter((c) => c.length === 1 && c[0] === QUERY)).toHaveLength(2);
    expect(sentText(calls)).not.toContain("blue pot");
    env.writer.close();
  });

  it("an observation retracted while the observed column embeds the query: never sent, in no result column", async () => {
    const { root, a, key, fact } = namespace();
    const env = open(root);
    const calls: string[][] = [];
    const cache = new EmbeddingCache(recordingEmbedder(calls, onColumnQuery(() => write(env, () => retract(env.writer, key)))));
    const r = await run(env, { embeddings: cache });
    expect(sentText(calls)).not.toContain("blue pot");
    expect(seqs(r)).toContain(a);
    expect(seqs(r)).not.toContain(key);
    expect(ids(r)).toContain(fact);
    expect(JSON.stringify(r)).not.toContain("blue pot");
    expect(cache.ids()).not.toContain(`#${key}`);
    env.writer.close();
  });

  it("a seed retracted while the seed side embeds the query: never sent, not returned", async () => {
    const { root, a, fact } = namespace();
    const env = open(root);
    const perf = Number(fact.slice(1));
    const calls: string[][] = [];
    let done = false;
    const cache = new EmbeddingCache(
      recordingEmbedder(calls, (texts) => {
        if (!done && texts.length === 1 && texts[0] === QUERY) {
          done = true;
          write(env, () => retract(env.writer, perf));
        }
      }),
    );
    const r = await run(env, { embeddings: cache });
    expect(done).toBe(true);
    expect(sentText(calls)).not.toContain("in the garden");
    expect(ids(r)).not.toContain(fact);
    expect(seqs(r)).toContain(a);
    expect(JSON.stringify(r)).not.toContain("in the garden");
    expect(cache.ids()).not.toContain(fact);
    env.writer.close();
  });

  it("a batch fails and its texts go alone: one retracted during the first single send is not sent alone", async () => {
    const { root, key } = namespace();
    const env = open(root);
    const calls: string[][] = [];
    const during = (t: readonly string[]) => (t.length === 1 && t[0] === SHED ? write(env, () => retract(env.writer, key)) : undefined);
    const r = await run(env, { embeddings: new EmbeddingCache(recordingEmbedder(calls, during, (t) => t.length > 1)) });
    expect(calls).toContainEqual([SHED, KEY]);
    expect(calls).not.toContainEqual([KEY]);
    expect(seqs(r)).not.toContain(key);
  });

  it("a purge lands while a single send waits and that send fails: no query probe is sent after it", async () => {
    const { root, key } = namespace();
    const env = open(root);
    const calls: string[][] = [];
    let purgedAt = 0;
    const during = (t: readonly string[], n: number) => {
      if (purgedAt === 0 && t.length === 1 && t[0] === SHED) {
        purgedAt = n;
        write(env, () => purge(env.writer, env.alaya, key));
      }
    };
    const rejects = (t: readonly string[]) => t.length > 1 || t[0] === SHED;
    await expect(run(env, { embeddings: new EmbeddingCache(recordingEmbedder(calls, during, rejects)) })).rejects.toThrow(ProjectionError);
    expect(purgedAt).toBeGreaterThan(0);
    expect(calls).toHaveLength(purgedAt);
    expect(calls.at(-1)).toEqual([SHED]);
    env.writer.close();
  });

  it.each(["retract", "purge"] as const)("a record hit by a %s while the first batch is embedded is not in the second batch", async (how) => {
    const all = notes(EMBED_BATCH);
    const { root, seqOf } = namespace(all);
    const env = open(root);
    const calls: string[][] = [];
    let target: string | undefined;
    const during = (t: readonly string[]) => {
      if (target !== undefined || t.length !== EMBED_BATCH) return;
      target = all.find((x) => !t.includes(x)) as string;
      const seq = seqOf.get(target) as number;
      write(env, () => (how === "retract" ? retract(env.writer, seq) : purge(env.writer, env.alaya, seq)));
    };
    const p = run(env, { embeddings: new EmbeddingCache(recordingEmbedder(calls, during)) });
    if (how === "purge") await expect(p).rejects.toThrow(ProjectionError);
    else expect(JSON.stringify(await p)).not.toContain(target);
    expect(target).toBeDefined();
    expect(sentText(calls)).not.toContain(target);
    env.writer.close();
  });

  it("with no write, the cache is not synced once per send", async () => {
    const counts: number[][] = [];
    for (const n of [2, 40]) {
      const env = open(namespace(notes(n)).root);
      const calls: string[][] = [];
      const cache = new EmbeddingCache(recordingEmbedder(calls, undefined, (t) => t.length > 1));
      const sync = vi.spyOn(cache, "sync");
      await run(env, { embeddings: cache });
      counts.push([calls.length, sync.mock.calls.length]);
      env.writer.close();
    }
    expect((counts[1] as number[])[0]).toBeGreaterThan((counts[0] as number[])[0] as number + 30);
    expect((counts[1] as number[])[1]).toBe((counts[0] as number[])[1]);
  });

  it("an unembeddable record retracted before its retry is not sent again", async () => {
    const POISON = "A poison note about the spare key.";
    const retried = async (retracting: boolean): Promise<string[][]> => {
      const { root, seqOf } = namespace([POISON]);
      const env = open(root);
      const calls: string[][] = [];
      let hook: ((t: readonly string[]) => void) | undefined;
      const cache = new EmbeddingCache(recordingEmbedder(calls, (t) => hook?.(t), (t) => t.some((x) => x === POISON)));
      for (let i = 1; i < 9; i++) await run(env, { embeddings: cache });
      expect(cache.unembeddable()).toContain(`#${seqOf.get(POISON) as number}`);
      const from = calls.length;
      if (retracting) hook = onColumnQuery(() => write(env, () => retract(env.writer, seqOf.get(POISON) as number)));
      await run(env, { embeddings: cache });
      env.writer.close();
      return calls.slice(from);
    };
    expect(await retried(false)).toContainEqual([POISON]);
    expect(await retried(true)).not.toContainEqual([POISON]);
  });

  it("without a purge or retract the embedder gets exactly the same calls and the result is unchanged", async () => {
    const { root, a, key, fact } = namespace();
    const env = open(root);
    const calls: string[][] = [];
    const r = await run(env, { embeddings: new EmbeddingCache(recordingEmbedder(calls)) });
    // The query, the seed side's one batch, the query again, the observed column's one batch (ids ascending).
    expect(calls).toEqual([[QUERY], [GARDEN], [QUERY], [SHED, KEY]]);
    expect(ids(r)).toEqual([fact]);
    expect(seqs(r).sort((x, y) => x - y)).toEqual([a, key]);
    // A write that retracts and purges nothing, landing between the same awaits, changes neither.
    const { root: root2 } = namespace();
    const busy = open(root2);
    const calls2: string[][] = [];
    const cache2 = new EmbeddingCache(
      recordingEmbedder(calls2, (_t, n) => {
        if (n === 3) write(busy, () => busy.writer.appendObservation({ channel: "user", input_mode: "typed", session: "s3", message_id: `m-late-${n}`, content: "Ming lost his umbrella." }));
      }),
    );
    const r2 = await run(busy, { embeddings: cache2 });
    expect(calls2).toEqual(calls);
    expect(r2.items).toEqual(r.items);
    expect(seqs(r2)).toEqual(seqs(r));
    busy.writer.close();
  });
});
