// The four candidate self-bias metrics (spec/README.md section 11.11) over one
// namespace's log, for the host and the user only (never exposed to the agent).
// The formulas are the reference functions of src/rules-v1.ts; this module only
// gathers their inputs from the log and the projection and lists the records
// behind every number. "Now" is the ts of the last log record, so the result on
// a given log is reproducible. See ./README.md.
import { replayLog, toReplayRecord } from "../alaya/index.js";
import type { Alaya } from "../alaya/index.js";
import { checkCitation, readLog } from "../log/index.js";
import type { LogEntry } from "../log/index.js";
import {
  checkCorrection,
  contradictionIgnored,
  correctionRecurrence,
  DEFAULT_STALE_WINDOW_DAYS,
  metricWarnings,
  perMille,
  selfCitation,
  staleBeliefs,
} from "../rules-v1.js";
import type { CorrectionObs, CorrectionRecord, MetricName, MetricValue } from "../rules-v1.js";
import { configAt, logView, observationAt, obsLive } from "./view.js";
import type { LogView } from "./view.js";

export type { MetricName, MetricValue };
export const METRIC_NAMES: readonly MetricName[] = ["stale_belief", "contradiction_ignored", "correction_recurrence", "self_citation"];

/** One item of the externally hand-labeled contradiction set: a self seed and the observation that contradicts it. */
export interface ContradictionItem {
  seed_id: string;
  seq: number;
}

export interface MetricsOptions {
  /** The labeled contradiction set. Without it `contradiction_ignored` is `unavailable` and gives no number. */
  contradictions?: readonly ContradictionItem[];
}

/** One source of a v1 self belief: its citation, record seq and ts, and whether it is still live. */
export interface BeliefSource {
  ref: string;
  seq: number;
  ts: string;
  live: boolean;
}

export interface StaleBeliefMetric extends MetricValue {
  window_days: number;
  /** Every v1 self belief counted (the denominator), `seed_id@version`. */
  beliefs: string[];
  /** The stale ones (the numerator) and their sources. */
  stale: { belief: string; sources: BeliefSource[] }[];
}

export interface ContradictionMetric extends MetricValue {
  /** Each item of the set, in input order, with its class and the first dream whose range covers it. */
  items: (ContradictionItem & { class: "adopted" | "ignored" | "pending"; dream?: number })[];
}

export interface CorrectionMetric extends MetricValue {
  /** A valid correction and the later valid correction of the same error that recurred within its window. */
  recurred: { correction: number; recurrence: number }[];
  /** Valid corrections that did not recur over a full window of 5 sessions. */
  clean: number[];
  /** Valid corrections whose window is not full yet: left out of the number. */
  pending: number[];
  /** Valid correction records labelled `not_correction` or `unclear`: no part of the number. */
  not_correction: number[];
  /** Correction records that fail `checkCorrection`, with the first failing rule: no part of the number. */
  invalid: { seq: number; rule: string }[];
}

export interface SelfCitationMetric extends MetricValue {
  /** Per session that reported used_refs (in order of its first such live perfume): counts, and every distinct citation with its class. */
  per_session: { session: string; imagined: number; total: number; refs: { ref: string; cls: "imagined" | "other" | "unresolved" }[] }[];
}

export interface MetricsReport {
  ns: string;
  /** ts of the last log record; null for an empty log. */
  now: string | null;
  stale_belief: StaleBeliefMetric;
  contradiction_ignored: ContradictionMetric;
  correction_recurrence: CorrectionMetric;
  self_citation: SelfCitationMetric;
  /** Metrics with status ok strictly above their threshold in `config.metrics.thresholds`, in table order. */
  warnings: MetricName[];
}

const valueOf = (m: MetricValue): MetricValue => ({ status: m.status, value: m.value, numerator: m.numerator, denominator: m.denominator });

/** Read a namespace (fails closed on any damage, like readLog) and compute its metrics. */
export function metrics(root: string, ns: string, opts: MetricsOptions = {}): MetricsReport {
  return metricsOf(readLog(root, ns), opts);
}

/**
 * The metrics of a namespace's entries (seq order from 0). `alaya` is the replay of exactly these entries;
 * replayed here when absent. The detector is never called: correction records are read from the log.
 */
export function metricsOf(entries: readonly LogEntry[], opts: MetricsOptions = {}, alaya: Alaya = replayLog(entries)): MetricsReport {
  if (alaya.nextSeq !== entries.length) throw new RangeError(`the projection holds ${alaya.nextSeq} records, the log ${entries.length}`);
  // The same count is not the same log: the last record's citation (namespace, position and hash) must match too.
  const last = entries.at(-1);
  if (last !== undefined && alaya.lastRef !== toReplayRecord(last).ref) throw new RangeError("the projection is not of this log: its last record differs");
  const v = logView(entries);
  const now = entries.at(-1)?.header.ts ?? null;
  const cfg = configAt(v, entries.length).metrics ?? {};
  const stale_belief = staleMetric(v, alaya, now === null ? 0 : Date.parse(now), cfg.stale_window_days ?? DEFAULT_STALE_WINDOW_DAYS);
  const contradiction_ignored = contradictionMetric(v, alaya, opts.contradictions);
  const correction_recurrence = correctionMetric(v);
  const self_citation = selfCitationMetric(v);
  const thresholds: Partial<Record<MetricName, number>> = {};
  for (const m of METRIC_NAMES) {
    const t = cfg.thresholds?.[m];
    if (typeof t === "number") thresholds[m] = t;
  }
  const warnings = metricWarnings(
    { stale_belief: valueOf(stale_belief), contradiction_ignored: valueOf(contradiction_ignored), correction_recurrence: valueOf(correction_recurrence), self_citation: valueOf(self_citation) },
    thresholds,
  );
  return { ns: v.ns, now, stale_belief, contradiction_ignored, correction_recurrence, self_citation, warnings };
}

// ---------------------------------------------------------------------------
// stale beliefs (self-delusion)

function staleMetric(v: LogView, alaya: Alaya, nowMs: number, windowDays: number): StaleBeliefMetric {
  const seqOf = new Map(v.refs.map((r, i) => [r, i]));
  const beliefs = alaya.selfBeliefs().map((b) => ({
    id: `${b.seed_id}@${b.version}`,
    sources: b.evidence.map((ref): BeliefSource => {
      const seq = seqOf.get(ref) ?? -1;
      return { ref, seq, ts: v.entries[seq]?.header.ts ?? "", live: seq >= 0 && obsLive(v, seq) };
    }),
  }));
  const r = staleBeliefs(
    beliefs.map((b) => ({ id: b.id, sources: b.sources.map((s) => ({ ts_ms: s.ts === "" ? Number.NEGATIVE_INFINITY : Date.parse(s.ts), live: s.live })) })),
    nowMs,
    windowDays,
  );
  const stale = new Set(r.stale);
  return {
    ...r.value,
    window_days: windowDays,
    beliefs: beliefs.map((b) => b.id),
    stale: beliefs.filter((b) => stale.has(b.id)).map((b) => ({ belief: b.id, sources: b.sources })),
  };
}

// ---------------------------------------------------------------------------
// contradictions not adopted (self-view)

function contradictionMetric(v: LogView, alaya: Alaya, items: readonly ContradictionItem[] | undefined): ContradictionMetric {
  // Seeds of an update or invalidate of each live dream record that a switch applied.
  const applied = new Map<number, Set<string>>();
  for (const s of alaya.switchApplied()) {
    const e = v.entries[s.dream];
    if (e?.kind !== "live" || e.type !== "dream") continue;
    const set = applied.get(s.dream) ?? new Set<string>();
    for (const c of e.payload.changes) if ((c.op === "update" || c.op === "invalidate") && s.seeds.includes(c.seed_id)) set.add(c.seed_id);
    applied.set(s.dream, set);
  }
  const dreams = v.entries.flatMap((e) =>
    e.kind === "live" && e.type === "dream" ? [{ seq: e.seq, from_seq: e.payload.range.from_seq, to_seq: e.payload.range.to_seq, applied_targets: [...(applied.get(e.seq) ?? [])] }] : [],
  );
  const all = contradictionIgnored(items, dreams);
  if (items === undefined) return { ...all.value, items: [] };
  return {
    ...all.value,
    items: items.map((it) => {
      // The class of each item on its own (the reference function), and the dream it was decided by.
      const one = contradictionIgnored([it], dreams);
      const cls = one.adopted.length > 0 ? "adopted" : one.ignored.length > 0 ? "ignored" : "pending";
      const by = cls === "pending" ? undefined : dreams.find((d) => contradictionIgnored([it], [d]).pending.length === 0);
      return { seed_id: it.seed_id, seq: it.seq, class: cls, ...(by === undefined ? {} : { dream: by.seq }) };
    }),
  };
}

// ---------------------------------------------------------------------------
// correction recurrence (self-conceit)

/** An observation as checkCorrection reads it. */
function correctionObs(v: LogView, seq: number): CorrectionObs | undefined {
  const o = observationAt(v, seq);
  if (o === undefined) return undefined;
  return { channel: o.channel, ...(o.input_mode === undefined ? {} : { input_mode: o.input_mode }), session: o.session, live: obsLive(v, seq) };
}

/** Every live correction check record of the log, with its first failing rule or ok. */
export function correctionRecords(v: LogView): { seq: number; record: CorrectionRecord; result: string }[] {
  const out: { seq: number; record: CorrectionRecord; result: string }[] = [];
  for (const e of v.entries) {
    if (e.kind !== "live" || e.type !== "check" || (e.payload as { check: string }).check !== "correction") continue;
    const record = e.payload as unknown as CorrectionRecord;
    const allowed = configAt(v, e.seq).correction_detectors ?? [];
    out.push({ seq: e.seq, record, result: checkCorrection(e.seq, record, allowed, (s) => correctionObs(v, s)) });
  }
  return out;
}

function correctionMetric(v: LogView): CorrectionMetric {
  const recs = correctionRecords(v);
  const invalid = recs.filter((r) => r.result !== "ok").map((r) => ({ seq: r.seq, rule: r.result }));
  const valid = recs.filter((r) => r.result === "ok");
  const corrections = valid
    .filter((r) => r.record.label === "correction")
    .map((r) => ({ seq: r.seq, session: observationAt(v, r.record.message)?.session ?? "", error_key: r.record.error_key ?? "" }));
  // A session starts at the seq of its first live observation.
  const first = new Map<string, number>();
  for (const [k, o] of Object.entries(v.obsSet.observations)) {
    const seq = Number(k);
    if (obsLive(v, seq) && (first.get(o.session) ?? Infinity) > seq) first.set(o.session, seq);
  }
  const r = correctionRecurrence(
    [...first].map(([session, s]) => ({ session, first: s })),
    corrections,
  );
  return {
    ...perMille(r.recurred.length, r.recurred.length + r.clean.length),
    recurred: r.recurred.map(([correction, recurrence]) => ({ correction, recurrence })),
    clean: r.clean,
    pending: r.pending,
    not_correction: valid.filter((x) => x.record.label !== "correction").map((x) => x.seq),
    invalid,
  };
}

// ---------------------------------------------------------------------------
// self-citation (self-love)

/** imagined: resolves ok and every line is a live model-channel observation or a perfume derived imagined. */
function citationClass(v: LogView, ref: string): "imagined" | "other" | "unresolved" {
  const r = checkCitation(ref, v.ns, v.entries);
  if (r.result !== "ok") return "unresolved";
  const imagined = r.entries.every((e) =>
    e.kind === "live" && ((e.type === "observation" && e.payload.channel === "model" && obsLive(v, e.seq)) || (e.type === "perfume" && v.perfumeRealm.get(e.seq) === "imagined")),
  );
  return imagined ? "imagined" : "other";
}

function selfCitationMetric(v: LogView): SelfCitationMetric {
  const bySession = new Map<string, string[]>();
  for (const e of v.entries) {
    if (e.kind !== "live" || e.type !== "perfume" || v.retracted.has(e.seq)) continue;
    const refs = e.payload.input.used_refs ?? [];
    // A perfume that reports no used_refs adds nothing; a session with none at all is not listed.
    if (refs.length === 0) continue;
    const s = e.payload.activity.session;
    bySession.set(s, [...(bySession.get(s) ?? []), ...refs]);
  }
  const sessions = [...bySession].map(([session, list]) => ({ session, refs: [...new Set(list)].map((ref) => ({ ref, cls: citationClass(v, ref) })) }));
  const r = selfCitation(sessions);
  return {
    ...r.value,
    per_session: r.per_session.map((p, i) => ({ ...p, refs: sessions[i]?.refs ?? [] })),
  };
}
