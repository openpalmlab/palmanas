// In-memory logs for the projection tests. Records are built with the log
// layer's own record builder and every line is checked with the strict reader
// and the schema, so a MemLog holds only lines a reader accepts. Salts and ts
// are deterministic. All data is synthetic.
import { Ajv2020 } from "ajv/dist/2020.js";
import { readdirSync, readFileSync } from "node:fs";
import { Alaya, replayLog, toReplayRecord } from "../../../src/alaya/index.js";
import type { ProjectionReport, Seed } from "../../../src/alaya/index.js";
import { expect } from "vitest";
import type { Json } from "../../../src/jcs.js";
import { canonicalize, payloadCommit } from "../../../src/jcs.js";
import { planPurgeParts } from "../../../src/log/index.js";
import type { LiveEntry, LogEntry, PayloadByType, PurgeRequest, RecordType } from "../../../src/log/index.js";
import { buildRecord, parseLine, serializeLine, toEntry } from "../../../src/log/line.js";
import { prng, seededSalt } from "../log/helpers.js";

export const NS = "demo";
const SEGMENT = "000001.jsonl";

/** A namespace log held in memory, with the host's incremental projection kept next to it. */
export class MemLog {
  readonly entries: LogEntry[] = [];
  alaya = new Alaya();
  private readonly gen: () => string;
  private queued: string;
  private t = Date.parse("2026-11-20T08:00:00.000Z");

  constructor(seed = 1) {
    this.gen = seededSalt(prng(seed));
    this.queued = this.gen();
  }

  get nextSeq(): number {
    return this.entries.length;
  }

  /** Move the clock on: the next record's ts is `ms` (plus the usual second) later. */
  advance(ms: number): void {
    this.t += ms;
  }

  /** The salt the next record will get (to bind commits that depend on it). */
  get nextSalt(): string {
    return this.queued;
  }

  append<T extends RecordType>(type: T, payload: PayloadByType[T] | ((salt: string) => PayloadByType[T])): LiveEntry {
    const salt = this.queued;
    this.queued = this.gen();
    const prev = this.entries.at(-1)?.header ?? null;
    const body = typeof payload === "function" ? payload(salt) : payload;
    this.t += 1000;
    const rec = buildRecord({ ns: NS, seq: this.entries.length, ts: new Date(this.t).toISOString(), type, prev: prev?.hash ?? null, salt, payload: body });
    const parsed = parseLine(Buffer.from(serializeLine(rec as unknown as { [k: string]: Json }).slice(0, -1), "utf8"));
    if (!parsed.ok) throw new Error(`invalid ${type} record: ${parsed.reason}`);
    const e = toEntry(parsed.value, { segment: SEGMENT, line: this.entries.length + 1 }) as LiveEntry;
    this.entries.push(e);
    this.alaya.apply(toReplayRecord(e));
    return e;
  }

  config(threshold = 500, verifiers = ["relevance-check@1"]): number {
    return this.append("config", { verifiers, detectors: ["code-match@1"], importance_threshold: threshold }).seq;
  }

  typed(content: string, session = "s1", extra: Partial<PayloadByType["observation"]> = {}): number {
    return this.append("observation", { channel: "user", input_mode: "typed", session, message_id: `m${this.nextSeq}`, content, ...extra }).seq;
  }

  obs(payload: PayloadByType["observation"]): number {
    return this.append("observation", payload).seq;
  }

  /** A perfume with the ceiling the host computes from the reported context. */
  perfume(content: string, cites: number[], opts: { kind?: "naming" | "self" | "habit"; importance?: number; ceiling?: PayloadByType["perfume"]["activity"]["ceiling"]; sources?: number[] } = {}): number {
    const sources = opts.sources ?? cites;
    const ceiling = opts.ceiling ?? this.alaya.perfumeCeiling({ session: "s1", sources, recalled: [] });
    return this.append("perfume", {
      input: { content, cites, suggested_kind: opts.kind ?? "naming" },
      activity: { kind: "turn", session: "s1", sources, recalled: [], ceiling },
      computed: { importance: opts.importance ?? 700, importance_fn: "fixed@1" },
    }).seq;
  }

  retract(target: number): number {
    return this.append("retract", { target, reason: "incorrect", requested_by: "user" }).seq;
  }

  /** A dream record with host-assigned ids, the host's ceiling over [from, to], and the verdicts the projection computes. */
  dream(changes: Omit<PayloadByType["dream"]["changes"][number], "change_id" | "verdict" | "rule">[], opts: { from?: number; ceiling?: PayloadByType["dream"]["ceiling"]; model?: string; base_seeds?: string[] } = {}): number {
    const batch_id = this.alaya.nextBatchId();
    const from = opts.from ?? 0;
    const to = this.nextSeq - 1;
    const ceiling = opts.ceiling ?? this.alaya.dreamCeiling(from, to, opts.base_seeds);
    const withIds = changes.map((c, i) => ({ ...c, change_id: `c${i + 1}` }));
    const model = opts.model ?? "fake-model@1";
    const results = this.alaya.judgeDream({ batch_id, model, ceiling, changes: withIds });
    const out = withIds.map((c, i) => {
      const r = results[i] ?? { verdict: "rejected" as const };
      return r.rule === undefined ? { ...c, verdict: r.verdict } : { ...c, verdict: r.verdict, rule: r.rule };
    });
    const base = opts.base_seeds === undefined ? {} : { base_seeds: opts.base_seeds };
    return this.append("dream", { batch_id, base_switch: null, range: { from_seq: from, to_seq: to }, model, ceiling, changes: out, ...base }).seq;
  }

  /** The switch the host writes for a dream record, from the projection's plan. */
  switch(dream: number, confirmations: { change_id: string; verdict: number }[] = []): number {
    const plan = this.alaya.planSwitch(dream, confirmations);
    const listed = confirmations.filter((c) => plan.applied.includes(c.change_id));
    return this.append("switch", { op: "switch", target: dream, applied: plan.applied, voided: plan.voided, ...(listed.length > 0 ? { confirmations: listed } : {}) }).seq;
  }

  rollback(sw: number): number {
    const plan = this.alaya.planRollback(sw);
    return this.append("switch", { op: "rollback", target: sw, applied: plan.applied, voided: plan.voided }).seq;
  }

  /** Purge chain plus tombstones, as the writer does; the cascade defaults to the projection's closure. Then the host replays. */
  purge(targets: number[], cascade?: number[]): { cascade: number[]; seeds: string[] } {
    const preview = this.alaya.purgePreview(targets);
    if ("error" in preview) throw new Error(preview.error);
    const req: PurgeRequest = { targets, cascade: cascade ?? preview.cascade, reason: "user_request", requested_by: "user" };
    const parts = planPurgeParts(`pg${this.entries.filter((e) => e.kind === "live" && e.type === "purge" && e.payload.part === 0).length + 1}`, req);
    const heads = parts.map((p) => this.append("purge", p).seq);
    for (const s of [...req.targets, ...req.cascade]) {
      const e = this.entries[s] as LogEntry;
      this.entries[s] = { kind: "tombstone", type: e.type, seq: e.seq, header: e.header, purgedBy: heads[0] as number, segment: e.segment, line: e.line };
    }
    this.alaya = replayLog(this.entries);
    return { cascade: req.cascade, seeds: preview.seeds };
  }

  /** A relevance check bound to a proposal, written by the host before the dream record. */
  relevance(batch_id: string, change_id: string, proposal: Json, quotes: number[], label: "relevant" | "not_relevant" = "relevant", verifier = "relevance-check@1"): number {
    return this.append("check", (salt) => ({ check: "relevance", batch_id, change_id, proposal_commit: payloadCommit(salt, proposal), quotes, verifier, label })).seq;
  }

  /** Stored lines, one per entry, as a segment file would hold them. */
  segmentText(): string {
    return this.entries.map((e) => serializeLine((e.kind === "tombstone" ? { header: e.header, purged: { by: e.purgedBy } } : { header: e.header, salt: e.salt, payload: e.payload }) as unknown as { [k: string]: Json })).join("");
  }
}

const specDir = new URL("../../../spec/", import.meta.url);
const ajv = new Ajv2020({ strict: true, allErrors: true });
for (const f of readdirSync(specDir).filter((n) => n.endsWith(".schema.json")).sort()) {
  ajv.addSchema(JSON.parse(readFileSync(new URL(f, specDir), "utf8")) as object, f);
}

/** Schema errors of an exported seed against spec/seed.schema.json, or null. */
export function seedSchemaError(seed: Seed): string | null {
  const v = ajv.getSchema("seed.schema.json");
  if (!v) throw new Error("seed schema not loaded");
  return v(seed) === true ? null : JSON.stringify(v.errors);
}

/**
 * A habit/0 content (spec/README.md section 10) for a dream change in this log:
 * its sources cite the evidence (as the seed's cause edges will), its trigger
 * is the seed's only condition, and every source counts as one success.
 */
export function habitOf(m: MemLog, evidence: readonly number[], trigger: Json = { keyword: "饮品" }, item = "绿茶"): { content: string; conditions: Json[] } {
  const sources = evidence.slice(0, 128).map((s) => toReplayRecord(m.entries[s] as LogEntry).ref);
  const habit = {
    template: "habit/0",
    trigger,
    action: { type: "suggest_item", params: { category: "饮品", item } },
    outcomes: { success: sources.length, failure: 0, unknown: 0 },
    sources,
  };
  return { content: canonicalize(habit), conditions: [trigger] };
}

/** verifyProjection evaluated everything and found nothing. */
export const CLEAN = { findings: [], ceilings: [], notEvaluated: [] };

/**
 * After a correct purge: nothing found, and the only checks skipped are
 * verdicts whose inputs were purged since (spec section 5: purges never turn
 * historical verdicts into mismatches), and switch or rollback entries a purge
 * may explain (a rollback listing a seed the purge cleared). Returns how many
 * were skipped.
 */
export function cleanAfterPurge(r: ProjectionReport): number {
  expect(r.findings).toEqual([]);
  expect(r.ceilings).toEqual([]);
  for (const n of r.notEvaluated) {
    // Only the rules a purge can change (spec section 2): never rejected, confirm.missing, conditions.invalid or switch.*.
    if (n.check === "switch") expect(n.reason).toMatch(/^(rollback\.skip|base_version|create\.exists|evidence\.invalid|confirm(\.[a-z]+)?): .*; a purge in the log may have changed what the host saw, so it is not judged$/);
    else expect(n).toMatchObject({ check: "verdict", reason: expect.stringMatching(/was purged/) });
  }
  return r.notEvaluated.length;
}
