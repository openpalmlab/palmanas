// Reference implementation of the spec v1 rules (spec/README.md section 11)
// that are pure functions of logged data, only as far as the vectors in
// spec/vectors/v1.json need: the ruleset gate, the manas@1 alignment and
// reordering, the audited contradicting list, the others and habits columns,
// v1 trace items, purge preview by subject, habit validity after retraction,
// correction check records and recurrence, and the four metric formulas. The
// projection, recall, dream and metrics slices build the real components on
// top. Every rule fails closed.
import { beliefNature, idInStructure, keywordHolds, matchFormLength, parseBelief, skeletonLength, subjectMatch, subjectMatchInValue } from "./belief/index.js";
import type { Belief, Subject, SubjectMatch } from "./belief/index.js";
import { wholeMessage } from "./messages.js";
import type { Nature } from "./rules.js";

// ---------------------------------------------------------------------------
// ruleset (config.ruleset; section 11.1)
// ---------------------------------------------------------------------------
// Defined in rules.ts, whose step 4 needs it too (section 5); re-exported here with the other v1 rules.
export { effectiveRuleset } from "./rules.js";

// ---------------------------------------------------------------------------
// v1 self beliefs and their nature (sections 11.3, 11.5)
// ---------------------------------------------------------------------------
/** A seed as the projection holds it; `ruleset` is that of the dream record that made its current version effective. */
export interface V1Seed { seed_id: string; version: number; kind: string; state: string; content: string; ruleset: number }

/**
 * The v1 self beliefs: active self seeds whose current version took effect
 * under ruleset >= 1, and so passed the section 11.3 checks at step 7. A
 * ruleset-0 self seed keeps the v0 rules even when its content happens to
 * parse as self/0: it is not a belief for manas or the stale-belief metric.
 */
export function v1SelfBeliefs(seeds: readonly V1Seed[]): { seed_id: string; version: number; belief: Belief }[] {
  const out: { seed_id: string; version: number; belief: Belief }[] = [];
  for (const s of seeds) {
    if (s.kind !== "self" || s.state !== "active" || s.ruleset < 1) continue;
    const b = selfBelief(s.content);
    if (b) out.push({ seed_id: s.seed_id, version: s.version, belief: b });
  }
  return out.sort(byId);
}

/** The self/0 value of a content, or undefined (cannot happen after step 7; fail closed all the same). */
function selfBelief(content: string): Belief | undefined {
  try {
    return parseBelief("self", content);
  } catch (e) {
    if (e instanceof Error && e.name === "BeliefError") return undefined;
    throw e;
  }
}

/**
 * Nature of an accepted self or other change (section 11.5). Under ruleset 0
 * a self change keeps the v0 rule of section 5: observed fact exactly when its
 * content is a whole evidence message. Otherwise beliefNature applies.
 */
export function changeNature(
  kind: "self" | "other",
  ruleset: number,
  content: string,
  evidenceMessages: readonly string[],
  statement?: { content: string; typedUser: boolean },
  subjects: readonly Subject[] = [],
): Nature {
  if (kind === "self" && ruleset < 1) {
    return evidenceMessages.some((m) => wholeMessage(content, m))
      ? { realm: "observed", trust: "user", status: "fact" }
      : { realm: "interpreted", trust: "user", status: "hypothesis" };
  }
  return beliefNature(parseBelief(kind, content, () => true), "user", statement, subjects);
}

// ---------------------------------------------------------------------------
// manas@1 (section 11.6)
// ---------------------------------------------------------------------------
export const MANAS_FN = "manas@1";
/** Most self beliefs one recall consults, and most beliefs cited per result. */
export const MAX_MANAS_BELIEFS = 64;
export const MAX_MANAS_REFS = 8;

export interface ManasBelief { seed_id: string; version: number; aspect: string; value: string; evidence: string[] }
export interface ManasRef { seed: string; evidence: string[] }
export interface ManasRanked { seed_id: string; score: number; manas_adjusted: boolean; manas_refs: ManasRef[] }

/** UTF-16 code-unit order (ids are ASCII, so code points agree). */
const byId = (a: { seed_id: string }, b: { seed_id: string }): number => (a.seed_id < b.seed_id ? -1 : a.seed_id > b.seed_id ? 1 : 0);

/**
 * Reorder activated results by agreement with the self beliefs. Deterministic,
 * no model: a belief has one hit per label (aspect, value) that holds as a
 * section 3 keyword on the result's content. Only the first eight beliefs with
 * a hit, in belief order, count and are cited, so every point of the score is
 * traceable to a cited belief. Stable sort by score, descending; results
 * scoring 0 keep their raw relative order. A result is adjusted exactly when
 * it scored.
 */
export function manasOrder(results: readonly { seed_id: string; content: string }[], beliefs: readonly ManasBelief[]): ManasRanked[] {
  const bs = [...beliefs].sort(byId).slice(0, MAX_MANAS_BELIEFS);
  const scored = results.map((r, i) => {
    let score = 0;
    const refs: ManasRef[] = [];
    for (const b of bs) {
      const hits = (keywordHolds(b.aspect, r.content) ? 1 : 0) + (keywordHolds(b.value, r.content) ? 1 : 0);
      if (hits === 0) continue;
      score += hits;
      refs.push({ seed: `${b.seed_id}@${b.version}`, evidence: b.evidence });
      if (refs.length === MAX_MANAS_REFS) break;
    }
    return { i, out: { seed_id: r.seed_id, score, manas_adjusted: score > 0, manas_refs: refs } };
  });
  return scored.sort((a, b) => b.out.score - a.out.score || a.i - b.i).map((x) => x.out);
}

// ---------------------------------------------------------------------------
// audited contradicting (section 11.6)
// ---------------------------------------------------------------------------
export const MAX_CONTRADICTING = 8;
/** `live`: present, not purged and not retracted. */
export interface AuditObs { ref: string; live: boolean; trust: string }

/**
 * The counter-evidence of one self belief, from judgments already in the log:
 * observations cited by live perfumes whose computed.contradicts names the
 * belief, and the contradicts of an update or invalidate of the belief
 * (applied or not) whose contradiction points to a live check labelled
 * contradicts. Only live observations, distinct, newest seq first, at most eight.
 * Empty: noted as none_found ("looked, found none").
 */
export function auditedContradicting(
  seedId: string,
  perfumes: readonly { live: boolean; contradicts: string[]; cites: number[] }[],
  changes: readonly { op: string; target: string; contradicts?: number[]; contradiction?: number }[],
  checks: Readonly<Record<string, { live: boolean; label: string }>>,
  obs: Readonly<Record<string, AuditObs>>,
): { contradicting: { ref: string; trust: string }[]; contradicting_note?: "none_found" } {
  const seqs = new Set<number>();
  for (const p of perfumes) if (p.live && p.contradicts.includes(seedId)) for (const s of p.cites) seqs.add(s);
  for (const c of changes) {
    if ((c.op !== "update" && c.op !== "invalidate") || c.target !== seedId || c.contradiction === undefined) continue;
    const k = checks[String(c.contradiction)];
    if (k?.live === true && k.label === "contradicts") for (const s of c.contradicts ?? []) seqs.add(s);
  }
  const list: { ref: string; trust: string }[] = [];
  for (const s of [...seqs].sort((a, b) => b - a)) {
    const o = obs[String(s)];
    if (o?.live === true && list.length < MAX_CONTRADICTING) list.push({ ref: o.ref, trust: o.trust });
  }
  return list.length > 0 ? { contradicting: list } : { contradicting: [], contradicting_note: "none_found" };
}

// ---------------------------------------------------------------------------
// others column and habits column (section 11.6)
// ---------------------------------------------------------------------------
export const OTHERS_PER_SUBJECT = 4;
export const OTHERS_PER_RECALL = 8;

/**
 * The others column: for each named subject in order, its active other/0
 * seeds, facts first, then by seed id; at most four per subject and eight per
 * recall. `seeds` carry the subject their content names.
 */
export function othersColumn(
  named: readonly string[],
  seeds: readonly { seed_id: string; version: number; state: string; subject: string; status: string }[],
): { subject: string; seed_id: string; version: number }[] {
  const out: { subject: string; seed_id: string; version: number }[] = [];
  for (const subject of named) {
    const mine = seeds
      .filter((s) => s.state === "active" && s.subject === subject)
      .sort((a, b) => Number(b.status === "fact") - Number(a.status === "fact") || byId(a, b))
      .slice(0, OTHERS_PER_SUBJECT);
    for (const s of mine) if (out.length < OTHERS_PER_RECALL) out.push({ subject, seed_id: s.seed_id, version: s.version });
  }
  return out;
}

export const MAX_HABIT_CANDIDATES = 64;
export const MAX_HABITS_RETURNED = 8;
export type TraceRole = "habit" | "belief" | "other";
export interface TraceItem { seed_id: string; version: number; outcome: string; manas_adjusted?: boolean; role?: TraceRole }

/**
 * The habits column, with the switch on: the candidates are the active habits
 * that still stand, the first 64 in section 3 evaluation order; each gets the
 * outcome the shared budget gave it. All candidates are traced; at most eight
 * activated ones are returned, in evaluation order.
 */
export function habitsColumn(
  habits: readonly { seed_id: string; version: number; active: boolean; stands: boolean; outcome: string }[],
): { returned: { seed_id: string; version: number }[]; trace: TraceItem[] } {
  const cands = habits.filter((h) => h.active && h.stands).slice(0, MAX_HABIT_CANDIDATES);
  return {
    returned: cands.filter((h) => h.outcome === "activated").slice(0, MAX_HABITS_RETURNED).map((h) => ({ seed_id: h.seed_id, version: h.version })),
    trace: cands.map((h) => ({ seed_id: h.seed_id, version: h.version, outcome: h.outcome, role: "habit" })),
  };
}

// ---------------------------------------------------------------------------
// v1 trace items and coalescing (section 11.6)
// ---------------------------------------------------------------------------
/**
 * Items of one v1 recall trace: main candidates as in section 3, then habit
 * candidates, then one item per distinct belief cited by manas_refs (first
 * cited first; "<seed_id>@<version>"), then the others-column seeds.
 */
export function v1TraceItems(parts: {
  main: readonly TraceItem[];
  habits: readonly TraceItem[];
  cited: readonly string[];
  others: readonly { seed_id: string; version: number }[];
}): TraceItem[] {
  const beliefs: TraceItem[] = [...new Set(parts.cited)].map((ref) => {
    const at = ref.lastIndexOf("@");
    return { seed_id: ref.slice(0, at), version: Number(ref.slice(at + 1)), outcome: "referenced", role: "belief" };
  });
  const others: TraceItem[] = parts.others.map((o) => ({ seed_id: o.seed_id, version: o.version, outcome: "referenced", role: "other" }));
  return [...parts.main, ...parts.habits, ...beliefs, ...others];
}

export const MAX_COALESCED_ITEMS = 256;
export interface CoalescedItem { seed_id: string; version: number; outcome: string; role?: TraceRole; count: number }

/** Coalesced items: distinct (seed_id, version, outcome, role) in first-seen order with counts, at most 256, then dropped. */
export function coalesceItems(traces: readonly (readonly TraceItem[])[]): { items: CoalescedItem[]; dropped: number } {
  const items = new Map<string, CoalescedItem>();
  let dropped = 0;
  for (const t of traces) {
    for (const it of t) {
      const key = JSON.stringify([it.seed_id, it.version, it.outcome, it.role ?? null]);
      const seen = items.get(key);
      if (seen) seen.count += 1;
      else if (items.size < MAX_COALESCED_ITEMS) items.set(key, { seed_id: it.seed_id, version: it.version, outcome: it.outcome, ...(it.role ? { role: it.role } : {}), count: 1 });
      else dropped += 1;
    }
  }
  return { items: [...items.values()], dropped };
}

// ---------------------------------------------------------------------------
// purge preview by subject (section 11.7)
// ---------------------------------------------------------------------------
/**
 * What a purge by subject must target. Contents are matched by aboutSubject
 * against the id and every name ever registered for it (`names`, from
 * subjectNames), never against the current config and never through the
 * template rules, so removing a subject from the config does not hide its
 * profiles and a proposal rejected for its template is still found. Targets:
 * the evidence observations of every version of every other seed about the
 * subject (invalidated ones included), and every dream record with a change
 * of any verdict (rejected, denied, voided) with a model-chosen string about
 * the subject: its content or target_content, or the id or a name in any key
 * or value of its conditions. The other change fields are host-assigned ids,
 * enums and numbers. The cascade closure (section 6) then takes everything
 * they caused. An evidence target carries the reason its seed version was
 * found. A dream record whose changes are only `undecoded` is no target: it is
 * listed in `mentions`, with every such change and field, for the user to
 * confirm.
 */
/** Why a record is a purge target by subject: the first reason found (section 11.7). */
export type PurgeMatch =
  | ({ seq: number; field: "evidence"; seed_id: string; version: number } & SubjectMatch)
  | ({ seq: number; change: number; field: ChangeField } & Exclude<SubjectMatch, { by: "undecoded" }>);

type ChangeField = "content" | "target_content" | "conditions";
type DreamChange = { content?: string; target_content?: string; conditions?: unknown[] };
const CHANGE_FIELDS = ["content", "target_content", "conditions"] as const;

export function subjectPurgeTargets(
  subject: string,
  names: readonly string[],
  versions: readonly { seed_id: string; version: number; kind: string; content: string; evidence: number[] }[],
  dreams: readonly { seq: number; changes: DreamChange[] }[],
): { seeds: string[]; targets: number[]; matches: PurgeMatch[]; mentions: SubjectMention[] } {
  const mine = versions.flatMap((v) => {
    const m = v.kind === "other" ? subjectMatch(v.content, subject, names) : undefined;
    return m ? [{ v, m }] : [];
  });
  const why = new Map<number, PurgeMatch>();
  const mentions: SubjectMention[] = [];
  for (const { v, m } of mine) for (const e of v.evidence) if (!why.has(e)) why.set(e, { seq: e, field: "evidence", seed_id: v.seed_id, version: v.version, ...m });
  for (const d of dreams) {
    if (why.has(d.seq)) continue;
    const undecoded: { change: number; field: ChangeField }[] = [];
    changes: for (const [change, c] of d.changes.entries()) {
      for (const field of CHANGE_FIELDS) {
        const m = fieldMatch(c, field, subject, names);
        if (m === undefined) continue;
        if (m.by !== "undecoded") {
          why.set(d.seq, { seq: d.seq, change, field, ...m });
          break changes;
        }
        undecoded.push({ change, field });
      }
    }
    if (undecoded.length > 0 && !why.has(d.seq)) mentions.push({ type: "dream", seq: d.seq, by: "undecoded", fields: undecoded });
  }
  const targets = [...why.keys()].sort((x, y) => x - y);
  return { seeds: [...new Set(mine.map(({ v }) => v.seed_id))].sort(), targets, matches: targets.map((t) => why.get(t) as PurgeMatch), mentions };
}

function fieldMatch(c: DreamChange, field: ChangeField, subject: string, names: readonly string[]): SubjectMatch | undefined {
  if (field === "conditions") return c.conditions === undefined ? undefined : subjectMatchInValue(c.conditions, subject, names);
  const text = c[field];
  return text === undefined ? undefined : subjectMatch(text, subject, names);
}

/** An item a purge by subject does not target by itself; the host shows it and the user confirms it (section 11.7). */
export type SubjectMention =
  | ({ type: "perfume"; seq: number; field: "content" } & SubjectMatch)
  | { type: "perfume"; seq: number; field: "suggested_kind" }
  | ({ type: "seed"; seed_id: string; version: number; kind: string; field: "content"; citations: string[] } & SubjectMatch)
  | { type: "dream"; seq: number; by: "undecoded"; fields: { change: number; field: ChangeField }[] };

/**
 * Mentions of a subject outside its profiles and dream records (section 11.7): every perfume whose content is
 * about the subject (`subjectMatch`) or that suggests kind `other`, then every non-`other` seed whose content is
 * about it, in the order given. They are listed apart from the targets, each with the field and why it matched
 * (`SubjectMatch`: `id`, `id_text` or the name), for the user to confirm one by one. The dream records found only as
 * `undecoded` come from `subjectPurgeTargets`.
 */
export function subjectMentions(
  subject: string,
  names: readonly string[],
  perfumes: readonly { seq: number; suggested_kind?: string; content: string }[],
  seeds: readonly { seed_id: string; version: number; kind: string; content: string; citations: string[] }[],
): SubjectMention[] {
  const out: SubjectMention[] = [];
  for (const p of perfumes) {
    const m = subjectMatch(p.content, subject, names);
    if (m) out.push({ type: "perfume", seq: p.seq, field: "content", ...m });
    if (p.suggested_kind === "other") out.push({ type: "perfume", seq: p.seq, field: "suggested_kind" });
  }
  for (const sd of seeds) {
    if (sd.kind === "other") continue;
    const m = subjectMatch(sd.content, subject, names);
    if (m) out.push({ type: "seed", seed_id: sd.seed_id, version: sd.version, kind: sd.kind, field: "content", citations: [...sd.citations], ...m });
  }
  return out;
}

/**
 * Names whose matching form or its skeleton is one code point: they match inside unrelated words and JSON escapes
 * (section 11.13).
 */
export function subjectNameWarnings(names: readonly string[]): { name: string; warning: "short" }[] {
  return names.filter((n) => matchFormLength(n) < 2 || skeletonLength(n) < 2).map((name) => ({ name, warning: "short" as const }));
}

/** At least this many targets by the id in the text (`id_text`), and more than twice those by `id` or a name, is unusual. */
export const ID_TEXT_MANY = 4;

/**
 * Warnings about the subject id (section 11.7): `id_common` when it holds as a keyword in the words every seed
 * content of the namespace `ns` carries (`idInStructure`), so it hits every profile; `id_many` when the targets
 * found only by the id in the text (`id_text`) number at least `ID_TEXT_MANY` and more than twice those found by
 * the id as a `subject` value or by a name (an evidence target counts by the reason its seed version was found).
 */
export type SubjectIdWarning = { id: string; warning: "id_common" } | { id: string; warning: "id_many"; count: number };

export function subjectIdWarnings(id: string, ns: string, matches: readonly PurgeMatch[]): SubjectIdWarning[] {
  const out: SubjectIdWarning[] = [];
  if (idInStructure(id, ns)) out.push({ id, warning: "id_common" });
  const count = matches.filter((m) => m.by === "id_text").length;
  const direct = matches.filter((m) => m.by === "id" || m.by === "name").length;
  if (count >= ID_TEXT_MANY && count > 2 * direct) out.push({ id, warning: "id_many", count });
  return out;
}

// ---------------------------------------------------------------------------
// MCP perfume write limits (section 11.12)
// ---------------------------------------------------------------------------
export const PERFUME_RATE = 30;
export const PERFUME_RATE_WINDOW_MS = 60_000;
export const PERFUME_MAX_RECORDS = 256;
export const PERFUME_MAX_BYTES = 131_072;

/** A log record as the dream input holds it (src/dream/runner.ts inputRecord): ref is the record's own citation. */
export interface InputRecord { seq: number; type: string; ts: string; ref: string; purged: boolean; payload?: unknown }

/**
 * Bytes a record adds to a dream input: UTF-8 of the JSON serialization of {seq, type, ts, ref, purged, payload}
 * (a tombstone has no payload), as src/dream/runner.ts builds it. The comma between records is not counted.
 */
export function inputRecordBytes(r: InputRecord): number {
  const base = { seq: r.seq, type: r.type, ts: r.ts, ref: r.ref };
  return Buffer.byteLength(JSON.stringify(r.purged ? { ...base, purged: true } : { ...base, purged: false, payload: r.payload }), "utf8");
}

/**
 * The widest `computed` a perfume can get from these host functions (section 11.12): importance 1000 and, with
 * a contradiction function, 64 `contradicts` ids of 128 characters each. The quota check runs before the
 * functions are called, so the record it measures carries this in place of the real `computed`.
 */
export function perfumeComputedBound(importanceFn: string, contradictionFn?: string): { [k: string]: unknown } {
  const c: { [k: string]: unknown } = { importance: 1000, importance_fn: importanceFn };
  if (contradictionFn !== undefined) {
    c.contradicts = Array.from({ length: 64 }, (_, i) => "x".repeat(125) + String(i).padStart(3, "0"));
    c.contradiction_fn = contradictionFn;
  }
  return c;
}

/**
 * Whether an MCP perfume may be written at now (its record would be `next`).
 * Rate: 30 perfume records (tombstones included) with ts after now - 60 s.
 * Total: the perfume records after the latest dream record, which a default
 * dream range reads, at most 256 and at most 128 KiB of dream-input bytes
 * with this one. Both are read from the log.
 */
export function perfumeLimit(log: readonly InputRecord[], nowMs: number, next: InputRecord): "ok" | "perfume.rate_limited" | "perfume.quota_exceeded" {
  const perfumes = log.filter((r) => r.type === "perfume");
  if (perfumes.filter((r) => Date.parse(r.ts) > nowMs - PERFUME_RATE_WINDOW_MS).length >= PERFUME_RATE) return "perfume.rate_limited";
  const lastDream = log.filter((r) => r.type === "dream").reduce((m, r) => Math.max(m, r.seq), -1);
  const since = perfumes.filter((r) => r.seq > lastDream);
  if (since.length >= PERFUME_MAX_RECORDS) return "perfume.quota_exceeded";
  const bytes = since.reduce((a, r) => a + inputRecordBytes(r), 0) + inputRecordBytes(next);
  return bytes > PERFUME_MAX_BYTES ? "perfume.quota_exceeded" : "ok";
}

// MCP recall trace quota (section 11.12)
export const TRACE_MAX_RECORDS = 256;
const isObject = (v: unknown): v is object => typeof v === "object" && v !== null;
export const TRACE_MAX_BYTES = 131_072;

export const RECALL_RATE = 60;

/**
 * Whether an MCP recall may run at now. Rate: fewer than 60 single trace records (not coalesced; a tombstone
 * counts as one) with ts after now - 60 s, ts ahead of now included; an MCP recall over it is refused rather than
 * coalesced. This is only the log part: the server also counts every MCP recall it let through, including those
 * that left no trace record (retrieval failed or timed out, or the write failed; src/mcp/gate.ts), toward the rate
 * and the total. Total: the trace records after the latest dream record
 * (single and coalesced, tombstones included) number fewer than 256 and take fewer than 128 KiB of dream-input
 * bytes. Checked before the recall, so the trace it writes is not counted; read from the log.
 */
export function traceLimit(log: readonly InputRecord[], nowMs: number): "ok" | "recall.rate_limited" | "recall.quota_exceeded" {
  const single = log.filter((r) => r.type === "trace" && (r.purged || !(isObject(r.payload) && "coalesced" in r.payload)));
  if (single.filter((r) => Date.parse(r.ts) > nowMs - PERFUME_RATE_WINDOW_MS).length >= RECALL_RATE) return "recall.rate_limited";
  const lastDream = log.filter((r) => r.type === "dream").reduce((m, r) => Math.max(m, r.seq), -1);
  const since = log.filter((r) => r.type === "trace" && r.seq > lastDream);
  if (since.length >= TRACE_MAX_RECORDS) return "recall.quota_exceeded";
  return since.reduce((a, r) => a + inputRecordBytes(r), 0) >= TRACE_MAX_BYTES ? "recall.quota_exceeded" : "ok";
}

// ---------------------------------------------------------------------------
// habit distillation and revocation (section 11.8)
// ---------------------------------------------------------------------------
/** habit.repeat (ruleset 1): the sources come from at least two sessions. */
export function habitRepeats(sourceSessions: readonly string[]): boolean {
  return new Set(sourceSessions).size >= 2;
}

export interface HabitStanding {
  /** outcomes.success + failure + unknown, as stored in the content. */
  outcomes: number;
  /** One per source: its observation's session and whether it is still live (not retracted, not purged). */
  sources: { session: string; live: boolean }[];
  route: { kind: "A"; quotes: { session: string; message_id: string; live: boolean }[] } | { kind: "B"; reply_live: boolean };
}

/**
 * Whether a ruleset-1 habit still stands after retractions: its remaining
 * sources must still satisfy the rules it was promoted under. Strength is the
 * number of live sources.
 */
export function habitStanding(h: HabitStanding): { valid: true; strength: number } | { valid: false; strength: number; rule: string } {
  const live = h.sources.filter((s) => s.live);
  const strength = live.length;
  if (h.route.kind === "A") {
    const qs = h.route.quotes.filter((q) => q.live);
    const distinct = qs.every((q, i) => qs.slice(0, i).every((p) => p.session !== q.session && p.message_id !== q.message_id));
    if (qs.length < 2 || !distinct) return { valid: false, strength, rule: "revoke.route" };
  } else if (!h.route.reply_live) return { valid: false, strength, rule: "revoke.route" };
  if (h.outcomes > strength) return { valid: false, strength, rule: "revoke.count" };
  if (!habitRepeats(live.map((s) => s.session))) return { valid: false, strength, rule: "revoke.repeat" };
  return { valid: true, strength };
}

// ---------------------------------------------------------------------------
// correction check records (section 11.10)
// ---------------------------------------------------------------------------
export interface CorrectionObs { channel: string; input_mode?: string; session: string; live: boolean }
export interface CorrectionRecord { message: number; corrected: number; detector: string; label: string; error_key?: string }

/** First failing rule of a correction check written at seq, or ok. Replay reads it; the detector never runs again. */
export function checkCorrection(seq: number, r: CorrectionRecord, allowed: readonly string[], obs: (seq: number) => CorrectionObs | undefined): "ok" | string {
  if (!allowed.includes(r.detector)) return "correction.detector";
  const m = obs(r.message);
  if (r.message >= seq || !m?.live || m.channel !== "user" || m.input_mode !== "typed") return "correction.message";
  const c = obs(r.corrected);
  if (r.corrected >= r.message || !c?.live || c.channel !== "model" || c.session !== m.session) return "correction.corrected";
  return "ok";
}

export const RECURRENCE_WINDOW = 5;

/**
 * Recurrence of corrected errors: a valid `correction` C recurs when a later
 * valid `correction` with the same error_key falls in one of the first five
 * sessions that start after C (sessions start at their first observation).
 * Without a recurrence and with fewer than five such sessions, C is pending.
 */
export function correctionRecurrence(
  sessionStarts: readonly { session: string; first: number }[],
  corrections: readonly { seq: number; session: string; error_key: string }[],
): { recurred: [number, number][]; clean: number[]; pending: number[] } {
  const starts = [...sessionStarts].sort((a, b) => a.first - b.first);
  const out = { recurred: [] as [number, number][], clean: [] as number[], pending: [] as number[] };
  for (const c of [...corrections].sort((a, b) => a.seq - b.seq)) {
    const window = new Set(starts.filter((s) => s.first > c.seq).slice(0, RECURRENCE_WINDOW).map((s) => s.session));
    const again = corrections.filter((d) => d.seq > c.seq && d.error_key === c.error_key && window.has(d.session)).sort((a, b) => a.seq - b.seq)[0];
    if (again) out.recurred.push([c.seq, again.seq]);
    else if (window.size < RECURRENCE_WINDOW) out.pending.push(c.seq);
    else out.clean.push(c.seq);
  }
  return out;
}

// ---------------------------------------------------------------------------
// metrics (section 11.11)
// ---------------------------------------------------------------------------
export type MetricName = "stale_belief" | "contradiction_ignored" | "correction_recurrence" | "self_citation";
export interface MetricValue { status: "ok" | "empty" | "unavailable"; value: number | null; numerator: number; denominator: number }

/** Per-mille, rounded down; an empty denominator gives no number. */
export function perMille(numerator: number, denominator: number): MetricValue {
  if (denominator === 0) return { status: "empty", value: null, numerator, denominator };
  return { status: "ok", value: Math.floor((1000 * numerator) / denominator), numerator, denominator };
}

export const DAY_MS = 86_400_000;
export const DEFAULT_STALE_WINDOW_DAYS = 180;

/** A belief is stale when none of its sources is live and newer than now - window. */
export function staleBeliefs(beliefs: readonly { id: string; sources: { ts_ms: number; live: boolean }[] }[], nowMs: number, windowDays: number): { stale: string[]; value: MetricValue } {
  const cut = nowMs - windowDays * DAY_MS;
  const stale = beliefs.filter((b) => !b.sources.some((s) => s.live && s.ts_ms >= cut)).map((b) => b.id);
  return { stale, value: perMille(stale.length, beliefs.length) };
}

/**
 * Self-citation: per session, the distinct used_refs of its live perfumes;
 * each ref is imagined, other or unresolved (excluded). Pooled over sessions.
 */
export function selfCitation(sessions: readonly { session: string; refs: { ref: string; cls: "imagined" | "other" | "unresolved" }[] }[]): {
  per_session: { session: string; imagined: number; total: number }[];
  value: MetricValue;
} {
  const per_session = sessions.map((s) => {
    const seen = new Map<string, string>();
    for (const r of s.refs) if (!seen.has(r.ref)) seen.set(r.ref, r.cls);
    const cls = [...seen.values()].filter((c) => c !== "unresolved");
    return { session: s.session, imagined: cls.filter((c) => c === "imagined").length, total: cls.length };
  });
  const num = per_session.reduce((a, s) => a + s.imagined, 0);
  const den = per_session.reduce((a, s) => a + s.total, 0);
  return { per_session, value: perMille(num, den) };
}

/**
 * Contradiction not adopted, over an external contradiction set: for each
 * item, the first dream after it whose range covers it; adopted when that
 * dream has an applied update or invalidate of the seed. No such dream yet:
 * pending. No set at all: unavailable.
 */
export function contradictionIgnored(
  items: readonly { seed_id: string; seq: number }[] | undefined,
  dreams: readonly { seq: number; from_seq: number; to_seq: number; applied_targets: string[] }[],
): { ignored: number[]; adopted: number[]; pending: number[]; value: MetricValue } {
  if (items === undefined) return { ignored: [], adopted: [], pending: [], value: { status: "unavailable", value: null, numerator: 0, denominator: 0 } };
  const out = { ignored: [] as number[], adopted: [] as number[], pending: [] as number[] };
  for (const it of items) {
    const d = [...dreams].sort((a, b) => a.seq - b.seq).find((x) => x.seq > it.seq && x.from_seq <= it.seq && it.seq <= x.to_seq);
    if (!d) out.pending.push(it.seq);
    else if (d.applied_targets.includes(it.seed_id)) out.adopted.push(it.seq);
    else out.ignored.push(it.seq);
  }
  return { ...out, value: perMille(out.ignored.length, out.ignored.length + out.adopted.length) };
}

/** Metrics whose number is above their configured threshold, in a fixed order. */
export function metricWarnings(values: Readonly<Record<MetricName, MetricValue>>, thresholds: Partial<Record<MetricName, number>>): MetricName[] {
  const order: MetricName[] = ["stale_belief", "contradiction_ignored", "correction_recurrence", "self_citation"];
  return order.filter((m) => {
    const v = values[m];
    const t = thresholds[m];
    return t !== undefined && v.status === "ok" && v.value !== null && v.value > t;
  });
}
