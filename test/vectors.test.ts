import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { canonicalize, CanonicalizationError, citationSha8, headerHash, payloadCommit, sha256Hex } from "../src/jcs.js";
import type { Json } from "../src/jcs.js";
import {
  checkBatchIds,
  checkConfirmation,
  checkPurgeId,
  checkRetractTarget,
  dreamCeiling,
  evaluateChange,
  perfumeCeiling,
  perfumeTakesEffect,
  PURGEABLE,
  verifyCascade,
} from "../src/rules.js";
import type { Activity, Change, ConfigRecord, LogEntry, Observation, PromotionContext, RangeRecord, Trust } from "../src/rules.js";

const read = (p: string): unknown => JSON.parse(readFileSync(new URL(`../spec/vectors/${p}`, import.meta.url), "utf8"));

type Obj = Record<string, Json>;
interface JcsCase { name: string; input_json: string; canonical?: string; error?: boolean }
interface RecordVector { line: number; header: Obj; salt: string; payload: Obj; canonical_payload: string; canonical_header: string }
interface CitationVector { citation: string; verify: string; purged_lines?: number[] }
interface TamperVector { name: string; replace: Record<string, Obj>; verify: string; line: number }
interface RecordsDoc {
  ns: string;
  segment: string;
  trace_request: Obj;
  records: RecordVector[];
  stored_lines: Obj[];
  citations: CitationVector[];
  tampered: TamperVector[];
}

const jcs = read("jcs.json") as { cases: JcsCase[] };
const doc = read("records.json") as RecordsDoc;

describe("JCS vectors", () => {
  it.each(jcs.cases)("$name", (c) => {
    const value = JSON.parse(c.input_json) as Json;
    if (c.error) {
      expect(() => canonicalize(value)).toThrow(CanonicalizationError);
      return;
    }
    expect(canonicalize(value)).toBe(c.canonical);
  });

  it("rejects non-finite numbers", () => {
    expect(() => canonicalize(Number.NaN)).toThrow(CanonicalizationError);
    expect(() => canonicalize([Infinity])).toThrow(CanonicalizationError);
  });
});

describe("record vectors", () => {
  it.each(doc.records)("line $line: canonical payload, payload_commit, canonical header, hash", (r) => {
    expect(canonicalize(r.payload)).toBe(r.canonical_payload);
    expect(payloadCommit(r.salt, r.payload)).toBe(r.header.payload_commit);
    const { hash, ...rest } = r.header;
    expect(canonicalize(rest)).toBe(r.canonical_header);
    expect(headerHash(r.header)).toBe(hash);
  });

  it("covers all nine record types", () => {
    expect(new Set(doc.records.map((r) => r.header.type)).size).toBe(9);
  });

  it("forms one chain: seq = line - 1, prev links, ts non-decreasing", () => {
    doc.records.forEach((r, i) => {
      expect(r.header.seq).toBe(i);
      expect(r.line).toBe(i + 1);
      expect(r.header.prev).toBe(i === 0 ? null : doc.records[i - 1]?.header.hash);
      if (i > 0) expect(String(r.header.ts) >= String(doc.records[i - 1]?.header.ts)).toBe(true);
    });
  });

  it("trace query_digest is salted with the trace record's own salt", () => {
    const trace = doc.records.find((r) => r.header.type === "trace");
    if (!trace) throw new Error("no trace vector");
    expect(trace.payload.query_digest).toBe(payloadCommit(trace.salt, doc.trace_request));
    expect(trace.payload.query_digest).not.toBe(sha256Hex(canonicalize(doc.trace_request)));
  });
});

/** Reference whole-log verify (spec/README.md sections 2 and 6), enough for the vectors. */
function verifyLog(lines: Obj[]): { result: string; line?: number } {
  let prev: Json = null;
  for (const [i, line] of lines.entries()) {
    const header = line.header as Obj;
    const n = i + 1;
    if (headerHash(header) !== header.hash || header.prev !== prev || header.seq !== i) return { result: "chain_broken", line: n };
    prev = header.hash as Json;
    if ("purged" in line) {
      const by = Number((line.purged as Obj).by);
      const purge = lines[by];
      const named =
        purge !== undefined && !("purged" in purge) && (purge.header as Obj).type === "purge" && by > i
          ? [...(((purge.payload as Obj).targets as number[] | undefined) ?? []), ...((purge.payload as Obj).cascade as number[])]
          : [];
      if (!named.includes(i) || !PURGEABLE.has(String(header.type))) return { result: "unauthorized_tombstone", line: n };
    } else if (payloadCommit(line.salt as string, line.payload as Json) !== header.payload_commit) {
      return { result: "payload_mismatch", line: n };
    }
  }
  for (const line of lines) {
    if ("purged" in line || (line.header as Obj).type !== "purge") continue;
    const p = line.payload as Obj;
    for (const s of [...((p.targets as number[] | undefined) ?? []), ...(p.cascade as number[])]) {
      const t = lines[s];
      if (t !== undefined && !("purged" in t)) return { result: "incomplete_purge", line: s + 1 };
    }
  }
  return { result: "ok" };
}

describe("whole-log verify", () => {
  it("accepts the stored segment, including its authorized tombstone", () => {
    expect(verifyLog(doc.stored_lines)).toEqual({ result: "ok" });
  });

  it.each(doc.tampered)("$name -> $verify", (t) => {
    const lines = doc.stored_lines.map((l, i) => t.replace[String(i + 1)] ?? l);
    expect(verifyLog(lines)).toEqual({ result: t.verify, line: t.line });
  });
});

/** Reference citation verify over the stored segment. */
function verifyCitation(citation: string): { result: string; purged: number[] } {
  const m = /^([a-z0-9][a-z0-9-]{0,62}):([0-9]{6}\.jsonl)#L([1-9][0-9]*)-L([1-9][0-9]*)@([0-9a-f]{8})$/.exec(citation);
  if (!m) return { result: "bad_citation", purged: [] };
  const [, ns, segment, a, b, sha8] = m;
  const start = Number(a);
  const end = Number(b);
  if (start > end) return { result: "bad_citation", purged: [] };
  if (ns !== doc.ns || segment !== doc.segment || end > doc.stored_lines.length) return { result: "not_found", purged: [] };
  const lines = doc.stored_lines.slice(start - 1, end);
  const commits = lines.map((l) => (l.header as Obj).payload_commit as string);
  if (citationSha8(commits) !== sha8) return { result: "mismatch", purged: [] };
  const purged = lines.flatMap((l, i) => ("purged" in l ? [start + i] : []));
  return { result: purged.length > 0 ? "purged" : "ok", purged };
}

describe("citation vectors", () => {
  it.each(doc.citations)("$citation -> $verify", (c) => {
    const r = verifyCitation(c.citation);
    expect(r.result).toBe(c.verify);
    expect(r.purged).toEqual(c.purged_lines ?? []);
  });

  it("range sha8 is sha256 of payload_commits joined with LF", () => {
    const commits = doc.records.slice(0, 3).map((r) => r.header.payload_commit as string);
    expect(citationSha8(commits)).toBe(sha256Hex(commits.join("\n")).slice(0, 8));
  });
});

/** Replay context as the host saw it just before seq: everything is computed from the log prefix. */
function contextBefore(seq: number): PromotionContext {
  const prefix = doc.records.filter((r) => (r.header.seq as number) < seq);
  const of = (t: string) => prefix.filter((r) => r.header.type === t);
  return {
    observations: Object.fromEntries(of("observation").map((r) => [String(r.header.seq), r.payload as unknown as Observation])),
    retracted: of("retract").map((r) => r.payload.target as number),
    purged: of("purge").flatMap((r) => [...((r.payload.targets as number[] | undefined) ?? []), ...(r.payload.cascade as number[])]),
    seeds: {},
    checks: Object.fromEntries(of("check").map((r) => [String(r.header.seq), { salt: r.salt, payload: r.payload }])),
    configs: of("config").map((r) => ({ seq: r.header.seq as number, payload: r.payload }) as unknown as ConfigRecord),
  };
}

function recordAt(seq: number): RecordVector {
  const r = doc.records[seq];
  if (!r) throw new Error(`no record ${seq}`);
  return r;
}

describe("the example log obeys every rule", () => {
  it("starts with a config record", () => {
    expect(recordAt(0).header.type).toBe("config");
  });

  it("perfume: logged ceiling equals the one recomputed at write time, and it passes the importance threshold", () => {
    const perfumes = doc.records.filter((x) => x.header.type === "perfume");
    expect(perfumes.length).toBeGreaterThan(0);
    for (const r of perfumes) {
      const seq = r.header.seq as number;
      const ctx = contextBefore(seq);
      const activity = r.payload.activity as unknown as Activity & { ceiling: Trust };
      expect(perfumeCeiling(ctx, seq, activity, {})).toBe(activity.ceiling);
      expect(perfumeTakesEffect(ctx.configs, seq, (r.payload.computed as Obj).importance as number)).toBe(true);
    }
  });

  it("dream: host-assigned ids, logged ceiling and every stored verdict recompute", () => {
    const dreams = doc.records.filter((x) => x.header.type === "dream");
    expect(dreams.length).toBeGreaterThan(0);
    dreams.forEach((r, i) => {
      const seq = r.header.seq as number;
      const p = r.payload as unknown as {
        batch_id: string;
        model: string;
        ceiling: Trust;
        range: { from_seq: number; to_seq: number };
        changes: (Change & { verdict: string; rule?: string })[];
      };
      expect(checkBatchIds(i + 1, p)).toEqual({ ok: true });
      const ctx = contextBefore(seq);
      const range: RangeRecord[] = doc.records
        .filter((x) => (x.header.seq as number) >= p.range.from_seq && (x.header.seq as number) <= p.range.to_seq)
        .map((x) => {
          const rr: RangeRecord = { seq: x.header.seq as number, type: x.header.type as string };
          if (x.header.type === "check") rr.check = x.payload.check as string;
          if (x.header.type === "perfume") {
            const input = x.payload.input as Obj;
            rr.perfume = { content: input.content as string, cites: input.cites as number[], ceiling: (x.payload.activity as Obj).ceiling as Trust };
          }
          return rr;
        });
      expect(dreamCeiling(ctx, range, [])).toBe(p.ceiling);
      const batch = { batch_id: p.batch_id, model: p.model, ceiling: p.ceiling, seq };
      for (const c of p.changes) {
        const got = evaluateChange(ctx, batch, c);
        expect({ verdict: got.verdict, rule: got.rule }).toEqual({ verdict: c.verdict, rule: c.rule });
      }
    });
  });

  it("confirmation: the stored verdict label matches the deterministic code check", () => {
    const verdicts = doc.records.filter((x) => x.payload.check === "confirm_verdict");
    expect(verdicts.length).toBeGreaterThan(0);
    for (const r of verdicts) {
      const seq = r.header.seq as number;
      const ctx = contextBefore(seq + 1);
      const req = ctx.checks[String(r.payload.request)]?.payload as Obj;
      const dream = recordAt(req.dream as number);
      const change = (dream.payload.changes as unknown as Change[]).find((c) => c.change_id === req.change_id) as Change;
      const batch = { batch_id: dream.payload.batch_id as string, model: dream.payload.model as string, ceiling: dream.payload.ceiling as Trust, seq: req.dream as number };
      const got = checkConfirmation(ctx, batch, change, seq);
      expect(got.ok ? "confirm" : got.rule === "confirm.code" ? "deny" : got.rule).toBe(r.payload.label);
    }
  });

  it("purge: host-assigned id, and the stored cascade contains the recomputed cause closure", () => {
    const purges = doc.records.filter((x) => x.header.type === "purge" && x.payload.part === 0);
    expect(purges.length).toBeGreaterThan(0);
    purges.forEach((r, i) => {
      expect(checkPurgeId(i + 1, r.payload.purge_id as string)).toBe(true);
      const seq = r.header.seq as number;
      // verify runs on the stored segment, where the purged records are tombstones
      const log: LogEntry[] = doc.stored_lines.map((l) => {
        const h = l.header as Obj;
        return "purged" in l
          ? { seq: h.seq as number, type: h.type as string, tombstone: true, payload: {} }
          : { seq: h.seq as number, type: h.type as string, payload: l.payload as Obj };
      });
      const prefix = log.filter((e) => e.seq < seq);
      expect(prefix.some((e) => e.tombstone)).toBe(true);
      expect(verifyCascade(prefix, r.payload.targets as number[], r.payload.cascade as number[])).toBe("ok");
    });
  });

  it("retract: every target is an observation or a perfume", () => {
    const all = doc.records.map((x) => ({ seq: x.header.seq as number, type: x.header.type as string }));
    const retracts = doc.records.filter((x) => x.header.type === "retract");
    expect(retracts.length).toBeGreaterThan(0);
    for (const r of retracts) expect(checkRetractTarget(all, r.payload.target as number, r.header.seq as number)).toBe("ok");
  });
});
