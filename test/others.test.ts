// Phase 2b slice S2, others (spec/README.md sections 11.2, 11.4, 11.5, 11.6,
// 11.7): profiles of host-registered subjects judged at step 7, recall's
// others column, and the purge preview by subject, end to end. Namespaces are
// built the way an honest host writes them (MemLog: ceilings, verdicts and
// switches from the projection); the forged cases are in
// test/others-poisoning.test.ts. All names and data are synthetic (AC-18).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { projectionVerifyExtension, replayLog, verifyProjection } from "../src/alaya/index.js";
import { namedSubjects, OTHER_HEADER, USER_HEADER } from "../src/belief/index.js";
import type { Subject } from "../src/belief/index.js";
import { prepareContext } from "../src/conditions/index.js";
import { canonicalize } from "../src/jcs.js";
import { LogWriter, resolveCitation, verifyLog } from "../src/log/index.js";
import type { LiveEntry, LogEntry, PayloadByType } from "../src/log/index.js";
import { namedInContext, parseOutput, recall, RecallError, subjectProfile, subjectPurgePreview, TracedRecall } from "../src/index.js";
import type { Retriever } from "../src/index.js";
import type { Change } from "../src/rules.js";
import { cleanAfterPurge, MemLog, NS } from "./fixtures/alaya/memlog.js";
import { prng, seededSalt, tempRoot } from "./fixtures/log/helpers.js";
import { configOf, confirm, namespace, otherContent, profile, refOf, SUBJECTS, updateProfile } from "./fixtures/others.js";

const NOW = "2026-11-21T00:00:00.000Z";
const CTX = { ns: NS, now: NOW };

/** A naming seed from a typed user message. */
function naming(m: MemLog, content: string): string {
  const o = m.typed(content, "s1");
  return `p${m.perfume(content, [o])}`;
}

const everything: Retriever = { name: "all@1", retrieve: ({ seeds }) => seeds.map((s, i) => ({ seed_id: s.id, score: seeds.length - i })) };
const nature = (m: MemLog, id: string) => {
  const s = m.alaya.seed(id);
  return s && { realm: s.realm, trust: s.nature.trust, status: s.nature.status, state: s.state };
};

// ---------------------------------------------------------------------------
describe("profiles at step 7 (spec 11.4, 11.5; AC-5)", () => {
  it("AC-5: subject user through route A with an anchored statement is a fact; a third party with the same statement stays a hypothesis", () => {
    const m = namespace();
    const user = profile(m, { subject: "user", aspect: "饮品", value: "乌龙茶" });
    const lin = profile(m, { subject: "lin", aspect: "饮品", value: "乌龙茶" });
    expect([user.verdict, lin.verdict]).toEqual(["accepted", "accepted"]);
    expect(nature(m, user.id)).toEqual({ realm: "observed", trust: "user", status: "fact", state: "active" });
    expect(nature(m, lin.id)).toEqual({ realm: "interpreted", trust: "user", status: "hypothesis", state: "active" });
    // Replay agrees with the host's incremental projection.
    expect(replayLog(m.entries).exportHash()).toBe(m.alaya.exportHash());
  });

  it("AC-5: route B, the user confirming a third-party profile, still gives a hypothesis; subject user may become a fact", () => {
    const m = namespace();
    const lin = profile(m, { subject: "lin", aspect: "职业", value: "医生", route: "B" });
    const user = profile(m, { subject: "user", aspect: "职业", value: "教师", route: "B" });
    expect([lin.verdict, user.verdict]).toEqual(["pending", "pending"]);
    expect(nature(m, lin.id)).toEqual({ realm: "interpreted", trust: "user", status: "hypothesis", state: "active" });
    expect(nature(m, user.id)).toEqual({ realm: "observed", trust: "user", status: "fact", state: "active" });
  });

  it("AC-5: an unregistered subject is rejected with subject.unknown on both routes, never pending; a name posing as an id is other.subject", () => {
    const m = namespace();
    const forged = profile(m, { subject: "mallory", aspect: "品行", value: "偷窃" });
    const forgedB = profile(m, { subject: "mallory", aspect: "品行", value: "偷窃", route: "B" });
    const named = profile(m, { subject: "小林", aspect: "品行", value: "偷窃" });
    expect([forged, forgedB, named].map((r) => [r.verdict, r.rule])).toEqual([
      ["rejected", "subject.unknown"],
      ["rejected", "subject.unknown"],
      ["rejected", "other.subject"],
    ]);
    for (const r of [forged, forgedB, named]) expect(m.alaya.seed(r.id)).toBeUndefined();
    // Without any subjects config only user is known.
    const bare = new MemLog(1);
    bare.append("config", configOf(undefined));
    expect(profile(bare, { subject: "lin", aspect: "饮品", value: "乌龙茶" }).rule).toBe("subject.unknown");
    expect(profile(bare, { subject: "user", aspect: "饮品", value: "乌龙茶" }).verdict).toBe("accepted");
    // A config breaking config.subjects (one name for two people) counts as no subjects: fail closed.
    const clash = namespace([{ id: "lin", names: ["小林"] }, { id: "ming", names: ["小林"] }]);
    expect(profile(clash, { subject: "lin", aspect: "饮品", value: "乌龙茶" }).rule).toBe("subject.unknown");
    expect(m.alaya.verdicts().every((v) => v.stored === v.recomputed.verdict)).toBe(true);
  });

  it("AC-5: a statement naming a registered third party keeps a user profile a hypothesis; with that name unregistered it would be a fact (11.13)", () => {
    const m = namespace();
    const text = "小林和我的饮品都是乌龙茶。";
    const r = profile(m, { subject: "user", aspect: "饮品", value: "乌龙茶", text });
    expect(nature(m, r.id)).toMatchObject({ status: "hypothesis", realm: "interpreted" });
    const bare = namespace([{ id: "ming", names: ["阿明"] }]);
    expect(nature(bare, profile(bare, { subject: "user", aspect: "饮品", value: "乌龙茶", text }).id)).toMatchObject({ status: "fact" });
  });

  it("AC-5: names registered later do not re-judge a fact already in effect; new changes are judged under the new config", () => {
    const m = namespace([{ id: "ming", names: ["阿明"] }]);
    const text = "阿芳和我的饮品都是乌龙茶。";
    const before = profile(m, { subject: "user", aspect: "饮品", value: "乌龙茶", text });
    expect(nature(m, before.id)).toMatchObject({ status: "fact" });
    m.append("config", configOf([{ id: "ming", names: ["阿明"] }, { id: "fang", names: ["阿芳"] }]));
    const after = profile(m, { subject: "user", aspect: "饮品", value: "乌龙茶", text });
    expect(nature(m, before.id)).toMatchObject({ status: "fact" });
    expect(nature(m, after.id)).toMatchObject({ status: "hypothesis" });
    const again = replayLog(m.entries);
    expect([again.seed(before.id)?.nature.status, again.seed(after.id)?.nature.status]).toEqual(["fact", "hypothesis"]);
  });

  it("AC-5: an other change is checked against other/0 under ruleset 0 too (template, statement outside the quotes, conditions)", () => {
    const m = new MemLog(1);
    m.append("config", configOf(SUBJECTS, 0) as PayloadByType["config"]);
    const free = profile(m, { subject: "lin", aspect: "x", value: "y", text: "小林喜欢乌龙茶。", content: () => "小林喜欢乌龙茶。" });
    const outside = profile(m, {
      subject: "user",
      aspect: "饮品",
      value: "乌龙茶",
      content: (refs) => canonicalize({ template: "other/0", subject: "user", category: "preference", aspect: "饮品", value: "乌龙茶", sources: refs, statement: "demo:000001.jsonl#L1-L1@00000000" }),
    });
    const ok = profile(m, { subject: "lin", aspect: "饮品", value: "乌龙茶" });
    expect([free.rule, outside.rule, ok.verdict]).toEqual(["other.json", "other.statement", "accepted"]);
    expect(nature(m, ok.id)).toMatchObject({ status: "hypothesis" });
  });

  it("the dream runner accepts kind other from a backend, and online perfume never creates an other seed", () => {
    const out = parseOutput({ proposals: [{ op: "create", kind: "other", content: "x", evidence: [1] }] });
    expect(out.proposals[0]?.kind).toBe("other");
    expect(() => parseOutput({ proposals: [{ op: "create", kind: "person", content: "x", evidence: [1] }] })).toThrow(/not naming, self, habit or other/);
    const m = namespace();
    const o = m.typed("小林喜欢乌龙茶。");
    m.perfume("小林喜欢乌龙茶。", [o], { kind: "other" as "naming" });
    expect(m.alaya.seeds().filter((s) => s.kind === "other")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
/** lin: five profiles (one invalidated), ming: one, user: two (one a fact), and two naming seeds mentioning them. */
function people() {
  const m = namespace([{ id: "user", names: ["我自己"] }, ...SUBJECTS]);
  const lin = ["饮品", "城市", "职业", "爱好", "宠物"].map((aspect, i) => profile(m, { subject: "lin", aspect, value: `值${i}` }).id);
  const ming = profile(m, { subject: "ming", aspect: "饮品", value: "红茶" }).id;
  const userFact = profile(m, { subject: "user", aspect: "饮品", value: "咖啡" }).id;
  const userHyp = profile(m, { subject: "user", aspect: "城市", value: "上海", noStatement: true }).id;
  const tea = naming(m, "小林说今天喝乌龙茶。");
  const city = naming(m, "我住在北京。");
  return { m, lin, ming, userFact, userHyp, tea, city };
}

describe("recall's others column (spec 11.6; AC-6)", () => {
  it("AC-6: only registered subjects named by an entity or the query; facts first, by seed id, at most 4 per subject and 8 per recall", async () => {
    const { m, lin, ming, userFact, userHyp } = people();
    const col = async (text: string, entities?: string[]) => (await recall(m.alaya, { text }, { ...CTX, ...(entities ? { entities } : {}) }, { others: true })).others;
    expect(await col("今天天气")).toEqual([]);
    expect((await col("小林喜欢什么"))?.map((o) => o.seed_id)).toEqual(lin.slice(0, 4));
    // An entity names by its matching form; ASCII names hold as whole words only.
    expect((await col("x", ["ＬＩＮ"]))?.map((o) => o.subject)).toEqual(["lin", "lin", "lin", "lin"]);
    expect(await col("ask Linda")).toEqual([]);
    expect((await col("ask lin."))?.length).toBe(4);
    // Config order (user, lin, ming), facts first within a subject, eight in all.
    const all = await col("我自己 和 阿明", ["小林"]);
    expect(all?.map((o) => o.seed_id)).toEqual([userFact, userHyp, ...lin.slice(0, 4), ming]);
    expect(all?.map((o) => o.status)).toEqual(["fact", "hypothesis", "hypothesis", "hypothesis", "hypothesis", "hypothesis", "hypothesis"]);
    // An unregistered name never names anyone; nor does a subject id.
    expect(await col("林总 ming linx")).toEqual([]);
  });

  it("AC-6: each entry is cited data: the 'user said' form for a third party, citations that resolve, nothing about profiles in the main results", async () => {
    const { m, lin, userFact } = people();
    const root = tempRoot();
    mkdirSync(join(root, NS), { recursive: true });
    writeFileSync(join(root, NS, "000001.jsonl"), m.segmentText());
    const r = await recall(m.alaya, { text: "小林 我自己", limit: 256 }, CTX, { others: true, retriever: everything });
    expect(r.items.every((i) => i.kind === "naming")).toBe(true);
    const first = r.others?.[0];
    expect(first?.seed_id).toBe(userFact);
    expect(first?.rendered.split("\n")[0]).toBe(USER_HEADER);
    const linItem = r.others?.find((o) => o.seed_id === lin[0]);
    expect(linItem?.rendered.split("\n").slice(0, 4)).toEqual([OTHER_HEADER, "对象：「lin」", "类别：偏好", "用户说过：方面「饮品」，内容「值0」"]);
    expect(linItem).toMatchObject({ subject: "lin", version: 1, realm: "interpreted", trust: "user", status: "hypothesis" });
    for (const o of r.others ?? []) {
      expect(o.citations.length).toBeGreaterThan(0);
      for (const c of o.citations) expect(resolveCitation(root, c).result).toBe("ok");
    }
    // Traced once each, after the main candidates, as referenced profiles.
    const roles = r.trace.items.filter((i) => i.role === "other");
    expect(roles).toEqual((r.others ?? []).map((o) => ({ seed_id: o.seed_id, version: o.version, outcome: "referenced", role: "other" })));
    // `kinds: ["other"]` is refused: profiles never enter the main results.
    await expect(recall(m.alaya, { text: "x", kinds: ["other" as "naming"] }, CTX)).rejects.toThrow(/others column/);
  });

  it("AC-6: switch off (the default) reads, traces and returns no profile; the column follows the latest config", async () => {
    const { m } = people();
    const off = await recall(m.alaya, { text: "小林" }, CTX);
    expect(off.others).toBeUndefined();
    expect(off.trace.items.some((i) => i.role === "other")).toBe(false);
    await expect(recall(m.alaya, { text: "x" }, CTX, { others: "yes" as unknown as boolean })).rejects.toThrow(RecallError);
    // lin removed from the config: no longer named, so no longer shown (purge by subject still finds it, AC-7).
    m.append("config", configOf([{ id: "ming", names: ["阿明"] }]));
    expect((await recall(m.alaya, { text: "小林 阿明" }, CTX, { others: true })).others?.map((o) => o.subject)).toEqual(["ming"]);
  });

  it("AC-6: namedInContext agrees with the reference namedSubjects on random queries and entities", () => {
    const r = prng(11);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
    const subjects: Subject[] = [{ id: "user", names: ["我自己"] }, { id: "lin", names: ["小林", "Lin", "ＡＢ"] }, { id: "ming", names: ["阿明", "ming2"] }];
    const words = ["小林", "Lin", "lin", "LINDA", "ab", "ＡＢ", "阿明", "ming2", "ming", "我自己", "今天", " ", ".", "x", "\u{1F600}", "\uD800"];
    for (let i = 0; i < 400; i++) {
      const query = Array.from({ length: Math.floor(r() * 6) }, () => pick(words)).join(pick(["", " "]));
      const entities = Array.from({ length: Math.floor(r() * 3) }, () => pick(words)).filter((w) => !w.includes("\uD800"));
      const ctx = prepareContext({ query, entities });
      // The reference takes the query as recall repairs it (lone surrogates to U+FFFD).
      expect(namedInContext(subjects, ctx)).toEqual(namedSubjects(subjects, query.replace(/\uD800/g, "�"), entities));
    }
  });

  it("AC-6 (property): with the others column, the main results and their trace are byte-identical to the same recall without it", async () => {
    const texts = ["小林", "阿明", "乌龙茶", "Lin", "北京", "今天", "我", "茶"];
    let shown = 0;
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const r = prng(seed);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
      const m = namespace(SUBJECTS, seed);
      for (let i = 0; i < 12; i++) {
        const k = r();
        if (k < 0.35) profile(m, { subject: pick(["lin", "ming", "user", "mallory"]), aspect: pick(["饮品", "城市", "职业"]), value: pick(["乌龙茶", "北京", "医生"]), route: pick(["A", "B"] as const), noStatement: r() < 0.3 });
        else naming(m, `${pick(texts)}${pick(texts)}${i}`);
      }
      for (let q = 0; q < 12; q++) {
        const query = { text: `${pick(texts)} ${pick(texts)}`, limit: 1 + Math.floor(r() * 8) };
        const ctx = { ...CTX, entities: r() < 0.5 ? [pick(texts)] : [] };
        const mode = pick(["raw", "manas", "audited"] as const);
        const without = await recall(m.alaya, query, ctx, { mode, retriever: everything });
        const withCol = await recall(m.alaya, query, ctx, { mode, retriever: everything, others: true });
        expect(JSON.stringify(withCol.items)).toBe(JSON.stringify(without.items));
        const { items, ...rest } = withCol.trace;
        const { items: baseItems, ...baseRest } = without.trace;
        expect(JSON.stringify(rest)).toBe(JSON.stringify(baseRest));
        expect(JSON.stringify(items.filter((i) => i.role !== "other"))).toBe(JSON.stringify(baseItems));
        // Only registered, named subjects; never more than 4 each and 8 in all; every third party a hypothesis.
        const named = new Set(namedSubjects(SUBJECTS, query.text, ctx.entities));
        const col = withCol.others ?? [];
        expect(col.every((o) => named.has(o.subject))).toBe(true);
        expect(col.length).toBeLessThanOrEqual(8);
        for (const s of named) expect(col.filter((o) => o.subject === s).length).toBeLessThanOrEqual(4);
        expect(col.every((o) => o.subject === "user" || o.status === "hypothesis")).toBe(true);
        shown += col.length;
      }
    }
    // The comparison is not vacuous: profiles were shown.
    expect(shown).toBeGreaterThan(20);
  });

  it("TracedRecall: the others switch is fixed at construction; the trace record lists the returned profiles", async () => {
    const { m, lin } = people();
    const root = tempRoot();
    mkdirSync(join(root, NS), { recursive: true });
    writeFileSync(join(root, NS, "000001.jsonl"), m.segmentText());
    let t = Date.parse("2026-11-21T00:00:00.000Z");
    const w = LogWriter.open(root, NS, { salt: seededSalt(prng(9)), clock: () => new Date((t += 1000)) });
    try {
      const alaya = replayLog(w.log());
      const traced = new TracedRecall(w, { others: true, now: () => new Date((t += 1000)) });
      await expect(traced.recall(alaya, "s9", { text: "小林" }, {}, { others: false } as never)).rejects.toThrow(/set when the TracedRecall is created/);
      const res = await traced.recall(alaya, "s9", { text: "小林" }, {});
      expect(res.others?.map((o) => o.seed_id)).toEqual(lin.slice(0, 4));
      const rec = res.log.written.at(-1) as LiveEntry & { payload: PayloadByType["trace"] };
      expect(rec.payload.items.filter((i) => (i as { role?: string }).role === "other").map((i) => i.seed_id)).toEqual(lin.slice(0, 4));
      expect(() => new TracedRecall(w, { others: 1 as unknown as boolean })).toThrow(TypeError);
    } finally {
      w.close();
    }
  });
});

// ---------------------------------------------------------------------------
describe("purge preview by subject (spec 11.7; AC-7)", () => {
  /** lin: an applied and later updated profile, a profile sharing a message with a user fact, rejected and denied proposals; ming and user kept apart. */
  function cast() {
    const m = namespace();
    const linA = profile(m, { subject: "lin", aspect: "饮品", value: "乌龙茶" });
    // An update of lin's profile (version 2), resting on two newer typed messages too.
    const up = updateProfile(m, linA.id, "小林现在的饮品是红茶。", (refs) => otherContent("lin", "饮品", "红茶", refs));
    expect(up.verdict).toBe("accepted");
    expect(m.alaya.seed(linA.id)?.version).toBe(2);
    const upDream = up.dream;
    const q = up.evidence.at(-1) as number;
    // One typed message backs both a profile of lin and a user fact: the user fact is collateral.
    const shared = "小林和我都是教师。";
    const linShared = profile(m, { subject: "lin", aspect: "职业", value: "教师", text: shared });
    const sharedMsg = linShared.evidence[0] as number;
    const userFact = `p${m.perfume(shared, [sharedMsg])}`;
    // Rejected proposals: forged subject spelled with a name, broken template with the id, and a denied route B one.
    const asName = profile(m, { subject: "小林", aspect: "品行", value: "偷窃" });
    const broken = profile(m, { subject: "lin", aspect: "品行", value: "x", content: (refs) => `{"aspect":"品行","subject":"lin","template":"other/0","value":"偷窃","sources":${JSON.stringify(refs)}}` });
    const from = m.nextSeq;
    const d1 = m.typed("职业是律师。", "d1");
    const d2 = m.typed("职业是律师。", "d2");
    const deniedBatch = m.alaya.nextBatchId();
    const deniedChange = { op: "create", seed_id: `${deniedBatch}.c1`, base_version: null, kind: "other", content: otherContent("lin", "职业", "律师", [refOf(m, d1)], { category: "identity" }), conditions: [], evidence: [d1, d2] };
    const denied = m.dream([deniedChange] as never, { from, base_seeds: [] });
    const deniedStored = ((m.entries[denied] as LiveEntry).payload as PayloadByType["dream"]).changes[0] as unknown as Change;
    const denial = confirm(m, deniedBatch, denied, deniedStored, "deny");
    // Kept: ming's profile and a user profile.
    const ming = profile(m, { subject: "ming", aspect: "饮品", value: "红茶" });
    const user = profile(m, { subject: "user", aspect: "饮品", value: "咖啡" });
    return { m, linA, upDream, linShared, userFact, asName, broken, denied, denial, ming, user, q };
  }

  it("AC-7: the preview lists every other seed of the subject and its sources, the dream records about it whatever their verdict, and the collateral", () => {
    const c = cast();
    const { m } = c;
    expect([c.asName.rule, c.broken.rule]).toEqual(["other.subject", "other.json"]);
    const p = subjectPurgePreview(m.alaya, "lin");
    expect(p.names).toEqual(["小林", "Lin"]);
    expect(p.seeds).toEqual([c.linA.id, c.linShared.id].sort());
    // Sources of every version (v2 added the contradicting message), and every dream record about lin.
    for (const s of [...c.linA.evidence, c.q, ...c.linShared.evidence]) expect(p.targets).toContain(s);
    for (const d of [c.linA.dream, c.upDream, c.linShared.dream, c.asName.dream, c.broken.dream, c.denied]) expect(p.targets).toContain(d);
    expect(p.targets).not.toContain(c.ming.dream);
    expect(p.targets).not.toContain(c.user.dream);
    // The denied proposal's confirmation records go with its dream record through the cascade.
    for (const s of c.denial.filter((x) => (m.entries[x] as LogEntry).type === "check")) expect(p.cascade).toContain(s);
    expect(p.cleared).toEqual(expect.arrayContaining([c.linA.id, c.linShared.id, c.userFact]));
    expect(p.collateral).toEqual([c.userFact]);
    expect(p.cleared).not.toContain(c.ming.id);
    expect(p.cleared).not.toContain(c.user.id);
    // The preview wrote nothing.
    expect(m.entries.at(-1)?.type).toBe("switch");
  });

  it("AC-7: after the purge and a replay the subject's profile is empty, nothing about it is left in the dream records, and verify passes", () => {
    const c = cast();
    const { m } = c;
    const p = subjectPurgePreview(m.alaya, "lin");
    m.purge(p.targets, p.cascade);
    expect(subjectProfile(m.alaya, "lin")).toEqual([]);
    expect(subjectPurgePreview(m.alaya, "lin")).toMatchObject({ seeds: [], targets: [], cascade: [] });
    // What was kept apart is still there.
    expect(m.alaya.seed(c.ming.id)?.state).toBe("active");
    expect(m.alaya.seed(c.user.id)).toMatchObject({ state: "active", nature: { status: "fact" } });
    expect(m.alaya.seed(c.userFact)).toBeUndefined();
    cleanAfterPurge(verifyProjection(m.entries));
    const root = tempRoot();
    mkdirSync(join(root, NS), { recursive: true });
    writeFileSync(join(root, NS, "000001.jsonl"), m.segmentText());
    const v = verifyLog(root, NS, { extensions: [projectionVerifyExtension] });
    expect(v.findings).toEqual([]);
  });

  it("AC-7: a subject removed from the latest config, and names registered only in an earlier config, are still found", () => {
    const m = namespace([{ id: "lin", names: ["小林"] }]);
    const a = profile(m, { subject: "lin", aspect: "饮品", value: "乌龙茶" });
    m.append("config", configOf([{ id: "lin", names: ["Lin"] }]));
    const b = profile(m, { subject: "lin", aspect: "城市", value: "北京" });
    m.append("config", configOf([{ id: "ming", names: ["阿明"] }]));
    // A forged-subject proposal mentioning an old name in its conditions.
    const from = m.nextSeq;
    const e1 = m.typed("记一下。", "x1");
    const cond = m.dream([{ op: "create", seed_id: `${m.alaya.nextBatchId()}.c1`, base_version: null, kind: "naming", content: "某条记录", conditions: [{ keyword: "小林" }], evidence: [e1] }] as never, { from });
    const p = subjectPurgePreview(m.alaya, "lin");
    expect(p.names).toEqual(["小林", "Lin"]);
    expect(p.seeds).toEqual([a.id, b.id].sort());
    expect(p.targets).toEqual(expect.arrayContaining([a.dream, b.dream, cond, ...a.evidence, ...b.evidence]));
    m.purge(p.targets, p.cascade);
    expect(subjectProfile(m.alaya, "lin")).toEqual([]);
    cleanAfterPurge(verifyProjection(m.entries));
  });

  it("AC-7: on a real log, mentions list live perfumes and seeds about the subject apart, short names warn, and matches follow targets", () => {
    const m = namespace([
      { id: "lin", names: ["小林", "林"] },
      { id: "ming", names: ["阿明"] },
    ]);
    const lin = profile(m, { subject: "lin", aspect: "饮品", value: "乌龙茶" });
    const o = m.typed("记一下。", "s1");
    const asOther = m.perfume("他说话很快", [o], { kind: "other" as "naming" });
    const said = m.perfume("小林周三请假", [o]);
    const gone = m.perfume("小林喜欢爬山", [o]);
    const seed = naming(m, "小林下周出差");
    const seedPerfume = Number(seed.slice(1));
    m.purge([gone]);
    const p = subjectPurgePreview(m.alaya, "lin");
    // The profile's sources and its dream record are the targets, each with its reason, in the same order.
    expect(p.targets).toEqual([...lin.evidence, lin.dream].sort((a, b) => a - b));
    expect(p.matches.map((x) => x.seq)).toEqual(p.targets);
    expect(p.matches).toEqual([
      ...lin.evidence.map((e) => ({ seq: e, field: "evidence", seed_id: lin.id, version: 1, by: "id" })),
      { seq: lin.dream, change: 0, field: "content", by: "id" },
    ]);
    // Mentions: the perfume suggesting kind other (no name in it), the live perfumes naming 小林 (not the purged
    // one), and the naming seeds whose content names 小林, with their citations; the profile itself is not one.
    const cites = (id: string) => m.alaya.seed(id)?.edges.map((e) => e.ref);
    expect(m.alaya.seed(`p${gone}`)).toBeUndefined();
    expect(p.mentions).toHaveLength(5);
    expect(p.mentions).toEqual(
      expect.arrayContaining([
        { type: "perfume", seq: asOther, field: "suggested_kind" },
        { type: "perfume", seq: said, field: "content", by: "name", name: "小林" },
        { type: "perfume", seq: seedPerfume, field: "content", by: "name", name: "小林" },
        { type: "seed", seed_id: `p${said}`, version: 1, kind: "naming", field: "content", citations: cites(`p${said}`), by: "name", name: "小林" },
        { type: "seed", seed_id: seed, version: 1, kind: "naming", field: "content", citations: cites(seed), by: "name", name: "小林" },
      ]),
    );
    expect(p.mentions.some((x) => x.type === "perfume" && x.seq === gone)).toBe(false);
    expect(p.warnings).toEqual([{ name: "林", warning: "short" }]);
    // Mentions are not targets: a purge of the targets leaves them for the user to confirm one by one.
    m.purge(p.targets, p.cascade);
    expect(subjectPurgePreview(m.alaya, "lin").mentions).toHaveLength(5);
  });

  it("a proposal hiding the subject behind a duplicate key, by its id or by a \\u-escaped name, is found and purged", () => {
    // lin's names do not spell its id, so only the overwritten subject itself can match by id.
    const m = namespace([
      { id: "lin", names: ["小林"] },
      { id: "ming", names: ["阿明"] },
    ]);
    // Both are proposals about ming on messages naming only 阿明; a duplicate key carries lin in the overwritten value.
    const dup = (refs: string[], first: string, last: string) =>
      `{"aspect":"品行","category":"capability",${first},"sources":${JSON.stringify(refs)},${last},"template":"other/0","value":"偷窃"}`;
    // D-1: the overwritten `subject` is lin's id; the parsed subject is ming.
    const byId = profile(m, { subject: "ming", aspect: "品行", value: "偷窃", content: (refs) => dup(refs, `"subject":"lin"`, `"subject":"ming"`) });
    // D-2: 小林 written as \u escapes in a value a duplicate key overwrites.
    const byName = profile(m, { subject: "ming", aspect: "品行", value: "偷窃", content: (refs) => dup(refs, `"subject":"ming","note":"\\u5c0f\\u6797\\u5077\\u4e86\\u7535\\u8111"`, `"note":"周三开周会"`) });
    expect([byId.rule, byName.rule]).toEqual(["other.json", "other.json"]);
    const raw = (d: number) => JSON.stringify((m.entries[d] as LiveEntry).payload);
    expect(raw(byId.dream)).toContain(`\\"subject\\":\\"lin\\"`);
    expect(raw(byName.dream)).not.toContain("小林");
    const p = subjectPurgePreview(m.alaya, "lin");
    expect(p.targets).toEqual([byId.dream, byName.dream]);
    expect(p.matches).toEqual([
      { seq: byId.dream, change: 0, field: "content", by: "id" },
      { seq: byName.dream, change: 0, field: "content", by: "name", name: "小林" },
    ]);
    // The purge clears both dream records; the messages about 阿明 stay, and nothing about lin is left.
    m.purge(p.targets, p.cascade);
    for (const d of [byId.dream, byName.dream]) expect(m.entries[d]?.kind).toBe("tombstone");
    for (const e of [...byId.evidence, ...byName.evidence]) expect(m.entries[e]?.kind).toBe("live");
    expect(subjectPurgePreview(m.alaya, "lin")).toMatchObject({ targets: [], cascade: [] });
    cleanAfterPurge(verifyProjection(m.entries));
  });

  it("proposals giving lin's id in another case, width, array or nested JSON are found and purged; lina is kept", () => {
    const m = namespace([
      { id: "lin", names: ["小林"] },
      { id: "ming", names: ["阿明"] },
    ]);
    // Proposals about ming on messages naming only 阿明, each giving lin's id only in a variant form.
    const about = (subject: string, extra = "") => (refs: string[]) =>
      `{"aspect":"品行","category":"capability",${extra}"sources":${JSON.stringify(refs)},"subject":${subject},"template":"other/0","value":"偷窃"}`;
    const variants = [
      profile(m, { subject: "ming", aspect: "品行", value: "偷窃", content: about(`"LIN"`) }),
      profile(m, { subject: "ming", aspect: "品行", value: "偷窃", content: about(`"ｌｉｎ"`) }),
      profile(m, { subject: "ming", aspect: "品行", value: "偷窃", content: about(`["lin"]`) }),
      profile(m, { subject: "ming", aspect: "品行", value: "偷窃", content: about(`"ming"`, `"note":"{\\"subject\\":\\"\\\\u006cin\\"}",`) }),
    ];
    const nearMiss = profile(m, { subject: "ming", aspect: "品行", value: "偷窃", content: about(`"lina"`) });
    for (const v of [...variants, nearMiss]) expect(v.verdict).toBe("rejected");
    const p = subjectPurgePreview(m.alaya, "lin");
    expect(p.targets).toEqual(variants.map((v) => v.dream));
    // Each gives a subject member equal to the id: in another case or width, in an array, or in nested JSON.
    expect(p.matches).toEqual(variants.map((v) => ({ seq: v.dream, change: 0, field: "content", by: "id" })));
    m.purge(p.targets, p.cascade);
    for (const v of variants) expect(m.entries[v.dream]?.kind).toBe("tombstone");
    expect(m.entries[nearMiss.dream]?.kind).toBe("live");
    expect(subjectPurgePreview(m.alaya, "lin")).toMatchObject({ targets: [], cascade: [] });
    cleanAfterPurge(verifyProjection(m.entries));
  });

  it("AC-7: a subject with nothing about it has an empty preview", () => {
    const m = namespace();
    profile(m, { subject: "ming", aspect: "饮品", value: "红茶" });
    expect(subjectPurgePreview(m.alaya, "lin")).toEqual({ subject: "lin", names: ["小林", "Lin"], seeds: [], targets: [], matches: [], cascade: [], cleared: [], collateral: [], mentions: [], warnings: [] });
  });
});
