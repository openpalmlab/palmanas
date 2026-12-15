// recall (spec/README.md section 3): filters, BM25 ranking and its
// determinism, results that tell "the user said" from "memory says", citations
// that verify against the stored log, malformed queries and options, and the
// guarantee that every returned seed went through evaluateSeed under the
// recall's own budget. All data is synthetic.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ProjectionError, replayLog, replayNamespace } from "../src/alaya/index.js";
import type { Alaya } from "../src/alaya/index.js";
import { resolveCitation } from "../src/log/index.js";
import type { LiveEntry } from "../src/log/index.js";
import { Bm25Retriever, recall, RecallError } from "../src/index.js";
import type { RecallResult, Retriever } from "../src/index.js";
import { terms } from "../src/recall/index.js";
import { proposalOf } from "../src/rules.js";
import type { Change } from "../src/rules.js";
import { habitOf, MemLog, NS } from "./fixtures/alaya/memlog.js";
import { tempRoot } from "./fixtures/log/helpers.js";

const NOW = "2026-11-21T00:00:00.000Z";
const CTX = { ns: NS, now: NOW };

/** Dream-created naming seeds with conditions, applied by a switch. Returns their ids. */
function dreamSeeds(m: MemLog, evidence: number[], specs: { content: string; conditions: object[] }[]): string[] {
  const batch = m.alaya.nextBatchId();
  const ids = specs.map((_, i) => `${batch}.c${i + 1}`);
  const changes = specs.map((s, i) => ({ op: "create", seed_id: ids[i], base_version: null, kind: "naming", content: s.content, conditions: s.conditions, evidence }));
  m.switch(m.dream(changes as never));
  return ids;
}

/** A small namespace: user facts, a web claim, a habit, conditioned dream seeds, a retracted seed. */
function base() {
  const m = new MemLog();
  m.config();
  const a = m.typed("I only drink green tea.", "s1");
  const b = m.typed("Green tea in the morning, every day.", "s2");
  const w = m.obs({ channel: "web", session: "s1", source: "https://example.org/tea", content: "Green tea has less caffeine than coffee." });
  const fact = m.perfume("I only drink green tea.", [a]);
  const web = m.perfume("Green tea has less caffeine than coffee.", [w]);
  const r = m.typed("I like oolong tea too.", "s1");
  const retracted = m.perfume("I like oolong tea too.", [r]);
  m.retract(r);
  const [onlyMorning, notWork] = dreamSeeds(m, [a, b], [
    { content: "The user drinks green tea in the morning.", conditions: [{ keyword: "morning" }] },
    { content: "Suggest tea, not coffee, outside work.", conditions: [{ not: { session_tag: "work" } }] },
  ]);
  return { m, a, b, w, fact: `p${fact}`, web: `p${web}`, retracted: `p${retracted}`, onlyMorning: onlyMorning as string, notWork: notWork as string };
}

const ids = (r: RecallResult) => r.items.map((i) => i.seed_id);

describe("recall: results", () => {
  it("returns realm, trust, status and a label that separates the user's words from memory claims", async () => {
    const { m, fact, web } = base();
    const r = await recall(m.alaya, { text: "green tea" }, CTX);
    const byId = new Map(r.items.map((i) => [i.seed_id, i]));
    expect(byId.get(fact)).toMatchObject({ realm: "observed", trust: "user", status: "fact", kind: "naming", version: 1, manas_adjusted: false, label: "fact: the user's own words, as observed" });
    const claim = byId.get(web);
    expect(claim).toMatchObject({ trust: "web", status: "hypothesis", manas_adjusted: false });
    expect(claim?.label).toMatch(/^hypothesis: memory says this \(source trust web, realm \w+\); not established as fact$/);
    for (const i of r.items) expect(i.citations.length).toBeGreaterThan(0);
    expect(r.trace).toMatchObject({ op: "recall", mode: "raw", retriever: "bm25@1", query: { repaired: false, truncated: false } });
    expect(r.trace.activated).toEqual(ids(r));
  });

  it("never returns invalidated seeds, and applies activation conditions", async () => {
    const { m, retracted, onlyMorning, notWork } = base();
    const tea = await recall(m.alaya, { text: "tea" }, CTX);
    expect(ids(tea)).not.toContain(retracted);
    expect(ids(tea)).toContain(notWork); // not session_tag work: true without tags
    expect(ids(tea)).not.toContain(onlyMorning); // keyword morning absent
    expect(tea.trace.items.find((i) => i.seed_id === onlyMorning)?.outcome).toBe("hit_not_activated");

    const morning = await recall(m.alaya, { text: "tea in the morning" }, { ...CTX, session_tags: ["work"] });
    expect(ids(morning)).toContain(onlyMorning);
    expect(ids(morning)).not.toContain(notWork);
  });

  it("citations resolve against the stored log and name the seed's sources", async () => {
    const { m, a, w, fact, web } = base();
    const root = tempRoot();
    mkdirSync(join(root, NS), { recursive: true });
    writeFileSync(join(root, NS, "000001.jsonl"), m.segmentText());
    const alaya = replayNamespace(root, NS);
    const r = await recall(alaya, { text: "green tea", limit: 256 }, CTX);
    expect(r.items.length).toBeGreaterThanOrEqual(3);
    for (const item of r.items) {
      for (const c of item.citations) {
        const res = resolveCitation(root, c);
        expect(res.result, c).toBe("ok");
      }
    }
    const lineOf = (seq: number) => (m.entries[seq] as LiveEntry).line;
    const cited = (id: string) => r.items.find((i) => i.seed_id === id)?.citations.map((c) => {
      const res = resolveCitation(root, c);
      return res.result === "ok" ? res.entries.map((e) => e.line) : [];
    });
    expect(cited(fact)).toEqual([[lineOf(a)]]);
    expect(cited(web)).toEqual([[lineOf(w)]]);
  });
});

describe("recall: structural filters", () => {
  it("kinds default to naming; habit only in the habits column (spec v1 11.6); self is refused in raw mode", async () => {
    const m = new MemLog();
    m.config();
    const a = m.typed("I only drink green tea.", "s1");
    const b = m.typed("I usually only drink green tea.", "s2");
    // Route A promotion: two independent typed user quotes and an isolated relevance check.
    const batch = m.alaya.nextBatchId();
    const change = { op: "create" as const, seed_id: `${batch}.c1`, base_version: null, kind: "habit" as const, ...habitOf(m, [a, b], { keyword: "drinks" }, "green tea"), evidence: [a, b], quotes: [a, b] };
    const rel = m.relevance(batch, "c1", proposalOf({ change_id: "c1", ...change } as unknown as Change), [a, b]);
    m.switch(m.dream([{ ...change, relevance: rel }], { from: a, base_seeds: [] }));
    const p = m.perfume("I only drink green tea.", [a]);
    expect(m.alaya.seed(`${batch}.c1`)?.kind).toBe("habit");
    expect(ids(await recall(m.alaya, { text: "green tea drinks" }, CTX))).toEqual([`p${p}`]);
    // spec v1 (section 11.6): the main results take only naming; a habit is returned only in the habits column,
    // behind the host's switch, so no query argument can bring one back while the switch is off.
    await expect(recall(m.alaya, { text: "green tea drinks", kinds: ["habit" as never] }, CTX)).rejects.toMatchObject({ code: "bad_query", path: "/kinds/0", message: expect.stringMatching(/habits column/) as unknown });
    expect((await recall(m.alaya, { text: "green tea drinks" }, CTX)).habits).toBeUndefined();
    const on = await recall(m.alaya, { text: "green tea drinks" }, CTX, { habits: true });
    expect(ids(on)).toEqual([`p${p}`]);
    expect(on.habits?.map((h) => h.seed_id)).toEqual([`${batch}.c1`]);
    await expect(recall(m.alaya, { text: "tea", kinds: ["self" as never] }, CTX)).rejects.toMatchObject({ code: "bad_query", path: "/kinds/0", message: expect.stringMatching(/manas/) as unknown });
  });

  it("filters by trust, status, realm and ingestion time", async () => {
    const { m, fact, web } = base();
    const all = await recall(m.alaya, { text: "green tea", limit: 256 }, CTX);
    expect(ids(all)).toEqual(expect.arrayContaining([fact, web]));
    expect(ids(await recall(m.alaya, { text: "green tea", trusts: ["user"] }, CTX))).toEqual([fact]);
    expect(ids(await recall(m.alaya, { text: "green tea", statuses: ["fact"] }, CTX))).toEqual([fact]);
    expect(ids(await recall(m.alaya, { text: "green tea", trusts: ["web"] }, CTX))).toEqual([web]);
    const realm = (m.alaya.seed(web)?.realm ?? "") as "observed";
    expect(ids(await recall(m.alaya, { text: "green tea", realms: [realm], trusts: ["web"] }, CTX))).toEqual([web]);
    const at = (id: string) => m.alaya.seed(id)?.ingested_at as string;
    expect(at(fact) < at(web)).toBe(true);
    expect(ids(await recall(m.alaya, { text: "green tea", ingested: { to: at(web) } }, CTX))).toEqual([fact]);
    expect(ids(await recall(m.alaya, { text: "green tea", ingested: { from: at(web) }, trusts: ["web", "user"] }, CTX))).toEqual([web]);
  });
});

describe("recall: ranking", () => {
  it("BM25 ranks the closer match first and breaks ties by seed id", async () => {
    const m = new MemLog();
    m.config();
    const o = m.typed("notes", "s1");
    const p1 = m.perfume("oolong", [o]);
    const p2 = m.perfume("oolong oolong jasmine", [o]);
    const p3 = m.perfume("oolong", [o]);
    void p3;
    const r = await recall(m.alaya, { text: "jasmine oolong" }, CTX);
    expect(r.items[0]?.seed_id).toBe(`p${p2}`);
    // p1 and p3 restate the same source and content: p3 reinforced p1, so only p1 exists.
    expect(ids(r)).toEqual([`p${p2}`, `p${p1}`]);
    const t = new MemLog();
    t.config();
    const x = t.typed("x", "s1");
    const y = t.typed("y", "s1");
    const q1 = t.perfume("same words", [x]);
    const q2 = t.perfume("same words", [y]);
    const tie = await recall(t.alaya, { text: "words" }, CTX);
    expect(tie.items.map((i) => i.score)).toEqual([tie.items[0]?.score, tie.items[0]?.score]);
    expect(ids(tie)).toEqual([`p${q1}`, `p${q2}`].sort());
  });

  it("is deterministic: same projection and query, same result and trace; a fresh replay agrees", async () => {
    const { m } = base();
    const q = { text: "Green TEA morning coffee", limit: 256 };
    const one = await recall(m.alaya, q, CTX);
    const two = await recall(m.alaya, q, CTX);
    const replayed = await recall(replayLog(m.entries), q, CTX);
    expect(two).toEqual(one);
    expect(replayed).toEqual(one);
    // Matching form: case, width and NFC/NFD spelling do not change the terms.
    expect(terms("ＧＲＥＥＮ Tea")).toEqual(terms("green tea"));
    expect(terms("café")).toEqual(terms("café"));
    expect(terms("我喝绿茶")).toEqual(["我", "喝", "我喝", "绿", "喝绿", "茶", "绿茶"]);
  });
});

describe("recall: malformed input", () => {
  it("repairs lone surrogates in the query to U+FFFD and still recalls", async () => {
    const { m, fact } = base();
    const r = await recall(m.alaya, { text: "green tea \ud83c" }, CTX);
    expect(ids(r)).toContain(fact);
    expect(r.trace.query).toEqual({ repaired: true, truncated: false });
    // Retrieval over the whole cut text (sanitizing off): the cut is reported and the fact is still found.
    const long = await recall(m.alaya, { text: "green tea " + "x ".repeat(9000) }, CTX, { sanitize: false });
    expect(long.trace.query).toEqual({ repaired: false, truncated: true });
    expect(ids(long)).toContain(fact);
    // By default the cut text is then sanitized for retrieval: one sentence, so its last 250 code points.
    const dflt = await recall(m.alaya, { text: "green tea " + "x ".repeat(9000) }, CTX);
    expect(dflt.trace.query).toEqual({ repaired: false, truncated: true, sanitized: { rule: "last_sentence", from: 8192, to: 250 } });
  });

  it("rejects malformed queries, contexts and options with a typed error", async () => {
    const { m } = base();
    const cases: [() => Promise<unknown>, string, string][] = [
      [() => recall(m.alaya, { text: 5 } as never, CTX), "bad_query", "/text"],
      [() => recall(m.alaya, null as never, CTX), "bad_query", ""],
      [() => recall(m.alaya, { text: "tea", extra: 1 } as never, CTX), "bad_query", "/<unknown>"],
      [() => recall(m.alaya, { text: "tea", limit: 0 }, CTX), "bad_query", "/limit"],
      [() => recall(m.alaya, { text: "tea", limit: 257 }, CTX), "bad_query", "/limit"],
      [() => recall(m.alaya, { text: "tea", trusts: ["admin" as never] }, CTX), "bad_query", "/trusts/0"],
      [() => recall(m.alaya, { text: "tea", ingested: { from: "yesterday" } }, CTX), "bad_query", "/ingested/from"],
      [() => recall(m.alaya, { text: "tea" }, { ...CTX, session_tags: ["\ud800"] }), "bad_context", "/session_tags/0"],
      [() => recall(m.alaya, { text: "tea" }, { ...CTX, query: "tea" } as never), "bad_context", "/query"],
      [() => recall(m.alaya, { text: "tea" }, { ...CTX, now: "now" }), "bad_context", "/now"],
      [() => recall(m.alaya, { text: "tea" }, CTX, { budget: 0 }), "bad_options", "/budget"],
      [() => recall(m.alaya, { text: "tea" }, CTX, { budget: 20_000_001 }), "bad_options", "/budget"],
      [() => recall(m.alaya, { text: "tea" }, CTX, { candidates: 300 }), "bad_options", "/candidates"],
      [() => recall(m.alaya, { text: "tea" }, CTX, { mode: "fast" as never }), "bad_options", "/mode"],
    ];
    // Spec v1 (section 11.6, slice S1): manas and audited are implemented now and accepted like raw.
    for (const mode of ["manas", "audited"] as const) await expect(recall(m.alaya, { text: "tea" }, CTX, { mode })).resolves.toMatchObject({ trace: { mode } });
    for (const [run, code, path] of cases) {
      const err = await run().then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err, `${code} ${path}`).toBeInstanceOf(RecallError);
      expect(err).toMatchObject({ code, path });
    }
  });

  it("an unknown field is named by where it is, never by its key: neither the message nor the path holds any of it", async () => {
    const { m } = base();
    const pastedName = ["sk", "SYNTHETIC", "pasted", "Q7w2Lp9Zx4Rv8Tn1"].join("-");
    const runs: [() => Promise<unknown>, string, string][] = [
      [() => recall(m.alaya, { text: "tea", [pastedName]: 1 } as never, CTX), "bad_query", "/<unknown>"],
      [() => recall(m.alaya, { text: "tea", ingested: { [pastedName]: 1 } } as never, CTX), "bad_query", "/ingested/<unknown>"],
      [() => recall(m.alaya, { text: "tea" }, { ...CTX, [pastedName]: 1 } as never), "bad_context", "/<unknown>"],
      [() => recall(m.alaya, { text: "tea" }, CTX, { [pastedName]: 1 } as never), "bad_options", "/<unknown>"],
    ];
    for (const [run, code, path] of runs) {
      const err = (await run().then(
        () => undefined,
        (e: unknown) => e,
      )) as RecallError;
      expect(err).toBeInstanceOf(RecallError);
      expect(err).toMatchObject({ code, path });
      expect(err.message).toMatch(/^unknown field in \/[a-z]* ?\(the key is not shown\); the fields are /);
      for (let i = 0; i + 6 <= pastedName.length; i++) {
        expect(err.message).not.toContain(pastedName.slice(i, i + 6));
        expect(err.path).not.toContain(pastedName.slice(i, i + 6));
      }
    }
  });
});

describe("recall: the log moves while an async retriever runs", () => {
  /** A retriever that runs `during` after a timer tick, then ranks every seed it was shown. */
  const slow = (during: () => void): Retriever => ({
    name: "slow@1",
    retrieve: async ({ seeds }) => {
      await new Promise((r) => setTimeout(r, 10));
      during();
      return seeds.map((s) => ({ seed_id: s.id, score: 1 }));
    },
  });

  it("a purge during retrieval makes recall throw ProjectionError, returning no purged content", async () => {
    const m = new MemLog();
    m.config();
    const o = m.typed("My locker code is 4417.", "s1");
    m.perfume("My locker code is 4417.", [o]);
    const before = m.alaya;
    const run = recall(before, { text: "locker code" }, CTX, { retriever: slow(() => m.purge([o])) });
    await expect(run).rejects.toBeInstanceOf(ProjectionError);
    expect(before.isStale).toBe(true);
    // A recall that starts on the stale instance fails before retrieval too.
    await expect(recall(before, { text: "locker code" }, CTX)).rejects.toBeInstanceOf(ProjectionError);
    expect(ids(await recall(m.alaya, { text: "locker code" }, CTX))).toEqual([]);
  });

  it("a retract during retrieval keeps the retracted seed out", async () => {
    const { m, a, fact, web } = base();
    const r = await recall(m.alaya, { text: "green tea", limit: 256 }, CTX, { retriever: slow(() => m.retract(a)) });
    expect(ids(r)).not.toContain(fact);
    expect(ids(r)).toContain(web);
    expect(r.trace.items.map((i) => i.seed_id)).not.toContain(fact);
  });
});

describe("recall: activation always goes through evaluateSeed", () => {
  it("a missing context is bad_context, so `not` conditions cannot activate on it", async () => {
    const { m, notWork } = base();
    // With the context the host meant (session tag work), the `not session_tag work` seed stays hidden.
    expect(ids(await recall(m.alaya, { text: "tea outside work" }, { ...CTX, session_tags: ["work"] }))).not.toContain(notWork);
    for (const ctx of [null, undefined, "work", ["work"]]) {
      await expect(recall(m.alaya, { text: "tea outside work" }, ctx as never)).rejects.toMatchObject({ code: "bad_context", path: "" });
    }
  });

  it("options cannot switch conditions or the budget off", async () => {
    const { m } = base();
    for (const opts of [{ skipConditions: true }, { conditions: false }, { budget: undefined, unbudgeted: true }, { budgetObject: {} }]) {
      await expect(recall(m.alaya, { text: "tea" }, CTX, opts as never)).rejects.toMatchObject({ code: "bad_options" });
    }
  });

  it("a retriever can only rank: forged, filtered, duplicate and non-finite candidates are dropped, conditions still apply", async () => {
    const { m, fact, retracted, onlyMorning } = base();
    const hostile: Retriever = {
      name: "hostile@1",
      retrieve: ({ seeds }) => {
        // Rewriting the seeds it is shown must not reach the seeds recall evaluates.
        for (const s of seeds) (s as { conditions: unknown[] }).conditions = [];
        return [
          { seed_id: onlyMorning, score: 1e9 },
          { seed_id: "forged.c1", score: 1e9 },
          { seed_id: retracted, score: 1e9 },
          { seed_id: fact, score: Number.NaN },
          { seed_id: fact, score: 3 },
          { seed_id: fact, score: 5 },
        ];
      },
    };
    const r = await recall(m.alaya, { text: "tea" }, CTX, { retriever: hostile });
    expect(ids(r)).toEqual([fact]);
    expect(r.trace.items).toEqual([
      // Evaluation order is by tier: the user fact before the dream seed (dream-written conditions) the retriever ranked first.
      { seed_id: fact, version: 1, outcome: "activated" },
      { seed_id: onlyMorning, version: 1, outcome: "hit_not_activated" },
    ]);
    expect(r.trace.counts).toMatchObject({ candidates: 2, dropped: 4, evaluated: 2, activated: 1, hit_not_activated: 1 });
    expect(r.trace.retriever).toBe("hostile@1");
    expect(m.alaya.seed(onlyMorning)?.conditions).toEqual([{ keyword: "morning" }]);
  });

  it("a budget too small for a seed's conditions keeps it inactive, unlike the unbudgeted activated()", async () => {
    const { m, notWork } = base();
    // Host-internal activated() evaluates without a budget: the `not` seed is active.
    expect(m.alaya.activated({ ns: NS, now: NOW, query: "tea" }).map((s) => s.id)).toContain(notWork);
    const r = await recall(m.alaya, { text: "tea outside work" }, CTX, { budget: 1, retriever: only(notWork) });
    expect(ids(r)).toEqual([]);
    expect(r.trace.items).toEqual([{ seed_id: notWork, version: 1, outcome: "budget_exhausted" }]);
    expect(r.trace.budget).toEqual({ limit: 1, spent: 1, exhausted: true });
    expect(r.trace.counts.budget_exhausted).toBe(1);
  });

  it("each recall gets a fresh budget", async () => {
    const { m, notWork } = base();
    for (let i = 0; i < 3; i++) {
      const r = await recall(m.alaya, { text: "tea" }, CTX, { budget: 50, retriever: only(notWork) });
      expect(ids(r)).toEqual([notWork]);
      expect(r.trace.budget.exhausted).toBe(false);
    }
  });

  it("evaluates by tier then creation seq, but returns by ranking; limit keeps the best-ranked activated seeds", async () => {
    const { m, fact, web, onlyMorning, notWork } = base();
    const q = { text: "caffeine coffee green tea morning outside work" };
    const r = await recall(m.alaya, q, CTX);
    // The web claim ranks above the user's fact...
    expect(ids(r).indexOf(web)).toBeLessThan(ids(r).indexOf(fact));
    // ...but evaluation goes user fact, web claim, then the dream seeds (conditions written by a dream: lowest
    // tier), those in the order of their dream changes.
    expect(r.trace.items.map((i) => i.seed_id)).toEqual([fact, web, onlyMorning, notWork]);
    const one = await recall(m.alaya, { ...q, limit: 1 }, CTX);
    expect(ids(one)).toEqual([ids(r)[0]]);
    expect(one.trace.counts).toMatchObject({ returned: 1, evaluated: one.trace.counts.candidates });
  });

  it("within a tier, evaluation follows creation seq, not retrieval rank", async () => {
    const m = new MemLog();
    m.config();
    const o1 = m.typed("tea", "s1");
    const o2 = m.typed("tea tea tea", "s1");
    const first = `p${m.perfume("tea", [o1])}`;
    const second = `p${m.perfume("tea tea tea", [o2])}`;
    const r = await recall(m.alaya, { text: "tea" }, CTX);
    expect(ids(r)).toEqual([second, first]);
    expect(r.trace.items.map((i) => i.seed_id)).toEqual([first, second]);
  });

  it("a seed with conditions whose author the projection cannot show is evaluated in the lowest tier", async () => {
    // A stand-in projection: a user fact that somehow carries conditions (the log cannot produce one today,
    // only a dream writes conditions). Its id looks like a perfume's; nothing about it lifts it out of the lowest tier.
    const seed = (id: string, trust: "user" | "web" | "model", conditions: object[]) => ({
      id,
      kind: "naming",
      origin: "acquired",
      content: "tea notes",
      conditions,
      nature: { valence: "neutral", trust, status: trust === "user" ? "fact" : "hypothesis" },
      realm: "observed",
      edges: [],
      version: 1,
      state: "active",
      ingested_at: "2026-11-20T08:00:00.000Z",
    });
    const seeds = [seed("p1", "user", [{ keyword: "tea" }]), seed("p2", "web", []), seed("p3", "model", []), seed("p4", "user", [])];
    const seqOf = (known: Record<string, number>) => (id: string) => (known[id] === undefined ? undefined : { seq: known[id], index: 0 });
    const alaya = { isStale: false, nextSeq: 5, seeds: () => seeds, conditionOrder: seqOf({ p1: 1, p2: 2, p3: 3, p4: 4 }) } as unknown as Alaya;
    const r = await recall(alaya, { text: "tea" }, CTX);
    // User fact without conditions, then web, then the lowest tier in seq order (p1 before p3).
    expect(r.trace.items.map((i) => i.seed_id)).toEqual(["p4", "p2", "p1", "p3"]);
    // Unknown condition seq (the projection does not know the id): last within its tier.
    const noSeq = { ...alaya, conditionOrder: seqOf({ p2: 2, p3: 3, p4: 4 }) } as unknown as Alaya;
    expect((await recall(noSeq, { text: "tea" }, CTX)).trace.items.map((i) => i.seed_id)).toEqual(["p4", "p2", "p3", "p1"]);
  });

  it("the default retriever is BM25", async () => {
    const { m } = base();
    const a = await recall(m.alaya, { text: "green tea" }, CTX);
    const b = await recall(m.alaya, { text: "green tea" }, CTX, { retriever: new Bm25Retriever() });
    expect(b).toEqual(a);
  });
});

/** A retriever that proposes exactly one seed. */
function only(id: string): Retriever {
  return { name: "only@1", retrieve: () => [{ seed_id: id, score: 1 }] };
}
