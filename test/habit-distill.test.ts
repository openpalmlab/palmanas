// AC-8 (spec/README.md sections 10, 11.6, 11.8): a dream distills a habit/0
// habit from situations that recur and have consequence records; it is
// promoted through route A or B only; with the host's habits switch on it
// appears in the recall `habits` column as cited data with every source
// citation, and with the switch off it is neither evaluated, traced nor
// returned. The main results never depend on the column. Fake dream, fake
// verifier, synthetic data only.
import { afterEach, describe, expect, it } from "vitest";
import { replayLog, toReplayRecord } from "../src/alaya/index.js";
import { FakeDreamBackend, FakeVerifier, habitProposal, requestConfirmation, runDream, submitConfirmation } from "../src/dream/index.js";
import type { DreamInput, DreamReport } from "../src/dream/index.js";
import { HABIT_HEADER, parseHabit } from "../src/habit/index.js";
import { recall, TracedRecall } from "../src/index.js";
import { LogWriter } from "../src/log/index.js";
import type { ConfigPayload, LiveEntry } from "../src/log/index.js";
import { tempRoot } from "./fixtures/log/helpers.js";

const NS = "demo";
const MODEL = "fake-dream@1";
const VERIFIER = "relevance-check@1";
const CTX = { ns: NS, now: "2026-11-26T00:00:00.000Z" };
const writers: LogWriter[] = [];
afterEach(() => {
  for (const w of writers.splice(0)) w.close();
});

/** A scratch namespace; `ruleset: 1` only in tests (spec 11.1: hosts must not write it before S1-S3 are merged). */
function open(ruleset?: number): LogWriter {
  const w = LogWriter.open(tempRoot(), NS);
  writers.push(w);
  w.appendConfig({ verifiers: [VERIFIER], detectors: ["code-match@1"], importance_threshold: 500, ...(ruleset === undefined ? {} : { ruleset }) } as ConfigPayload);
  return w;
}

const typed = (w: LogWriter, content: string, session: string, replyTo?: number) =>
  w.appendObservation({ channel: "user", input_mode: "typed", session, message_id: `m${w.nextSeq}`, content, ...(replyTo === undefined ? {} : { reply_to: replyTo }) }).seq;

/** Three episodes in three sessions: the user asks for a drink, then says how the suggestion went. */
function episodes(w: LogWriter, sessions: readonly string[] = ["s1", "s2", "s3"]): { sits: number[]; cons: number[] } {
  const sits: number[] = [];
  const cons: number[] = [];
  for (const [i, s] of sessions.entries()) {
    sits.push(typed(w, `推荐个饮品吧，第${i + 1}次`, s));
    cons.push(typed(w, `绿茶正合适，谢谢（${i + 1}）`, s));
  }
  return { sits, cons };
}

const refOf = (input: DreamInput, seq: number): string => {
  const r = input.records.find((x) => x.seq === seq);
  if (!r) throw new Error(`seq ${seq} not in the range`);
  return r.ref;
};

/** A fake dream distilling one habit from the episodes; route A when `quotes` is given. */
const distiller = (sits: readonly number[], cons: readonly number[], quotes?: number[]) =>
  new FakeDreamBackend(MODEL, (input) => ({
    proposals: [
      habitProposal({
        trigger: { keyword: "饮品" },
        action: { type: "suggest_item", params: { category: "饮品", item: "绿茶" } },
        episodes: sits.map((s, i) => ({ source: { seq: s, ref: refOf(input, s) }, outcome: "success" as const, consequence: cons[i] as number })),
        ...(quotes === undefined ? {} : { quotes }),
      }),
    ],
  }));

const round = (r: DreamReport) => {
  const x = r.rounds[0];
  if (!x) throw new Error(`no round written: ${r.status}`);
  return x;
};

async function routeA(w: LogWriter, sessions?: readonly string[]) {
  const { sits, cons } = episodes(w, sessions);
  const r = round(await runDream(w, distiller(sits, cons, [sits[0] as number, sits[1] as number]), { verifier: new FakeVerifier(VERIFIER) }));
  return { sits, cons, r, seed: `${r.batch_id}.c1` };
}

describe("AC-8: dream distills a habit/0 habit, promoted by route A or B", () => {
  it("route A: the habit lists every source once, counts outcomes from them, and is a user-trust habit seed", async () => {
    const w = open(1);
    const { sits, cons, r, seed } = await routeA(w);
    expect(r.rejected).toEqual([]);
    expect(r.applied).toEqual(["c1"]);
    const s = replayLog(w.log()).seed(seed);
    expect(s).toMatchObject({ kind: "habit", state: "active", nature: { trust: "user" } });
    const h = parseHabit(s?.content ?? "");
    // One source per situation, in order, each the citation of that observation.
    expect(h.sources).toEqual(sits.map((x) => toReplayRecord(w.log()[x] as LiveEntry).ref));
    expect(h.outcomes).toEqual({ success: 3, failure: 0, unknown: 0 });
    // Evidence: every situation and every consequence record.
    expect(s?.edges).toHaveLength(sits.length + cons.length);
  });

  it("route B: without quotes the habit waits for the user's confirmation, then takes effect", async () => {
    const w = open(1);
    const { sits, cons } = episodes(w);
    const r = round(await runDream(w, distiller(sits, cons)));
    expect(r.pending).toEqual(["c1"]);
    const seed = `${r.batch_id}.c1`;
    expect(replayLog(w.log()).seed(seed)).toBeUndefined();
    const issued = requestConfirmation(w, r.dream, "c1");
    expect(issued.request.display[1]).toBe("种类：习惯");
    const reply = typed(w, issued.code, "s3", issued.request.request);
    expect(submitConfirmation(w, issued.request.request, reply).status).toBe("accepted");
    expect(replayLog(w.log()).seed(seed)).toMatchObject({ kind: "habit", state: "active", nature: { trust: "user" } });
    expect(replayLog(w.log()).habitStrength(seed)).toEqual({ sources: 3, live: 3, stands: true });
  });

  it("habit.repeat (ruleset 1): sources from one session are rejected, before any confirmation; ruleset 0 keeps the v0 rules", async () => {
    const w1 = open(1);
    const { sits, cons } = episodes(w1, ["s1", "s1", "s1"]);
    const r1 = round(await runDream(w1, distiller(sits, cons)));
    expect(r1.rejected).toEqual([{ change_id: "c1", rule: "habit.repeat" }]);
    expect(r1.pending).toEqual([]);
    expect(() => requestConfirmation(w1, r1.dream, "c1")).toThrow();

    const w0 = open();
    const e0 = episodes(w0, ["s1", "s1", "s1"]);
    const r0 = round(await runDream(w0, distiller(e0.sits, e0.cons)));
    expect(r0.pending).toEqual(["c1"]);
  });
});

describe("AC-8: the habits column and the host switch", () => {
  it("switch on: the habit is returned as cited data with all source citations and its strength; trigger off: traced, not returned", async () => {
    const w = open(1);
    const { sits, seed } = await routeA(w);
    const a = replayLog(w.log());
    const on = await recall(a, { text: "推荐个饮品" }, CTX, { habits: true });
    expect(on.habits).toHaveLength(1);
    const h = on.habits?.[0];
    expect(h).toMatchObject({ seed_id: seed, version: 1, strength: { sources: 3, live: 3 } });
    const sources = parseHabit(a.seed(seed)?.content ?? "").sources;
    for (const src of sources) expect(h?.citations).toContain(src);
    expect(sources).toHaveLength(sits.length);
    expect(h?.rendered.split("\n")[0]).toBe(HABIT_HEADER);
    expect(h?.rendered.split("\n").at(-1)).toBe(`来源：${sources.join("，")}`);
    expect(on.trace.items.filter((i) => i.role === "habit")).toEqual([{ seed_id: seed, version: 1, outcome: "activated", role: "habit" }]);

    const miss = await recall(a, { text: "今天天气" }, CTX, { habits: true });
    expect(miss.habits).toEqual([]);
    expect(miss.trace.items.filter((i) => i.role === "habit")).toEqual([{ seed_id: seed, version: 1, outcome: "hit_not_activated", role: "habit" }]);
  });

  it("switch off (the default): no habit is evaluated, traced or returned, and no query argument brings one back", async () => {
    const w = open(1);
    await routeA(w);
    const a = replayLog(w.log());
    for (const opts of [{}, { habits: false }]) {
      const off = await recall(a, { text: "推荐个饮品" }, CTX, opts);
      expect(off.habits).toBeUndefined();
      expect(off.trace.items.some((i) => i.role !== undefined)).toBe(false);
      expect(off.items.some((i) => (i.kind as string) === "habit")).toBe(false);
    }
    await expect(recall(a, { text: "推荐个饮品", kinds: ["habit" as never] }, CTX)).rejects.toMatchObject({ code: "bad_query", path: "/kinds/0" });
    await expect(recall(a, { text: "x" }, CTX, { habits: "yes" as never })).rejects.toMatchObject({ code: "bad_options", path: "/habits" });
  });

  it("TracedRecall: the switch is fixed at construction, refused per call; habit candidates are traced with role habit", async () => {
    const w = open(1);
    const { seed } = await routeA(w);
    const now = () => new Date("2026-11-26T00:00:00.000Z");
    const on = new TracedRecall(w, { now, habits: true });
    const r = await on.recall(replayLog(w.log()), "s9", { text: "推荐个饮品" }, {});
    expect(r.habits?.map((h) => h.seed_id)).toEqual([seed]);
    const rec = r.log.written.at(-1) as LiveEntry & { type: "trace" };
    expect(rec.payload.items).toContainEqual({ seed_id: seed, version: 1, outcome: "activated", role: "habit" });
    await expect(on.recall(replayLog(w.log()), "s9", { text: "推荐个饮品" }, {}, { habits: false })).rejects.toMatchObject({ code: "bad_options", path: "/habits" });

    const off = new TracedRecall(w, { now });
    const r0 = await off.recall(replayLog(w.log()), "s9", { text: "推荐个饮品" }, {});
    expect(r0.habits).toBeUndefined();
    const rec0 = r0.log.written.at(-1) as LiveEntry & { type: "trace" };
    expect(rec0.payload.items.some((i) => i.seed_id === seed)).toBe(false);
    await expect(off.recall(replayLog(w.log()), "s9", { text: "推荐个饮品" }, {}, { habits: true })).rejects.toMatchObject({ code: "bad_options", path: "/habits" });
  });

  it("habits never change the main results: evaluated after them on the rest of the budget, at every budget", async () => {
    const w = open(1);
    const { seed } = await routeA(w);
    // Main candidates with conditions, so they spend budget: perfumes cannot carry conditions, a dream can.
    const n = [typed(w, "我在北京工作，喜欢饮品。", "s4"), typed(w, "北京的饮品店很多。", "s5")];
    const r = round(
      await runDream(w, new FakeDreamBackend(MODEL, () => ({ proposals: n.map((x, i) => ({ op: "create", kind: "naming", content: i === 0 ? "我在北京工作，喜欢饮品。" : "北京的饮品店很多。", conditions: [{ all: [{ keyword: "北京" }, { keyword: "饮品" }] }], evidence: [x] })) }))),
    );
    expect(r.applied).toEqual(["c1", "c2"]);
    const a = replayLog(w.log());
    let starved = false;
    for (let budget = 1; budget <= 64; budget++) {
      const off = await recall(a, { text: "北京 推荐饮品" }, CTX, { budget });
      const on = await recall(a, { text: "北京 推荐饮品" }, CTX, { budget, habits: true });
      expect(on.items).toEqual(off.items);
      expect(on.trace.items.slice(0, off.trace.items.length)).toEqual(off.trace.items);
      expect(on.trace.counts).toEqual(off.trace.counts);
      const h = on.trace.items.find((i) => i.role === "habit");
      expect(h?.seed_id).toBe(seed);
      if (h?.outcome === "budget_exhausted" && off.items.length > 0) starved = true;
    }
    // Some budget lets main results through and leaves nothing for the habit: main results come first.
    expect(starved).toBe(true);
  });
});
