// Projection-dependent verify results (spec section 2), plugged into the log
// layer through its VerifyExtension point:
// - verdict_mismatch: a dream change's verdict recomputed over the log prefix
//   before the dream record differs from the stored one (section 5). A change
//   whose inputs were purged since is not comparable and is skipped: purges
//   never turn historical verdicts into mismatches.
// - cascade_mismatch: after a complete purge chain, a live record still
//   points at the purged set (section 6; reference rule cascadeCheck);
// - cascade_unverifiable: a live record whose closure the reference check
//   cannot decide (an ambiguous reinforcement after a purged rewrite), with
//   the records named, so an ambiguous purge never reads as plain ok.
// - ceiling_too_high: a logged trust ceiling exceeds the lowest trust over the
//   inputs still resolvable (section 2);
// - bad_switch_change: a switch or rollback lists a change the rules do not let
//   take effect, which no purge in the log explains (section 7). One a purge
//   may explain is listed in notEvaluated instead. Like the ceilings, judged on
//   the log as it is once every tombstone is written.
// Whatever could not be checked is listed in notEvaluated with its reason; an
// empty findings list means "checked and clean" only when notEvaluated is
// empty too.
import type { Finding, LogEntry, ProjectionVerifyResult, VerifyExtension } from "../log/index.js";
import { cascadeCheckChains, mergePurgeChain } from "../rules.js";
import type { LogEntry as RuleEntry, PurgePart } from "../rules.js";
import { replayLog, toReplayRecord } from "./log.js";
import { ProjectionError, replay } from "./projection.js";
import type { Alaya } from "./projection.js";

export type ProjectionResult = ProjectionVerifyResult;

export interface ProjectionFinding extends Finding<ProjectionVerifyResult> {
  result: Exclude<ProjectionVerifyResult, "ceiling_too_high">;
}

export interface CeilingFinding {
  result: "ceiling_too_high";
  segment: string;
  line: number;
  seq: number;
  detail: string;
}

/** A check verifyProjection could not run, and why. */
export interface NotEvaluated {
  check: "projection" | "verdict" | "ceiling" | "cascade" | "switch";
  /** The record concerned, when there is one. */
  seq?: number;
  reason: string;
}

export interface ProjectionReport {
  findings: ProjectionFinding[];
  ceilings: CeilingFinding[];
  /** Checks that were skipped. Empty when everything was evaluated. */
  notEvaluated: NotEvaluated[];
}

/** Every projection-dependent finding for a log read in seq order. */
export function verifyProjection(entries: readonly LogEntry[]): ProjectionReport {
  const notEvaluated: NotEvaluated[] = [];
  // Unreadable lines leave gaps; the log layer reports them, and nothing here
  // can be replayed past them.
  if (entries.some((e, i) => e.seq !== i)) {
    notEvaluated.push({ check: "projection", reason: "the log has unreadable lines; no projection check was run" });
    return { findings: [], ceilings: [], notEvaluated };
  }
  const at = (seq: number) => entries[seq] as LogEntry;
  const findings: ProjectionFinding[] = [];
  let ceilings: CeilingFinding[] = [];

  // Purge chains, complete or not, and the records complete chains name that
  // are still live (a crash while writing tombstones).
  const chains = new Map<string, { seq: number; parts: PurgePart[] }>();
  for (const e of entries) {
    if (e.kind !== "live" || e.type !== "purge") continue;
    const c = chains.get(e.payload.purge_id) ?? { seq: e.seq, parts: [] };
    c.parts.push(e.payload as unknown as PurgePart);
    chains.set(e.payload.purge_id, c);
  }
  const log: RuleEntry[] = entries.map((e) => (e.kind === "tombstone" ? { seq: e.seq, type: e.type, payload: {}, tombstone: true } : { seq: e.seq, type: e.type, payload: e.payload as unknown as RuleEntry["payload"] }));
  const offenders = new Map<number, string>();
  const undecided = new Map<number, string>();
  // Complete chains first. A named record still live should be a tombstone
  // (the log layer reports incomplete_purge). The union of such records over
  // every complete chain is passed to every chain's check as the tombstones
  // they should be, so records that depend on them (a trace on a seed a
  // still-live perfume produced, say) are judged as usual, and an earlier,
  // finished purge does not see them as live records pointing at it. The
  // still-live records themselves are left out of every chain's results and
  // named in notEvaluated, beside any finding, never in place of one.
  const complete: { id: string; seq: number; targets: number[]; cascade: number[]; stillLive: number[] }[] = [];
  for (const [id, { seq, parts }] of chains) {
    const chain = mergePurgeChain(parts);
    if ("error" in chain) {
      notEvaluated.push({ check: "cascade", seq, reason: `purge chain ${id} is incomplete (incomplete_purge); its closure is checked once it is complete` });
      continue;
    }
    const stillLive = [...chain.targets, ...chain.cascade].filter((q) => entries[q]?.kind === "live").sort((a, b) => a - b);
    complete.push({ id, seq, ...chain, stillLive });
  }
  const stillLive = new Set(complete.flatMap((c) => c.stillLive));

  // Verdicts and ceilings need the projection. A log replay refuses (a
  // tombstone on a type that cannot be purged) leaves them unchecked; say so.
  let alaya: Alaya | undefined;
  try {
    alaya = replayLog(entries, { audit: true });
  } catch (e) {
    if (!(e instanceof ProjectionError)) throw e;
    notEvaluated.push({ check: "verdict", seq: e.seq, reason: `replay refused the log: ${e.message}` });
    notEvaluated.push({ check: "ceiling", seq: e.seq, reason: `replay refused the log: ${e.message}` });
  }
  if (alaya) {
    for (const v of alaya.verdicts()) {
      if (v.unverifiable) {
        const why =
          v.unverifiableReason === "input_purged"
            ? "one of its inputs was purged since"
            : "an earlier perfume or dream was purged, so the target seed's state at the dream record cannot be rebuilt";
        notEvaluated.push({ check: "verdict", seq: v.seq, reason: `change ${v.change_id}: ${why}; its verdict cannot be recomputed as it was written` });
        continue;
      }
      if (v.stored === v.recomputed.verdict) continue;
      const e = at(v.seq);
      const rule = v.recomputed.rule ? ` (${v.recomputed.rule})` : "";
      findings.push({ result: "verdict_mismatch", segment: e.segment, line: e.line, seq: e.seq, detail: `change ${v.change_id}: stored ${v.stored}, recomputed ${v.recomputed.verdict}${rule}` });
    }
    // Ceilings are judged on the log as it is once every tombstone is written:
    // a half-written purge would otherwise make a record that depends on a
    // cleared one look like an input the ceiling should have counted. Verdicts
    // stay on the log as it is, so an unfinished purge never hides a
    // verdict_mismatch.
    let audit: Alaya = alaya;
    if (stillLive.size > 0) {
      // Their own ceilings are judged as tombstones, that is, not at all: say so per record.
      for (const q of [...stillLive].sort((a, b) => a - b)) {
        const t = at(q).type;
        if (t === "perfume" || t === "dream") {
          notEvaluated.push({ check: "ceiling", seq: q, reason: `a complete purge names this ${t} but it is still live (incomplete_purge); its own ceiling is not judged` });
        }
      }
      try {
        audit = replay(
          entries.map((e) => toReplayRecord(e)).map((r) => (stillLive.has(r.seq) ? { seq: r.seq, type: r.type, ts: r.ts, tombstone: true, payload: {}, ref: r.ref } : r)),
          { audit: true },
        );
      } catch (e) {
        if (!(e instanceof ProjectionError)) throw e;
        notEvaluated.push({ check: "ceiling", seq: e.seq, reason: `replay with the unfinished purges' records as tombstones refused the log: ${e.message}` });
      }
    }
    ceilings = (audit === alaya && stillLive.size > 0 ? [] : audit.ceilingExcess).map((c): CeilingFinding => {
      const e = at(c.seq);
      return { result: "ceiling_too_high", segment: e.segment, line: e.line, seq: c.seq, detail: `logged ceiling ${c.logged} is above ${c.bound}, the lowest trust of the resolvable inputs` };
    });
    // Switch and rollback entries the rules do not let take effect (spec section 7), judged like the ceilings on
    // the log as it is once every tombstone is written: a half-written purge would otherwise leave a mix of cleared
    // and live records no host ever saw.
    if (audit === alaya && stillLive.size > 0) {
      notEvaluated.push({ check: "switch", reason: "replay with the unfinished purges' records as tombstones refused the log; switch and rollback entries are not judged" });
    } else {
      for (const a of audit.anomalies) {
        if (a.switch === undefined) continue;
        if (a.switch === "after_purge") {
          notEvaluated.push({ check: "switch", seq: a.seq, reason: `${a.rule}: ${a.detail}; a purge in the log may have changed what the host saw, so it is not judged` });
          continue;
        }
        const e = at(a.seq);
        findings.push({ result: "bad_switch_change", segment: e.segment, line: e.line, seq: a.seq, detail: `${a.rule}: ${a.detail}` });
      }
    }
  }

  // Cascade closure reads only the log, so it runs even when replay refused.
  // Per chain, the reference check gives proven offenders and the records
  // whose closure it cannot decide. A record proven to offend against any
  // chain is a cascade_mismatch; the undecided rest are cascade_unverifiable,
  // so an ambiguous purge is never reported as plain ok.
  const asPurged = stillLive.size === 0 ? log : log.map((e): RuleEntry => (stillLive.has(e.seq) ? { seq: e.seq, type: e.type, payload: {}, tombstone: true } : e));
  for (const c of complete) {
    if (c.stillLive.length > 0) {
      notEvaluated.push({
        check: "cascade",
        seq: c.seq,
        reason: `purge ${c.id} names records that are still live (incomplete_purge): ${c.stillLive.join(", ")}; they are not judged against any purge, and every purge's closure is checked as if they were tombstones`,
      });
    }
  }
  // One lineage replay for every chain (cascadeCheckChains): each record is named after the first chain that reports it.
  const first = cascadeCheckChains(asPurged, complete);
  const idOf = (i: number) => (complete[i] as (typeof complete)[number]).id;
  for (const [q, i] of first.offenders) if (!stillLive.has(q)) offenders.set(q, idOf(i));
  for (const [q, i] of first.unverifiable) if (!stillLive.has(q)) undecided.set(q, idOf(i));
  for (const [s, id] of [...offenders].sort((a, b) => a[0] - b[0])) {
    const e = at(s);
    findings.push({ result: "cascade_mismatch", segment: e.segment, line: e.line, seq: s, detail: `live record still points at what purge ${id} cleared` });
  }
  for (const [s, id] of [...undecided].sort((a, b) => a[0] - b[0])) {
    if (offenders.has(s)) continue;
    const e = at(s);
    findings.push({ result: "cascade_unverifiable", segment: e.segment, line: e.line, seq: s, detail: `whether this record depends on what purge ${id} cleared cannot be decided after the fact` });
  }
  return { findings, ceilings, notEvaluated };
}

/**
 * Extension for verifyLog: cascade_mismatch, cascade_unverifiable,
 * verdict_mismatch, ceiling_too_high and bad_switch_change, with every check it
 * skipped in notEvaluated (verifyLog reports them beside its findings). A
 * skipped check is either accompanied by a log result (unauthorized_tombstone,
 * incomplete_purge, malformed_line), or follows a purge: a verdict whose own
 * inputs were purged (input_purged), or one after an earlier perfume or dream
 * was purged so the target seed's state at the dream record cannot be rebuilt
 * (lineage_uncertain); a switch entry a purge may explain; the ceiling of a
 * record an unfinished purge still leaves live.
 */
export const projectionVerifyExtension: VerifyExtension = {
  name: "alaya",
  run: (entries) => {
    const r = verifyProjection(entries);
    return { findings: [...r.findings, ...r.ceilings], notEvaluated: r.notEvaluated };
  },
};
