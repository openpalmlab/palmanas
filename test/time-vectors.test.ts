// spec/vectors/time.json (spec/README.md section 12). event_time (12.1): et and
// the verify result of one observation, checked through the real writer,
// reader, verify and projection. timeline (12.2-12.4): each vector's history is
// written as a real log (observations with the vector's ts and occurred_at,
// perfumes, contradiction checks, dream records, switches, retracts and
// rollbacks, every verdict recomputed by the projection) and its validity
// segments, erased list, withdrawal and as_of probes are read back through the
// projection and through recall. observed (12.4): recall's observed column
// under as_of. All data is synthetic.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { replayLog, replayNamespace } from "../src/alaya/index.js";
import type { Segment } from "../src/alaya/index.js";
import { payloadCommit, sha256Hex } from "../src/jcs.js";
import { eventTime, LogWriter, verifyLog } from "../src/log/index.js";
import type { ObservationPayload, PayloadByType } from "../src/log/index.js";
import { recall } from "../src/recall/index.js";
import { contradictionSubjectOf } from "../src/rules.js";
import type { Change } from "../src/rules.js";
import { MemLog } from "./fixtures/alaya/memlog.js";
import { forgeAppend, tempRoot } from "./fixtures/log/helpers.js";

interface EventTimeCase {
  name: string;
  ts: string;
  occurred_at: string | null;
  expect: { event_time: string; verify: "ok" | "bad_occurred_at" };
}
type TimelineEvent =
  | { op: "create"; sources: number[] }
  | { op: "reinforce"; version: number; cites: number[] }
  | { op: "update" | "invalidate"; version: number; evidence: number[]; contradicts?: number[]; target_trust: "user" | "web" }
  | { op: "retract"; target: number }
  | { op: "rollback"; version: number };
interface TimelineCase {
  name: string;
  events: TimelineEvent[];
  expect: { withdrawn: boolean; segments: Segment[]; erased: { version: number; from: string; from_ref: number; by_ref: number }[] };
  as_of: { at: string; expect: number | null }[];
}
interface Doc {
  observations: Record<string, { ts: string; occurred_at?: string; trust: "user" | "web" }>;
  event_time: EventTimeCase[];
  timeline: TimelineCase[];
  observed: { seq: number; as_of: string; expect: boolean }[];
}

const doc = JSON.parse(readFileSync(new URL("../spec/vectors/time.json", import.meta.url), "utf8")) as Doc;

describe("spec/vectors/time.json event_time (12.1)", () => {
  it("has the four cases of 12.7", () => {
    expect(doc.event_time.map((c) => c.name)).toEqual(["occurred_at before ts", "no occurred_at", "occurred_at equal to ts", "occurred_at after ts: counts as absent"]);
  });

  for (const c of doc.event_time) {
    it(c.name, () => {
      const occ = c.occurred_at ?? undefined;
      expect(eventTime(c.ts, occ)).toBe(c.expect.event_time);

      // The same observation in a real log: written by the writer when it allows it, else forged behind its back
      // (the writer refuses an occurred_at later than ts, 12.1).
      const root = tempRoot();
      const w = LogWriter.open(root, "demo", { clock: () => new Date(c.ts) });
      w.appendConfig({ verifiers: [], detectors: [], importance_threshold: 500 });
      const payload: ObservationPayload = { channel: "user", input_mode: "typed", session: "s1", message_id: "m1", content: "我喜欢喝茶。", ...(occ === undefined ? {} : { occurred_at: occ }) };
      if (c.expect.verify === "ok") w.appendObservation(payload);
      else forgeAppend(root, "demo", "observation", payload);
      w.close();

      const r = verifyLog(root, "demo");
      const findings = r.findings.map((f) => [f.result, f.seq]);
      expect(findings).toEqual(c.expect.verify === "ok" ? [] : [["bad_occurred_at", 1]]);
      // et through the projection, as replay sees the stored record.
      const o = replayNamespace(root, "demo").liveObservations();
      expect(o.map((x) => [x.seq, x.ts, x.et])).toEqual([[1, c.ts, c.expect.event_time]]);
    });
  }
});

// --- second slice: validity segments (12.2, 12.3) and recall as_of (12.4) ---------------------------------------

const CTX = { ns: "demo", now: "2026-12-08T00:00:00.000Z" };
const content = (seq: number): string => `第${seq}条消息，内容各不相同。`;

/**
 * The vector's observations as seqs 1-8 of a real log: config at seq 0, then each observation with the vector's
 * header ts (the MemLog clock moves on one second per record) and occurred_at; trust user is a typed user message,
 * web a web page.
 */
function observations(): MemLog {
  const m = new MemLog();
  m.advance(Date.parse("2026-03-01T08:59:58.000Z") - Date.parse("2026-11-20T08:00:00.000Z"));
  m.config();
  for (let seq = 1; seq <= 8; seq++) {
    const o = doc.observations[String(seq)];
    if (o === undefined) throw new Error(`no observation ${seq}`);
    const occ = o.occurred_at === undefined ? {} : { occurred_at: o.occurred_at };
    const got = o.trust === "user" ? m.typed(content(seq), `s${seq}`, occ) : m.obs({ channel: "web", session: `s${seq}`, source: `https://example.org/p${seq}`, content: content(seq), ...occ });
    expect(got).toBe(seq);
    expect(m.entries[seq]?.header.ts).toBe(o.ts);
  }
  return m;
}

/** Write a vector's events as log records; every change must take effect as the vector says. Returns the seed id. */
function play(m: MemLog, events: readonly TimelineEvent[]): string {
  let id = "";
  const switches: number[] = [];
  // Every content is the whole text of one cited typed message, so seeds keep the source's trust (deriveNature).
  let text = "";
  for (const e of events) {
    if (e.op === "create") {
      text = content(e.sources.at(-1) as number);
      id = `p${m.perfume(text, e.sources)}`;
      expect(m.alaya.seed(id)?.version).toBe(1);
    } else if (e.op === "reinforce") {
      m.perfume(text, e.cites);
      expect(m.alaya.seed(id)?.version).toBe(e.version);
    } else if (e.op === "update" || e.op === "invalidate") {
      const seed = m.alaya.seed(id);
      if (!seed) throw new Error("no seed");
      expect(seed.nature.trust).toBe(e.target_trust);
      const body = e.op === "update" ? { kind: "naming" as const, content: content((e.contradicts ?? e.evidence)[0] as number), conditions: [] } : {};
      const change = { op: e.op, seed_id: id, base_version: seed.version, target_content: seed.content, ...body, evidence: e.evidence, ...(e.contradicts === undefined ? {} : { contradicts: e.contradicts }) };
      let from = m.nextSeq - 1;
      let contradiction = {};
      const contradicts = e.contradicts;
      if (contradicts !== undefined) {
        // The contradiction check the host writes before the dream record (spec section 5 step 4).
        const batch_id = m.alaya.nextBatchId();
        const subject = contradictionSubjectOf({ ...change, change_id: "c1" } as unknown as Change);
        from = m.append("check", (salt) => ({ check: "contradiction", batch_id, change_id: "c1", subject_commit: payloadCommit(salt, subject), quotes: contradicts, verifier: "relevance-check@1", label: "contradicts" })).seq;
        contradiction = { contradiction: from };
      }
      const d = m.dream([{ ...change, ...contradiction } as unknown as PayloadByType["dream"]["changes"][number]], { from, base_seeds: [id] });
      expect((m.entries[d] as { payload: PayloadByType["dream"] }).payload.changes[0]?.verdict).toBe("accepted");
      switches.push(m.switch(d));
      expect(m.alaya.seed(id)).toMatchObject({ version: e.version, state: e.op === "update" ? "active" : "invalidated" });
    } else if (e.op === "retract") {
      m.retract(e.target);
    } else {
      m.rollback(switches.pop() as number);
      expect(m.alaya.seed(id)?.version).toBe(e.version);
    }
  }
  return id;
}

describe("spec/vectors/time.json timeline (12.2-12.4)", () => {
  it("has the cases of 12.7", () => {
    expect(doc.timeline).toHaveLength(18);
  });

  for (const c of doc.timeline) {
    it(c.name, async () => {
      const m = observations();
      const id = play(m, c.events);
      // The host's timeline view, on the incremental projection and on a fresh replay of the same log.
      const want = { withdrawn: c.expect.withdrawn, segments: c.expect.segments, erased: c.expect.erased };
      expect(m.alaya.timeline(id)).toEqual(want);
      const fresh = replayLog(m.entries);
      expect(fresh.timeline(id)).toEqual(want);
      for (const p of c.as_of) {
        const held = fresh.validAt(p.at).find((v) => v.seed.id === id);
        expect(held?.seed.version ?? null, p.at).toBe(p.expect);
        // recall as_of returns that version (its content), or nothing.
        const r = await recall(fresh, { text: "消息 内容 各不相同", as_of: p.at, limit: 256 }, CTX);
        const item = r.items.find((x) => x.seed_id === id);
        expect(item?.version ?? null, p.at).toBe(p.expect);
        if (item && held) expect(item.content).toBe(held.seed.content);
      }
    });
  }
});

// 12.6 (D5): segments are a read view, not part of the export. The 18 timeline logs above, built the same way by
// test code run on main at 29408bc (before validity segments), gave these export hashes; joined with "," their sha256 is:
const MAIN_TIMELINE_EXPORTS = "465375306447eab3e4d619bb0bc31bab429b865d79d72f5bb895609f6531a658";

describe("timeline logs export as on main (12.6)", () => {
  it("same export hash for every timeline vector's log", () => {
    const hashes = doc.timeline.map((c) => {
      const m = observations();
      play(m, c.events);
      return replayLog(m.entries).exportHash();
    });
    expect(hashes).toHaveLength(18);
    expect(sha256Hex(hashes.join(","))).toBe(MAIN_TIMELINE_EXPORTS);
  });
});

describe("spec/vectors/time.json observed (12.4)", () => {
  it("has the cases of 12.7", () => {
    expect(doc.observed).toHaveLength(4);
  });
  for (const c of doc.observed) {
    it(`observation ${c.seq} as_of ${c.as_of}: ${c.expect ? "returned" : "not returned"}`, async () => {
      const m = observations();
      const r = await recall(m.alaya, { text: content(c.seq), observed: "only", as_of: c.as_of, limit: 256 }, CTX);
      expect(r.observed?.some((o) => o.seq === c.seq)).toBe(c.expect);
      // An item with an occurred_at carries it; without as_of no item does.
      const o = doc.observations[String(c.seq)];
      for (const item of r.observed ?? []) if (item.seq === c.seq) expect(item.occurred_at).toBe(o?.occurred_at);
      const plain = await recall(m.alaya, { text: content(c.seq), observed: "only", limit: 256 }, CTX);
      expect(plain.observed?.every((x) => !("occurred_at" in x))).toBe(true);
    });
  }
});
