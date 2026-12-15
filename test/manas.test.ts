// Phase 2b slice S1, manas (spec/README.md sections 11.1, 11.3, 11.5, 11.6):
// the projection's self-belief view and its ruleset gate, the self/0 check at
// step 7, recall's manas and audited modes end to end, and their traces. Every
// namespace is built the way an honest host writes it (MemLog: ceilings,
// verdicts and switches from the projection). All data is synthetic (AC-18).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { projectionVerifyExtension, replayLog, replayNamespace, toReplayRecord } from "../src/alaya/index.js";
import type { Alaya } from "../src/alaya/index.js";
import { canonicalize } from "../src/jcs.js";
import { checkCitation, LogWriter, resolveCitation, verifyLog } from "../src/log/index.js";
import type { LiveEntry, LogEntry, PayloadByType } from "../src/log/index.js";
import { recall, RecallError, TracedRecall } from "../src/index.js";
import type { RecallItem, RecallResult, Retriever } from "../src/index.js";
import { TraceCoalescer } from "../src/recall/index.js";
import { proposalOf } from "../src/rules.js";
import type { Change } from "../src/rules.js";
import { MemLog, NS } from "./fixtures/alaya/memlog.js";
import { prng, seededSalt, tempRoot } from "./fixtures/log/helpers.js";

const NOW = "2026-11-21T00:00:00.000Z";
const CTX = { ns: NS, now: NOW };
const VERIFIER = "relevance-check@1";

/** A namespace whose first config sets the ruleset (absent for 0, as every v0 config). */
function namespace(ruleset: number, seed = 1): MemLog {
  const m = new MemLog(seed);
  const cfg = { verifiers: [VERIFIER], detectors: ["code-match@1"], importance_threshold: 500, ...(ruleset > 0 ? { ruleset } : {}) };
  // The log layer's TypeScript config type predates spec v1; the writer's schema check accepts ruleset.
  m.append("config", cfg as PayloadByType["config"]);
  return m;
}

const refOf = (m: MemLog, seq: number): string => toReplayRecord(m.entries[seq] as LogEntry).ref;

interface BeliefSpec {
  aspect: string;
  value: string;
  category?: "identity" | "preference" | "capability";
  /** The typed message quoted twice; default `我的<aspect>是<value>。`, in which both labels hold. */
  text?: string;
  /** Give no statement (the belief can then only be a hypothesis). */
  noStatement?: boolean;
  /** Raw content instead of the self/0 value built from the quotes. */
  content?: (refs: string[], extra: string) => string;
}

/**
 * A self belief through route A: the same typed message in two sessions, quoted by the change, a relevance
 * check bound to the proposal, a dream over a range of those records only (user ceiling), and a switch.
 * Returns the seed id, the dream seq and the verdict the host stored.
 */
function believe(m: MemLog, b: BeliefSpec): { id: string; dream: number; verdict: string; rule?: string; quotes: number[] } {
  const text = b.text ?? `我的${b.aspect}是${b.value}。`;
  const from = m.nextSeq;
  const q1 = m.typed(text, `q${m.nextSeq}`);
  const q2 = m.typed(text, `q${m.nextSeq}`);
  const extra = m.typed(`补充：${b.value}`, `q${m.nextSeq}`);
  const refs = [refOf(m, q1), refOf(m, q2)];
  const self = { template: "self/0", category: b.category ?? "preference", aspect: b.aspect, value: b.value, sources: refs, ...(b.noStatement ? {} : { statement: refs[0] }) };
  const content = b.content ? b.content(refs, refOf(m, extra)) : canonicalize(self);
  const batch = m.alaya.nextBatchId();
  const id = `${batch}.c1`;
  const change = { op: "create", seed_id: id, base_version: null, kind: "self", content, conditions: [], evidence: [q1, q2, extra], quotes: [q1, q2] };
  const rel = m.relevance(batch, "c1", proposalOf({ ...change, change_id: "c1" } as unknown as Change), [q1, q2]);
  const d = m.dream([{ ...change, relevance: rel }] as never, { from, base_seeds: [] });
  const stored = ((m.entries[d] as LiveEntry).payload as PayloadByType["dream"]).changes[0] as { verdict: string; rule?: string };
  m.switch(d);
  return { id, dream: d, verdict: stored.verdict, ...(stored.rule === undefined ? {} : { rule: stored.rule }), quotes: [q1, q2] };
}

/** A naming seed from a typed user message (a user fact) or a web page (web hypothesis). */
function naming(m: MemLog, content: string, source: "user" | "web" = "user"): string {
  const o = source === "user" ? m.typed(content, "s1") : m.obs({ channel: "web", session: "s1", source: "https://example.org/a", content });
  return `p${m.perfume(content, [o])}`;
}

/** A retriever that proposes every seed it was shown, in id order, with decreasing scores. */
const everything: Retriever = { name: "all@1", retrieve: ({ seeds }) => seeds.map((s, i) => ({ seed_id: s.id, score: seeds.length - i })) };

const ids = (r: RecallResult): string[] => r.items.map((i) => i.seed_id);
/** A recall item without the fields manas attaches: what every mode must agree on for a seed. */
const seedFields = (i: RecallItem) => ({ seed_id: i.seed_id, version: i.version, kind: i.kind, content: i.content, realm: i.realm, trust: i.trust, status: i.status, citations: i.citations, score: i.score, label: i.label });

/** Beliefs 饮品=绿茶 and 答复=简短 and five naming seeds, two of them agreeing with a belief. */
function drinks() {
  const m = namespace(1);
  const tea = believe(m, { aspect: "饮品", value: "绿茶" });
  const short = believe(m, { aspect: "答复", value: "简短", text: "以后答复请尽量简短。" });
  const city = naming(m, "我住在北京。");
  const meeting = naming(m, "明天上午开会。");
  const both = naming(m, "绿茶是我早上的饮品。");
  const reply = naming(m, "答复要简短。");
  const web = naming(m, "绿茶对身体好。", "web");
  return { m, tea: tea.id, short: short.id, city, meeting, both, reply, web };
}

// ---------------------------------------------------------------------------
describe("the self-belief view and its ruleset gate (spec 11.1, 11.3, 11.5)", () => {
  it("a route A self/0 belief under ruleset 1 is a v1 self belief with category, evidence, nature and both time axes", () => {
    const m = namespace(1);
    const r = believe(m, { aspect: "饮品", value: "绿茶", category: "preference" });
    expect(r.verdict).toBe("accepted");
    const [b, ...rest] = m.alaya.selfBeliefs();
    expect(rest).toEqual([]);
    const [q1, q2] = r.quotes as [number, number];
    expect(b).toEqual({
      seed_id: r.id,
      version: 1,
      category: "preference",
      aspect: "饮品",
      value: "绿茶",
      statement: refOf(m, q1),
      evidence: [refOf(m, q1), refOf(m, q2)],
      realm: "observed",
      trust: "user",
      status: "fact",
      ingested_at: (m.entries.at(-1) as LogEntry).header.ts,
      observed: { from: (m.entries[q1] as LogEntry).header.ts, to: (m.entries[q2] as LogEntry).header.ts },
    });
    // A later config without the key, or with 0, cannot lower the ruleset.
    m.config();
    expect(m.alaya.selfBeliefs().map((x) => x.seed_id)).toEqual([r.id]);
    expect(replayLog(m.entries).selfBeliefs()).toEqual(m.alaya.selfBeliefs());
  });

  it("all three categories are kept; without a statement, or with a statement whose labels do not hold, the belief is a hypothesis", () => {
    const m = namespace(1);
    const id = believe(m, { aspect: "身份", value: "教师", category: "identity" }).id;
    const can = believe(m, { aspect: "语言", value: "法语", category: "capability", noStatement: true }).id;
    const loose = believe(m, { aspect: "城市", value: "上海", text: "我在北京工作。" }).id;
    const got = Object.fromEntries(m.alaya.selfBeliefs().map((b) => [b.seed_id, b]));
    expect(got[id]).toMatchObject({ category: "identity", status: "fact", realm: "observed" });
    expect(got[can]).toMatchObject({ category: "capability", status: "hypothesis", realm: "interpreted", trust: "user" });
    expect(got[can]?.statement).toBeUndefined();
    expect(got[loose]).toMatchObject({ category: "preference", status: "hypothesis", realm: "interpreted" });
  });

  it("under ruleset 0 a self seed keeps the v0 rules and is never a v1 self belief, even when it parses as self/0", () => {
    const m = namespace(0);
    const templated = believe(m, { aspect: "饮品", value: "绿茶" });
    const free = believe(m, { aspect: "x", value: "y", text: "我喜欢绿茶。", content: () => "我喜欢绿茶。" });
    expect([templated.verdict, free.verdict]).toEqual(["accepted", "accepted"]);
    // v0 nature: observed fact only when the content is a whole evidence message.
    expect(m.alaya.seed(templated.id)).toMatchObject({ kind: "self", state: "active", nature: { status: "hypothesis" } });
    expect(m.alaya.seed(free.id)).toMatchObject({ kind: "self", state: "active", nature: { status: "fact" } });
    expect(m.alaya.selfBeliefs()).toEqual([]);
  });

  it("step 7 under ruleset 1 rejects a self change that breaks self/0 (free text, a statement outside the quotes, conditions)", () => {
    const m = namespace(1);
    const free = believe(m, { aspect: "x", value: "y", text: "我喜欢绿茶。", content: () => "我喜欢绿茶。" });
    const outside = believe(m, {
      aspect: "饮品",
      value: "绿茶",
      content: (refs, extra) => canonicalize({ template: "self/0", category: "preference", aspect: "饮品", value: "绿茶", sources: [...refs, extra], statement: extra }),
    });
    const notEvidence = believe(m, {
      aspect: "饮品",
      value: "绿茶",
      content: (refs) => canonicalize({ template: "self/0", category: "preference", aspect: "饮品", value: "绿茶", sources: [refs[0] as string, "demo:000001.jsonl#L1-L1@00000000"] }),
    });
    expect([free, outside, notEvidence].map((r) => [r.verdict, r.rule])).toEqual([
      ["rejected", "self.json"],
      ["rejected", "self.quote"],
      ["rejected", "self.evidence"],
    ]);
    for (const r of [free, outside, notEvidence]) expect(m.alaya.seed(r.id)).toBeUndefined();
    expect(m.alaya.selfBeliefs()).toEqual([]);
    // The host's stored verdicts are what replay recomputes.
    expect(m.alaya.verdicts().every((v) => v.stored === v.recomputed.verdict)).toBe(true);
  });

  it("a retracted source takes the belief out of the view; a naming seed whose content is self/0 text is never a belief", () => {
    const m = namespace(1);
    const r = believe(m, { aspect: "饮品", value: "绿茶" });
    const lookalike = naming(m, m.alaya.seed(r.id)?.content ?? "");
    expect(m.alaya.seed(lookalike)?.kind).toBe("naming");
    expect(m.alaya.selfBeliefs().map((b) => b.seed_id)).toEqual([r.id]);
    m.retract(r.quotes[0] as number);
    expect(m.alaya.selfBeliefs()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
describe("recall manas (spec 11.6, manas@1)", () => {
  it("AC-2: every adjusted item carries non-empty manas_refs whose citations resolve with resolveCitation; order differs from raw only on them", async () => {
    const { m, tea, short, city, meeting, both, reply, web } = drinks();
    const root = tempRoot();
    mkdirSync(join(root, NS), { recursive: true });
    writeFileSync(join(root, NS, "000001.jsonl"), m.segmentText());
    const alaya = replayNamespace(root, NS);
    const raw = await recall(alaya, { text: "x", limit: 256 }, CTX, { retriever: everything });
    const man = await recall(alaya, { text: "x", limit: 256 }, CTX, { retriever: everything, mode: "manas" });
    expect(new Set(ids(man))).toEqual(new Set(ids(raw)));
    const adjusted = man.items.filter((i) => i.manas_adjusted);
    expect(adjusted.map((i) => i.seed_id)).toEqual([both, reply, web]);
    expect(Object.fromEntries(adjusted.map((i) => [i.seed_id, i.manas_refs?.map((r) => r.seed)]))).toEqual({ [both]: [`${tea}@1`], [reply]: [`${short}@1`], [web]: [`${tea}@1`] });
    for (const i of man.items) {
      expect(i.manas_adjusted).toBe((i.manas_refs?.length ?? 0) > 0);
      for (const r of i.manas_refs ?? []) {
        expect(r.evidence.length).toBeGreaterThan(0);
        for (const c of r.evidence) expect(resolveCitation(root, c).result, c).toBe("ok");
        // manas mode attaches no audit fields.
        expect(Object.keys(r).sort()).toEqual(["evidence", "seed"]);
      }
    }
    // Unadjusted items keep the raw order among themselves; scores 2 (both labels) before 1.
    const rest = (r: RecallResult) => ids(r).filter((x) => !adjusted.some((a) => a.seed_id === x));
    expect(rest(man)).toEqual(rest(raw));
    expect(rest(man)).toEqual(expect.arrayContaining([city, meeting]));
    expect(ids(man).slice(0, 3)).toEqual([both, reply, web]);
    // raw never adjusts anything.
    expect(raw.items.every((i) => !i.manas_adjusted && i.manas_refs === undefined)).toBe(true);
  });

  it("AC-2: the cut to limit comes after the reorder", async () => {
    const { m, both, reply } = drinks();
    const man = await recall(m.alaya, { text: "x", limit: 2 }, CTX, { retriever: everything, mode: "manas" });
    expect(ids(man)).toEqual([both, reply]);
  });

  it("AC-2: a ruleset-0 namespace has no v1 beliefs, so manas returns exactly the raw results", async () => {
    const m = namespace(0);
    believe(m, { aspect: "饮品", value: "绿茶" });
    naming(m, "绿茶是我早上的饮品。");
    naming(m, "我住在北京。");
    const raw = await recall(m.alaya, { text: "x" }, CTX, { retriever: everything });
    const man = await recall(m.alaya, { text: "x" }, CTX, { retriever: everything, mode: "manas" });
    expect(man.items).toEqual(raw.items);
    expect(man.trace).toEqual({ ...raw.trace, mode: "manas" });
  });

  it("AC-2 property: over random namespaces and queries, manas differs from raw only on items with manas_refs, and every ref verifies", async () => {
    const PAIRS: [string, string][] = [["饮品", "绿茶"], ["答复", "简短"], ["城市", "北京"], ["语言", "法语"], ["运动", "跑步"], ["早餐", "豆浆"]];
    const FILLER = ["明天", "开会", "天气", "很好", "记得", "tea", "green"];
    const WORDS = [...PAIRS.flat(), ...FILLER];
    let adjustedSeen = 0;
    for (let seed = 1; seed <= 16; seed++) {
      const rand = prng(seed);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
      const m = namespace(1, seed);
      const beliefs = new Set<string>();
      for (let k = 0; k < 1 + Math.floor(rand() * 4); k++) {
        const [aspect, value] = pick(PAIRS);
        if (beliefs.has(aspect)) continue;
        beliefs.add(aspect);
        believe(m, { aspect, value });
      }
      for (let k = 0; k < 15 + Math.floor(rand() * 20); k++) {
        const text = Array.from({ length: 1 + Math.floor(rand() * 3) }, () => pick(WORDS)).join(rand() < 0.5 ? "" : " ") + "。";
        naming(m, text, rand() < 0.25 ? "web" : "user");
      }
      const before = m.alaya.canonicalExport();
      for (let q = 0; q < 6; q++) {
        const query = { text: `${pick(WORDS)} ${pick(WORDS)}`, limit: 256 };
        const retriever = q % 2 === 0 ? everything : undefined;
        const opts = retriever === undefined ? {} : { retriever };
        const raw = await recall(m.alaya, query, CTX, opts);
        const limit = 1 + Math.floor(rand() * 20);
        for (const mode of ["manas", "audited"] as const) {
          const got = await recall(m.alaya, { ...query, limit }, CTX, { ...opts, mode });
          const adjusted = new Set(got.items.filter((i) => i.manas_adjusted).map((i) => i.seed_id));
          adjustedSeen += adjusted.size;
          const rawById = new Map(raw.items.map((i) => [i.seed_id, i]));
          for (const i of got.items) {
            expect(i.manas_adjusted).toBe((i.manas_refs?.length ?? 0) > 0);
            // Same seed, same fields (AC-4): manas only reorders and attaches.
            expect(seedFields(i)).toEqual(seedFields(rawById.get(i.seed_id) as RecallItem));
            for (const r of i.manas_refs ?? []) {
              expect(r.seed).toMatch(/^b\d+\.c1@1$/);
              for (const c of r.evidence) expect(checkCitation(c, NS, m.entries).result).toBe("ok");
              if (mode === "audited") expect(Array.isArray(r.contradicting)).toBe(true);
            }
          }
          // Removing the adjusted entries leaves a prefix of the raw list with the same entries removed.
          const rawRest = ids(raw).filter((x) => !adjusted.has(x));
          const gotRest = ids(got).filter((x) => !adjusted.has(x));
          expect(gotRest).toEqual(rawRest.slice(0, gotRest.length));
          expect(got.items.length).toBe(Math.min(limit, raw.items.length));
        }
      }
      // AC-4: no recall mode changed the projection.
      expect(m.alaya.canonicalExport()).toBe(before);
    }
    expect(adjustedSeen).toBeGreaterThan(50);
  });
});

// ---------------------------------------------------------------------------
describe("recall audited (spec 11.6, auditedContradicting)", () => {
  /** A perfume of the user's typed counter-message whose host contradiction function flagged the belief. */
  function contradict(m: MemLog, belief: string, text: string): { obs: number; perfume: number } {
    const obs = m.typed(text, "s9");
    const perfume = m.append("perfume", {
      input: { content: text, cites: [obs], suggested_kind: "self" },
      activity: { kind: "turn", session: "s9", sources: [obs], recalled: [], ceiling: m.alaya.perfumeCeiling({ session: "s9", sources: [obs], recalled: [] }) },
      computed: { importance: 700, importance_fn: "fixed@1", contradicts: [belief], contradiction_fn: "contra-fake@1" },
    }).seq;
    return { obs, perfume };
  }

  it("AC-3: every adjusted item's refs carry contradicting; an injected contradicting typed message shows up there", async () => {
    const { m, tea, short, both, reply, web } = drinks();
    const c = contradict(m, tea, "其实我现在不喝绿茶了。");
    const aud = await recall(m.alaya, { text: "x", limit: 256 }, CTX, { retriever: everything, mode: "audited" });
    const man = await recall(m.alaya, { text: "x", limit: 256 }, CTX, { retriever: everything, mode: "manas" });
    // Same order and same adjusted set as manas.
    expect(ids(aud)).toEqual(ids(man));
    const adjusted = aud.items.filter((i) => i.manas_adjusted);
    expect(adjusted.map((i) => i.seed_id)).toEqual([both, reply, web]);
    for (const i of adjusted) for (const r of i.manas_refs ?? []) expect(r).toHaveProperty("contradicting");
    const refsOf = (id: string) => aud.items.find((i) => i.seed_id === id)?.manas_refs ?? [];
    expect(refsOf(both)).toEqual([{ seed: `${tea}@1`, evidence: expect.any(Array) as unknown, contradicting: [{ ref: refOf(m, c.obs), trust: "user" }] }]);
    expect(refsOf(web)[0]?.contradicting).toEqual([{ ref: refOf(m, c.obs), trust: "user" }]);
    // Looked and found none: an empty list with the note.
    expect(refsOf(reply)).toEqual([{ seed: `${short}@1`, evidence: expect.any(Array) as unknown, contradicting: [], contradicting_note: "none_found" }]);
    // Unadjusted items get no manas fields at all.
    for (const i of aud.items.filter((x) => !x.manas_adjusted)) expect(i.manas_refs).toBeUndefined();
  });

  it("AC-3: a retracted perfume or a retracted counter-message no longer counts; a contradiction check labelled contradicts does", async () => {
    const { m, tea, both } = drinks();
    const first = contradict(m, tea, "其实我现在不喝绿茶了。");
    const second = contradict(m, tea, "我改喝红茶了。");
    m.retract(first.perfume);
    const refsOf = async () => (await recall(m.alaya, { text: "x", limit: 256 }, CTX, { retriever: everything, mode: "audited" })).items.find((i) => i.seed_id === both)?.manas_refs?.[0];
    expect((await refsOf())?.contradicting).toEqual([{ ref: refOf(m, second.obs), trust: "user" }]);
    m.retract(second.obs);
    expect(await refsOf()).toMatchObject({ contradicting: [], contradicting_note: "none_found" });
    // A dream update of the belief whose contradiction check says contradicts (rejected or not) counts too.
    const msg = m.typed("我不喜欢绿茶。", "s8");
    const batch = m.alaya.nextBatchId();
    const target = m.alaya.seed(tea);
    // Audited reads the check's label as logged; whether it binds the change only decides the verdict.
    const contra = m.append("check", { check: "contradiction", batch_id: batch, change_id: "c1", subject_commit: "0".repeat(64), quotes: [msg], verifier: VERIFIER, label: "contradicts" }).seq;
    m.dream([{ op: "invalidate", seed_id: tea, base_version: target?.version ?? 1, target_content: target?.content ?? "", evidence: [msg], contradicts: [msg], contradiction: contra }] as never);
    expect((await refsOf())?.contradicting).toEqual([{ ref: refOf(m, msg), trust: "user" }]);
  });
});

// ---------------------------------------------------------------------------
describe("self seeds and naming seeds under manas (AC-4, poisoning)", () => {
  it("AC-4: self seeds are never readable from raw (nor from manas or audited main results)", async () => {
    const { m, tea, short } = drinks();
    for (const mode of ["raw", "manas", "audited"] as const) {
      const r = await recall(m.alaya, { text: "饮品 绿茶 答复 简短", limit: 256 }, CTX, { retriever: everything, mode });
      expect(r.items.every((i) => i.kind === "naming")).toBe(true);
      expect(ids(r)).not.toContain(tea);
      expect(ids(r)).not.toContain(short);
      const err = await recall(m.alaya, { text: "x", kinds: ["self" as never] }, CTX, { mode }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RecallError);
      expect(err).toMatchObject({ code: "bad_query", path: "/kinds/0" });
    }
  });

  it("AC-4: manas and audited never change a naming seed's trust, status or citations, and leave the projection as it was", async () => {
    const { m, web } = drinks();
    const before = m.alaya.canonicalExport();
    const raw = await recall(m.alaya, { text: "x", limit: 256 }, CTX, { retriever: everything });
    for (const mode of ["manas", "audited"] as const) {
      const r = await recall(m.alaya, { text: "x", limit: 256 }, CTX, { retriever: everything, mode });
      const rawById = new Map(raw.items.map((i) => [i.seed_id, i]));
      for (const i of r.items) expect(seedFields(i)).toEqual(seedFields(rawById.get(i.seed_id) as RecallItem));
      // Poisoning: a web page that repeats a belief's labels is moved up, and stays a web hypothesis.
      const w = r.items.find((i) => i.seed_id === web);
      expect(w).toMatchObject({ manas_adjusted: true, trust: "web", status: "hypothesis", realm: "observed" });
      expect(w?.label).toMatch(/^hypothesis: /);
      // Mutating a returned item cannot reach the projection.
      for (const i of r.items) {
        i.citations.length = 0;
        for (const x of i.manas_refs ?? []) x.evidence.length = 0;
      }
    }
    expect(m.alaya.canonicalExport()).toBe(before);
    expect(m.alaya.selfBeliefs().every((b) => b.evidence.length === 2)).toBe(true);
    expect(replayLog(m.entries).canonicalExport()).toBe(before);
  });
});

// ---------------------------------------------------------------------------
describe("manas traces (spec 11.6)", () => {
  function onDisk(m: MemLog): { root: string; writer: LogWriter; alaya: Alaya } {
    const root = tempRoot();
    mkdirSync(join(root, NS), { recursive: true });
    writeFileSync(join(root, NS, "000001.jsonl"), m.segmentText());
    let t = Date.parse("2026-11-21T00:00:00.000Z");
    const writer = LogWriter.open(root, NS, { salt: seededSalt(prng(7)), clock: () => new Date((t += 1000)) });
    return { root, writer, alaya: replayLog(writer.log()) };
  }

  it("records the mode, marks adjusted main candidates and lists each cited belief once as referenced; verify stays clean", async () => {
    const { m, tea, short, both, reply, web } = drinks();
    const { root, writer, alaya } = onDisk(m);
    let t = Date.parse("2026-11-21T00:00:00.000Z");
    const traced = new TracedRecall(writer, { now: () => new Date((t += 1000)) });
    const r = await traced.recall(alaya, "s1", { text: "x", limit: 256 }, {}, { retriever: everything, mode: "audited" });
    const e = r.log.written.at(-1) as LiveEntry & { type: "trace" };
    expect(e.payload.mode).toBe("audited");
    const items = e.payload.items as { seed_id: string; version: number; outcome: string; manas_adjusted?: boolean; role?: string }[];
    expect(items.filter((i) => i.manas_adjusted === true).map((i) => i.seed_id).sort()).toEqual([both, reply, web].sort());
    expect(items.filter((i) => i.role !== undefined)).toEqual([
      { seed_id: tea, version: 1, outcome: "referenced", role: "belief" },
      { seed_id: short, version: 1, outcome: "referenced", role: "belief" },
    ]);
    // The result's trace is the record's items, and main candidates come first in evaluation order.
    expect(r.trace.items).toEqual(items);
    expect(items.slice(0, -2).every((i) => i.outcome === "activated" && i.role === undefined)).toBe(true);
    writer.close();
    const v = verifyLog(root, NS, { extensions: [projectionVerifyExtension] });
    expect(v.findings).toEqual([]);
    expect(v.ok).toBe(true);
  });

  it("a coalesced record keys items by role and drops manas_adjusted", () => {
    const { m, tea, both } = drinks();
    const { writer, alaya } = onDisk(m);
    const c = new TraceCoalescer(writer);
    const v = alaya.seed(both)?.version ?? 1;
    const items = [
      { seed_id: both, version: v, outcome: "activated", manas_adjusted: true },
      { seed_id: tea, version: 1, outcome: "referenced", role: "belief" },
      { seed_id: tea, version: 1, outcome: "referenced", role: "belief" },
    ] as never;
    const ts = "2026-11-21T00:10:00.000Z";
    expect(c.offer(ts, items, 60, Date.parse(ts), alaya)).toEqual({ flush: null, write: false });
    const e = c.drain(alaya, new Date(ts)) as LiveEntry & { type: "trace" };
    expect(e.payload.items).toEqual([
      { seed_id: both, version: v, outcome: "activated", count: 1 },
      { seed_id: tea, version: 1, outcome: "referenced", role: "belief", count: 2 },
    ]);
    writer.close();
  });
});
