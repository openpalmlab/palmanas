// A retract the host writes while a TracedRecall (or the MCP recall tool, which runs on it) waits for retrieval:
// the retracted seed or observation is not in that recall's result, neither among the seeds nor in the observed
// column (spec/README.md section 3; src/recall/README.md). Without a retract the result is the same as before.
// All data is synthetic.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { replayLog } from "../src/alaya/index.js";
import { LogWriter } from "../src/log/index.js";
import { Bm25Retriever, EmbeddingCache, TracedRecall } from "../src/index.js";
import type { Embedder, RecallResult, Retriever } from "../src/index.js";
import { terms } from "../src/recall/index.js";
import { MemLog, NS } from "./fixtures/alaya/memlog.js";
import { call, inProcess } from "./fixtures/mcp.js";
import { prng, seededSalt, tempRoot } from "./fixtures/log/helpers.js";

const NOW = "2026-11-21T00:00:00.000Z";
const KEY = "Lin keeps the spare key under the blue pot.";
const QUERY = "spare key";

/** A namespace on disk: lin's typed messages, a user fact from one of them, and the message the host will retract. */
function namespace() {
  const m = new MemLog();
  m.config();
  const a = m.typed("Ming has a spare key to the shed.", "s1");
  const key = m.typed(KEY, "s2");
  const perf = m.perfume("Lin keeps a spare key in the garden.", [a]);
  const root = tempRoot();
  mkdirSync(join(root, NS));
  writeFileSync(join(root, NS, "000001.jsonl"), m.segmentText());
  return { root, a, key, perf, fact: `p${perf}` };
}

function open(root: string) {
  const writer = LogWriter.open(root, NS, { salt: seededSalt(prng(5)), clock: () => new Date(NOW) });
  return { writer, alaya: replayLog(writer.log()), traced: new TracedRecall(writer, { now: () => new Date(NOW) }) };
}

const retract = (w: LogWriter, target: number) => w.appendRetract({ target, reason: "user_request", requested_by: "user" });

/** BM25, after running `during` once (the host writing while retrieval waits). */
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

/** Deterministic fake embedder (hashed terms); `during` runs inside each call. */
function fakeEmbedder(during?: (texts: readonly string[]) => void): Embedder {
  return {
    name: "fake-embed@1",
    embed: async (texts) => {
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

const ids = (r: { items: { seed_id: string }[] }) => r.items.map((i) => i.seed_id);
const seqs = (r: Pick<RecallResult, "observed">) => (r.observed ?? []).map((o) => o.seq);

describe("TracedRecall: a retract written while retrieval waits", () => {
  it("the retracted seed and observation are in neither the seeds nor the observed column of that recall", async () => {
    const { root, a, key, perf, fact } = namespace();
    const { writer, alaya, traced } = open(root);
    // Without the retract both come back: the check below is not vacuous.
    const before = await traced.recall(replayLog(writer.log()), "s9", { text: QUERY, observed: "also" }, {});
    expect(ids(before)).toContain(fact);
    expect(seqs(before)).toEqual(expect.arrayContaining([a, key]));
    const r = await traced.recall(alaya, "s9", { text: QUERY, observed: "also" }, {}, {
      retriever: retrieverDuring(() => {
        retract(writer, perf);
        retract(writer, key);
      }),
    });
    expect(ids(r)).not.toContain(fact);
    expect(seqs(r)).not.toContain(key);
    expect(seqs(r)).toContain(a);
    expect(JSON.stringify(r)).not.toContain("blue pot");
    expect(JSON.stringify(r)).not.toContain("in the garden");
    // The trace record names no retracted seed as activated.
    const rec = r.log.written.at(-1) as { payload: { items: { seed_id: string; outcome: string }[] } };
    expect(rec.payload.items.filter((i) => i.seed_id === fact && i.outcome === "activated")).toEqual([]);
    writer.close();
  });

  it("an observation retracted while the observed column's embedder runs is dropped", async () => {
    const { root, a, key } = namespace();
    const { writer, alaya, traced } = open(root);
    let done = false;
    const cache = new EmbeddingCache(
      fakeEmbedder((texts) => {
        if (!done && texts.includes(KEY)) {
          done = true;
          retract(writer, key);
        }
      }),
    );
    const r = await traced.recall(alaya, "s9", { text: QUERY, observed: "also" }, {}, { embeddings: cache });
    expect(done).toBe(true);
    expect(seqs(r)).toContain(a);
    expect(seqs(r)).not.toContain(key);
    expect(r.trace.observed?.dropped).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(r)).not.toContain("blue pot");
    // Nor does its vector stay behind in the cache.
    expect(cache.ids()).not.toContain(`#${key}`);
    writer.close();
  });

  it("an observation purged while the seed retriever waits is never sent to the embedder, and the recall fails", async () => {
    const { root, key } = namespace();
    const { writer, alaya, traced } = open(root);
    const sent: string[] = [];
    const cache = new EmbeddingCache(fakeEmbedder((texts) => sent.push(...texts)));
    const purging = retrieverDuring(() => {
      const plan = alaya.purgeCascade([key]);
      if ("error" in plan) throw new Error(plan.error);
      writer.purge({ targets: [key], cascade: plan.cascade, reason: "user_request", requested_by: "user" });
    });
    const n = writer.nextSeq;
    await expect(traced.recall(alaya, "s9", { text: QUERY, observed: "also" }, {}, { retriever: purging, embeddings: cache })).rejects.toThrow(/purge landed/);
    expect(sent.join("\n")).not.toContain("blue pot");
    expect(writer.log().filter((e) => e.seq > n && e.type === "trace")).toEqual([]);
    writer.close();
  });

  it("without a retract, records the host appends meanwhile change nothing: the result is the one without them", async () => {
    const { root } = namespace();
    const quiet = open(root);
    const plain = await quiet.traced.recall(quiet.alaya, "s9", { text: QUERY, observed: "also" }, {});
    quiet.writer.close();
    const { root: root2 } = namespace();
    const busy = open(root2);
    const bm25 = new Bm25Retriever();
    // The host writes a new message and fact while retrieval waits, and its retriever even names the new seed.
    const late: Retriever = {
      name: bm25.name,
      retrieve: async (input) => {
        await Promise.resolve();
        const o = busy.writer.appendObservation({ channel: "user", input_mode: "typed", session: "s3", message_id: "m-late", content: "Ming lost the spare key again." }).seq;
        const p = busy.writer.appendPerfume({ input: { content: "Ming lost the spare key.", cites: [o], suggested_kind: "naming" }, activity: { kind: "turn", session: "s3", recalled: [], ceiling: "user" }, computed: { importance: 800, importance_fn: "fixed@1" } }).seq;
        return [...(await bm25.retrieve(input)), { seed_id: `p${p}`, score: 1e9 }];
      },
    };
    const r = await busy.traced.recall(busy.alaya, "s9", { text: QUERY, observed: "also" }, {}, { retriever: late });
    expect(r.items).toEqual(plain.items);
    expect(r.observed).toEqual(plain.observed);
    expect(r.trace.items).toEqual(plain.trace.items);
    expect(JSON.stringify(r)).not.toContain("lost the spare key");
    busy.writer.close();
  });
});

describe("MCP recall: a retract written while retrieval waits", () => {
  it("the retracted seed and observation are not returned by that call", async () => {
    const { root, a, key, perf, fact } = namespace();
    // The server opens the writer; the retriever reaches it through this holder.
    const host: { writer?: LogWriter } = {};
    const s = await inProcess({
      root,
      retriever: retrieverDuring(() => {
        retract(host.writer as LogWriter, perf);
        retract(host.writer as LogWriter, key);
      }),
    });
    host.writer = s.ns.writer;
    try {
      const r = await call(s.client, "recall", { query: QUERY, observed: "also" });
      expect(r.isError).toBe(false);
      const body = r.body as { items: { seed_id: string }[]; observed: { seq: number }[] };
      expect(body.items.map((i) => i.seed_id)).not.toContain(fact);
      expect(body.observed.map((o) => o.seq)).not.toContain(key);
      expect(body.observed.map((o) => o.seq)).toContain(a);
      expect(JSON.stringify(r.body)).not.toContain("blue pot");
      expect(JSON.stringify(r.body)).not.toContain("in the garden");
    } finally {
      await s.close();
    }
  });
});
