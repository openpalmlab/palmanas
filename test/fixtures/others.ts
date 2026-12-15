// Builders for the slice S2 tests (spec/README.md sections 11.4-11.7): a
// namespace with registered subjects, and other/0 profiles written the way an
// honest host writes them, through route A (quotes and a relevance check) or
// route B (the user's confirmation). All names and data are synthetic.
import { toReplayRecord } from "../../src/alaya/index.js";
import type { Subject } from "../../src/belief/index.js";
import { canonicalize, payloadCommit } from "../../src/jcs.js";
import type { Json } from "../../src/jcs.js";
import type { LiveEntry, LogEntry, PayloadByType } from "../../src/log/index.js";
import { confirmCodeHash, contradictionSubjectOf, proposalOf, renderConfirmText } from "../../src/rules.js";
import type { Change } from "../../src/rules.js";
import { MemLog } from "./alaya/memlog.js";

export const VERIFIER = "relevance-check@1";
export const CODE = "K7M2QX";
/** Synthetic people: 小林 (also "Lin") and 阿明. */
export const SUBJECTS: Subject[] = [
  { id: "lin", names: ["小林", "Lin"] },
  { id: "ming", names: ["阿明"] },
];

export function configOf(subjects: readonly Subject[] | undefined, ruleset = 1, verifiers = [VERIFIER]): PayloadByType["config"] {
  // The log layer's TypeScript config type predates spec v1; the writer's schema check accepts these keys.
  return { verifiers, detectors: ["code-match@1"], importance_threshold: 500, ruleset, ...(subjects ? { subjects } : {}) } as PayloadByType["config"];
}

export function namespace(subjects: readonly Subject[] | undefined = SUBJECTS, seed = 1): MemLog {
  const m = new MemLog(seed);
  m.append("config", configOf(subjects));
  return m;
}

export const refOf = (m: MemLog, seq: number): string => toReplayRecord(m.entries[seq] as LogEntry).ref;

/** The other/0 content (JCS) of a profile; `statement` defaults to the first source. */
export function otherContent(subject: string, aspect: string, value: string, sources: string[], opts: { category?: string; statement?: string | null | undefined } = {}): string {
  const statement = opts.statement === undefined ? sources[0] : opts.statement;
  return canonicalize({ template: "other/0", subject, category: opts.category ?? "preference", aspect, value, sources, ...(statement === null ? {} : { statement }) });
}

export interface ProfileSpec {
  subject: string;
  aspect: string;
  value: string;
  category?: "identity" | "preference" | "capability";
  /**
   * The typed message quoted twice; default `<aspect>是<value>。`, in which both labels hold, after `<name>的` for a
   * registered third party (its first name in the config now), so that every source names it (`other.named`).
   */
  text?: string;
  noStatement?: boolean;
  route?: "A" | "B";
  /** Raw content instead of the other/0 value built from the quotes. */
  content?: (refs: string[]) => string;
}

export interface Profiled {
  id: string;
  dream: number;
  verdict: string;
  rule?: string;
  evidence: number[];
  /** Route B: the confirmation records (request, reply, verdict). */
  confirmation?: number[];
}

const stored0 = (m: MemLog, d: number) => ((m.entries[d] as LiveEntry).payload as PayloadByType["dream"]).changes[0] as unknown as Change & { verdict: string; rule?: string };

/**
 * A profile through route A (the same typed message in two sessions, quoted, a relevance check bound to the
 * proposal, a user-ceiling dream over those records only, and a switch) or route B (no quotes: pending, then a
 * confirmation request, the user's typed code and a confirm verdict listed in the switch).
 */
export function profile(m: MemLog, p: ProfileSpec): Profiled {
  const name = p.subject === "user" ? undefined : m.alaya.subjects().find((s) => s.id === p.subject)?.names[0];
  const text = p.text ?? `${name === undefined ? "" : `${name}的`}${p.aspect}是${p.value}。`;
  const from = m.nextSeq;
  const q1 = m.typed(text, `q${m.nextSeq}`);
  const q2 = m.typed(text, `q${m.nextSeq}`);
  const refs = [refOf(m, q1), refOf(m, q2)];
  const content = p.content ? p.content(refs) : otherContent(p.subject, p.aspect, p.value, refs, { category: p.category ?? "preference", statement: p.noStatement ? null : undefined });
  const batch = m.alaya.nextBatchId();
  const id = `${batch}.c1`;
  const base = { op: "create", seed_id: id, base_version: null, kind: "other", content, conditions: [], evidence: [q1, q2] } as const;
  if (p.route === "B") {
    const d = m.dream([base] as never, { from, base_seeds: [] });
    const stored = stored0(m, d);
    if (stored.verdict !== "pending") return { id, dream: d, verdict: stored.verdict, ...(stored.rule === undefined ? {} : { rule: stored.rule }), evidence: [q1, q2] };
    const conf = confirm(m, batch, d, stored);
    m.switch(d, [{ change_id: "c1", verdict: conf[2] as number }]);
    return { id, dream: d, verdict: "pending", evidence: [q1, q2], confirmation: conf };
  }
  const change = { ...base, quotes: [q1, q2] };
  const rel = m.relevance(batch, "c1", proposalOf({ ...change, change_id: "c1" } as unknown as Change), [q1, q2]);
  const d = m.dream([{ ...change, relevance: rel }] as never, { from, base_seeds: [] });
  const stored = stored0(m, d);
  m.switch(d);
  return { id, dream: d, verdict: stored.verdict, ...(stored.rule === undefined ? {} : { rule: stored.rule }), evidence: [q1, q2] };
}

/** A route B confirmation of change c1: request, the user's typed reply, and the verdict (confirm or deny). */
export function confirm(m: MemLog, batch: string, d: number, stored: Change, label: "confirm" | "deny" = "confirm"): number[] {
  const counter = (stored.contradicts ?? []).map((s) => ((m.entries[s] as LiveEntry).payload as { content: string }).content);
  const req = m.append("check", (salt) => ({ check: "confirm_request", batch_id: batch, change_id: "c1", dream: d, proposal_commit: payloadCommit(salt, proposalOf(stored)), text: renderConfirmText(batch, stored, confirmCodeHash(salt, CODE), counter) })).seq;
  const reply = m.typed(CODE, "s1", { reply_to: req });
  const verdict = m.append("check", { check: "confirm_verdict", request: req, reply, detector: "code-match@1", label }).seq;
  return [req, reply, verdict];
}

/**
 * A route A update of a profile (a user-trust seed, so it needs contradicting quotes newer than its sources and a
 * contradiction check labelled contradicts, besides the relevance check): `text` is typed in two sessions, both
 * quoted and contradicting; `content` gets the two quote citations.
 */
export function updateProfile(m: MemLog, seedId: string, text: string, content: (quoteRefs: string[]) => string): { dream: number; verdict: string; rule?: string; evidence: number[] } {
  const seed = m.alaya.seed(seedId);
  if (!seed) throw new Error(`no seed ${seedId}`);
  const sources = seed.edges.map((e) => m.entries.findIndex((x) => toReplayRecord(x).ref === e.ref));
  const from = m.nextSeq;
  const q1 = m.typed(text, `u${m.nextSeq}`);
  const q2 = m.typed(text, `u${m.nextSeq}`);
  const batch = m.alaya.nextBatchId();
  const body = {
    op: "update",
    seed_id: seedId,
    base_version: seed.version,
    target_content: seed.content,
    kind: seed.kind,
    content: content([refOf(m, q1), refOf(m, q2)]),
    conditions: [],
    evidence: [...sources, q1, q2],
    quotes: [q1, q2],
    contradicts: [q1, q2],
  };
  const change = { ...body, change_id: "c1" };
  const subject = contradictionSubjectOf(change as unknown as Change) as Json;
  const con = m.append("check", (salt) => ({ check: "contradiction", batch_id: batch, change_id: "c1", subject_commit: payloadCommit(salt, subject), quotes: [q1, q2], verifier: VERIFIER, label: "contradicts" })).seq;
  const rel = m.relevance(batch, "c1", proposalOf(change as unknown as Change), [q1, q2]);
  const d = m.dream([{ ...body, relevance: rel, contradiction: con }] as never, { from, base_seeds: [seedId] });
  const stored = stored0(m, d);
  m.switch(d);
  return { dream: d, verdict: stored.verdict, ...(stored.rule === undefined ? {} : { rule: stored.rule }), evidence: [...sources, q1, q2] };
}
