// Reference implementation of the trust-ceiling, derivation, reinforcement,
// promotion, confirmation, config and purge rules (spec/README.md sections
// 4-6), only as far as the vectors in spec/vectors/rules.json need. Phase 1
// builds the real projection on top. Every rule fails closed: an input whose
// trust cannot be derived counts as model, anything missing rejects.
import { canonicalize, payloadCommit } from "./jcs.js";
import type { Json } from "./jcs.js";
import { quotable, trimSpace, wholeMessage } from "./messages.js";
import displayTable from "../spec/unicode-display-15.0.json" with { type: "json" };

export type Trust = "user" | "tool" | "file" | "web" | "model";
export type Realm = "observed" | "imagined" | "interpreted";
export type Status = "fact" | "hypothesis";
export interface Nature { realm: Realm; trust: Trust; status: Status }

export interface Observation {
  channel: Trust;
  input_mode?: "typed" | "pasted" | "forwarded" | "attachment" | "unknown";
  session: string;
  message_id?: string;
  reply_to?: number;
  content: string;
}

const RANK: Record<Trust, number> = { user: 4, tool: 3, file: 2, web: 1, model: 0 };

/** Channel user counts as user only when typed; any other user input is web-level. */
export function effectiveTrust(o: Observation): Trust {
  if (o.channel !== "user") return o.channel;
  return o.input_mode === "typed" ? "user" : "web";
}

export function minTrust(ts: readonly Trust[]): Trust {
  return ts.reduce((a, b) => (RANK[b] < RANK[a] ? b : a), "user" as Trust);
}

/**
 * Observations as replay sees them: live payloads by seq, seqs of retracted
 * records, and seqs of tombstoned observations (their payload, session
 * included, is gone).
 */
export interface ObsSet {
  observations: Record<string, Observation>;
  /** Sets keep lookups constant-time on long logs; arrays are accepted as well. */
  retracted: readonly number[] | ReadonlySet<number>;
  purged: readonly number[] | ReadonlySet<number>;
}

/** Whether seq is in either form of an ObsSet seq collection. */
function hasSeq(r: readonly number[] | ReadonlySet<number>, seq: number): boolean {
  return r instanceof Set ? r.has(seq) : (r as readonly number[]).includes(seq);
}

/** Usable as a cite or as evidence: present, not retracted, not purged. */
function liveObs(set: ObsSet, seq: number): Observation | undefined {
  return hasSeq(set.retracted, seq) || hasSeq(set.purged, seq) ? undefined : set.observations[String(seq)];
}

/** Trust of an observation as a ceiling input: anything not live counts as model. */
function obsInputTrust(set: ObsSet, seq: number): Trust {
  const o = liveObs(set, seq);
  return o === undefined ? "model" : effectiveTrust(o);
}

const isTypedUser = (o: Observation | undefined): o is Observation => o !== undefined && effectiveTrust(o) === "user";

// ---------------------------------------------------------------------------
// host config (logged as config records; replay reads the effective one)
// ---------------------------------------------------------------------------
export interface Config {
  verifiers: string[];
  detectors: string[];
  importance_threshold: number;
  /** spec v1 (section 11.2); all optional, so every v0 config record keeps its meaning. */
  ruleset?: number;
  subjects?: { id: string; names: string[] }[];
  correction_detectors?: string[];
  metrics?: { stale_window_days?: number; thresholds?: Record<string, number> };
}
export interface ConfigRecord { seq: number; payload: Config }

/** The config in effect for a record at seq: the latest config record before it. None means nothing is allowed. */
export function effectiveConfig(configs: readonly ConfigRecord[], seq: number): Config {
  const prior = configs.filter((c) => c.seq < seq).sort((a, b) => b.seq - a.seq)[0];
  return prior?.payload ?? { verifiers: [], detectors: [], importance_threshold: 1001 };
}

/**
 * The ruleset in effect for a record at seq (spec section 11.1): the highest
 * `ruleset` of any config record before it (absent counts as 0). It never goes
 * down, so a later config cannot switch the v1 rules back off.
 */
export function effectiveRuleset(configs: readonly { seq: number; payload: { ruleset?: number } }[], seq: number): number {
  return configs.filter((c) => c.seq < seq).reduce((m, c) => Math.max(m, c.payload.ruleset ?? 0), 0);
}

/** Whether a perfume at seq with this importance may change seeds. */
export function perfumeTakesEffect(configs: readonly ConfigRecord[], seq: number, importance: number): boolean {
  return importance >= effectiveConfig(configs, seq).importance_threshold;
}

// ---------------------------------------------------------------------------
// derivation
// ---------------------------------------------------------------------------
/**
 * Nature of content resting on cites under a logged ceiling. Content that is
 * not an entire cited message is agent-authored: interpreted or imagined, and
 * capped at model.
 */
export function deriveNature(set: ObsSet, content: string, cites: readonly number[], ceiling: Trust): Nature {
  const cited = cites.map((s) => liveObs(set, s) as Observation);
  const verbatim = cited.some((o) => wholeMessage(content, o.content));
  if (!verbatim) return { realm: cited.every((o) => o.channel === "model") ? "imagined" : "interpreted", trust: "model", status: "hypothesis" };
  const trust = minTrust([...cited.map(effectiveTrust), ceiling]);
  return { realm: "observed", trust, status: trust === "user" ? "fact" : "hypothesis" };
}

export function derivePerfume(set: ObsSet, content: string, cites: readonly number[], ceiling: Trust): Nature | { error: "cites.invalid" } {
  if (cites.length === 0 || cites.some((s) => !liveObs(set, s))) return { error: "cites.invalid" };
  return deriveNature(set, content, cites, ceiling);
}

// ---------------------------------------------------------------------------
// trust ceilings: computed once at write time and logged; replay reads them
// ---------------------------------------------------------------------------
export interface Activity {
  session: string;
  sources?: number[];
  recalled?: string[];
  sources_truncated?: boolean;
  source_floor?: Trust;
}

/** Ceiling for a perfume written at log position seq. seedTrust: trust of seeds at write time. */
export function perfumeCeiling(set: ObsSet, seq: number, activity: Activity, seedTrust: Record<string, Trust>): Trust {
  const ts: Trust[] = [];
  if (activity.sources) {
    for (const s of activity.sources) ts.push(obsInputTrust(set, s));
  } else {
    // Whole session so far. A tombstone's session is unknown, so every tombstoned
    // observation before this write counts as model, whatever session it was in.
    const all = [...Object.keys(set.observations).map(Number), ...set.retracted];
    const mine = all.filter((s) => s < seq && set.observations[String(s)]?.session === activity.session);
    // A loop, not push(...): a session has no limit on observations, and spreading that many arguments throws.
    for (const s of mine) ts.push(obsInputTrust(set, s));
    if ([...set.purged].some((p) => p < seq)) ts.push("model");
  }
  if (activity.recalled === undefined) ts.push("model");
  // Own entries only: a recalled id such as "constructor" is no seed, and an inherited member is no trust.
  else for (const id of activity.recalled) ts.push(Object.hasOwn(seedTrust, id) ? (seedTrust[id] as Trust) : "model");
  if (activity.source_floor) ts.push(activity.source_floor);
  else if (activity.sources_truncated) ts.push("model");
  return minTrust(ts);
}

/** One record in a dream's read range, as the host sees it when writing the dream record. */
export interface RangeRecord {
  seq: number;
  type: string;
  purged?: boolean;
  check?: string;
  perfume?: { content: string; cites: number[]; ceiling: Trust };
}

/** Records carrying no free text contribute nothing; any text-bearing record whose trust cannot be derived counts as model. */
function rangeRecordTrust(set: ObsSet, r: RangeRecord): Trust | undefined {
  if (r.purged || hasSeq(set.retracted, r.seq)) return "model";
  switch (r.type) {
    case "observation":
      return obsInputTrust(set, r.seq);
    case "perfume": {
      if (!r.perfume) return "model";
      const n = derivePerfume(set, r.perfume.content, r.perfume.cites, r.perfume.ceiling);
      return "error" in n ? "model" : n.trust;
    }
    case "dream":
      return "model"; // proposals are dream-authored text
    case "check":
      return r.check === "confirm_request" ? "model" : undefined; // the request text restates a proposal
    default:
      return undefined; // trace, retract, switch, purge, config: ids and settings only
  }
}

/** Ceiling for a dream batch: every record in its range and every base seed it was given. */
export function dreamCeiling(set: ObsSet, range: readonly RangeRecord[], baseSeedTrust: readonly Trust[]): Trust {
  const ts = range.map((r) => rangeRecordTrust(set, r)).filter((t): t is Trust => t !== undefined);
  return minTrust([...ts, ...baseSeedTrust]);
}

// ---------------------------------------------------------------------------
// reinforcement
// ---------------------------------------------------------------------------
export interface SeedState { kind: string; trust: Trust; realm?: Realm; content: string; sources: number[]; state: string; version: number }

/** An online perfume reinforces a seed only by re-citing the seed's own sources; it can never link the seed to new records. */
export function reinforces(seed: SeedState, content: string, cites: readonly number[], nature: Nature): boolean {
  return (
    seed.state === "active" &&
    seed.kind === "naming" &&
    seed.content === content &&
    seed.trust === nature.trust &&
    seed.realm === nature.realm &&
    cites.every((c) => seed.sources.includes(c))
  );
}

// ---------------------------------------------------------------------------
// dream changes
// ---------------------------------------------------------------------------
export interface Change {
  change_id: string;
  op: "create" | "update" | "invalidate";
  seed_id: string;
  base_version: number | null;
  target_content?: string;
  kind?: "naming" | "self" | "habit" | "other";
  content?: string;
  conditions?: Json[];
  evidence: number[];
  quotes?: number[];
  relevance?: number;
  contradicts?: number[];
  contradiction?: number;
}
export interface CheckRecord { salt?: string; payload: Record<string, Json> }
/** seq: the dream record's position, which selects the effective config. */
export interface Batch { batch_id: string; model: string; ceiling: Trust; seq: number }
export interface PromotionContext extends ObsSet {
  /**
   * Only the seeds named by the seed_id of a change in this batch, not every seed (the host builds it so): the
   * rules look a seed up by a change's seed_id alone (evaluateChange; checkConfirmation reads none), so other seeds
   * would change nothing. A seed_id with no entry here is target.missing.
   */
  seeds: Record<string, SeedState>;
  checks: Record<string, CheckRecord>;
  configs: ConfigRecord[];
}
export interface ChangeResult { verdict: "accepted" | "rejected" | "pending"; rule?: string; nature?: Nature }

const reject = (rule: string): ChangeResult => ({ verdict: "rejected", rule });

const PROPOSAL_KEYS = ["op", "seed_id", "base_version", "target_content", "kind", "content", "conditions", "evidence", "quotes", "contradicts"] as const;

/** The proposal a relevance check or confirmation request is bound to. */
export function proposalOf(c: Change): Json {
  const p: { [k: string]: Json } = {};
  for (const k of PROPOSAL_KEYS) {
    const v = c[k];
    if (v !== undefined) p[k] = v as unknown as Json;
  }
  return p;
}

/** What a contradiction verifier judges: the target as it is and the user's contradicting messages, never the new content. */
export function contradictionSubjectOf(c: Change): Json {
  return { seed_id: c.seed_id, base_version: c.base_version, target_content: c.target_content ?? null, contradicts: c.contradicts ?? [] };
}

/** Each quote: an evidence item that is a quotable typed user message. */
function quotesValid(ctx: PromotionContext, c: Change, qs: readonly number[] | undefined, min: number, distinct: boolean): boolean {
  if (qs === undefined || qs.length < min) return false;
  const seen: Observation[] = [];
  for (const q of qs) {
    const o = liveObs(ctx, q);
    if (!c.evidence.includes(q) || !isTypedUser(o) || !quotable(o.content)) return false;
    if (distinct && seen.some((p) => p.session === o.session || p.message_id === o.message_id)) return false;
    seen.push(o);
  }
  return true;
}

/** A host check record of the given kind, bound to this change, by a verifier allowed both when the check record and when the dream record were written. */
function checkValid(
  ctx: PromotionContext,
  batch: Batch,
  c: Change,
  seq: number | undefined,
  kind: "relevance" | "contradiction",
  label: string,
): boolean {
  if (seq === undefined) return false;
  const r = ctx.checks[String(seq)];
  const p = r?.payload;
  if (!r?.salt || !p || p.check !== kind || seq >= batch.seq) return false;
  if (p.batch_id !== batch.batch_id || p.change_id !== c.change_id) return false;
  const quotes = kind === "relevance" ? c.quotes : c.contradicts;
  if (canonicalize(p.quotes ?? null) !== canonicalize((quotes ?? []) as unknown as Json)) return false;
  const bound = kind === "relevance" ? p.proposal_commit === payloadCommit(r.salt, proposalOf(c)) : p.subject_commit === payloadCommit(r.salt, contradictionSubjectOf(c));
  if (!bound) return false;
  const verifier = String(p.verifier);
  const allowed = (at: number) => effectiveConfig(ctx.configs, at).verifiers.includes(verifier);
  if (!allowed(seq) || !allowed(batch.seq) || verifier === batch.model) return false;
  return p.label === label;
}

/** Nature granted by a promotion route: user trust, realm by verbatim match. */
function routeNature(ctx: PromotionContext, c: Change): Nature {
  const verbatim = c.evidence.some((s) => wholeMessage(c.content ?? "", (liveObs(ctx, s) as Observation).content));
  return verbatim ? { realm: "observed", trust: "user", status: "fact" } : { realm: "interpreted", trust: "user", status: "hypothesis" };
}

/** Deterministic rules for one dream change, in the order of spec/README.md section 5. */
export function evaluateChange(ctx: PromotionContext, batch: Batch, c: Change): ChangeResult {
  if (c.evidence.length === 0 || c.evidence.some((s) => !liveObs(ctx, s))) return reject("evidence.invalid");
  const seed = Object.hasOwn(ctx.seeds, c.seed_id) ? ctx.seeds[c.seed_id] : undefined;
  if (c.op === "create") {
    if (c.seed_id !== `${batch.batch_id}.${c.change_id}`) return reject("create.id");
  } else {
    if (!seed || seed.state !== "active") return reject("target.missing");
    if (c.target_content !== seed.content || c.base_version !== seed.version) return reject("target.content");
  }
  if (c.op === "update") {
    if (c.kind !== seed?.kind) return reject("update.kind");
    const evidence = new Set(c.evidence);
    if (!(seed as SeedState).sources.every((s) => evidence.has(s))) return reject("update.sources");
  }
  // Step 4, the user's decision of 2026-11-30 (effective ruleset >= 1, section 11.1): in a batch whose ceiling is
  // below user, a change to a user seed that passes the contradiction checks waits for the user's confirmation
  // (route B). A self / habit / other update needs nothing more: below a user ceiling step 6 allows only route B.
  const waits = c.op !== "create" && seed?.trust === "user" && batch.ceiling !== "user" && effectiveRuleset(ctx.configs, batch.seq) >= 1;
  if (c.op !== "create") {
    const target = seed as SeedState;
    if (target.trust === "user") {
      if (!quotesValid(ctx, c, c.contradicts, 1, false)) return reject("contradiction.quotes");
      // A reduce, not Math.max(...): a seed has no limit on sources, and spreading that many arguments throws.
      const newest = target.sources.reduce((m, s) => (s > m ? s : m), Number.NEGATIVE_INFINITY);
      if ((c.contradicts ?? []).some((q) => q <= newest)) return reject("contradiction.order");
      if (!checkValid(ctx, batch, c, c.contradiction, "contradiction", "contradicts")) return reject("contradiction.check");
    } else {
      const ceiling = minTrust([...c.evidence.map((s) => effectiveTrust(liveObs(ctx, s) as Observation)), batch.ceiling]);
      if (RANK[ceiling] < RANK[target.trust]) return reject(`${c.op}.trust`);
    }
    if (c.op === "invalidate") return { verdict: waits ? "pending" : "accepted" };
  }
  // Step 5. A naming update that waits keeps the nature derived under the batch ceiling: confirming it raises nothing.
  if (c.kind === "naming") return { verdict: waits ? "pending" : "accepted", nature: deriveNature(ctx, c.content ?? "", c.evidence, batch.ceiling) };
  if (c.evidence.some((s) => !isTypedUser(liveObs(ctx, s)))) return reject("promotion.trust");
  const nature = routeNature(ctx, c);
  if (c.quotes === undefined && c.relevance === undefined) return { verdict: "pending", nature };
  if (batch.ceiling !== "user") return reject("promotion.route");
  if (!quotesValid(ctx, c, c.quotes, 2, true)) return reject("promotion.quotes");
  if (!checkValid(ctx, batch, c, c.relevance, "relevance", "relevant")) return reject("promotion.relevance");
  return { verdict: "accepted", nature };
}

/** The only confirmation detector in v0: a deterministic check that the reply is exactly the request's code. */
export const CODE_MATCH = "code-match@1";
const KIND_NAME: Record<string, string> = { naming: "事实", self: "自我信念", habit: "习惯", other: "他者画像" };
const HASH_LINE = /\n确认码摘要：([0-9a-f]{64})$/u;
const DISPLAY = displayTable.ranges as [number, number, string][];

/** Display class of a code point under the pinned Unicode 15.0 table: "b" base, "m" mark, undefined escaped. */
export function displayClass(cp: number): string | undefined {
  let lo = 0;
  let hi = DISPLAY.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = DISPLAY[mid] as [number, number, string];
    if (cp < r[0]) hi = mid - 1;
    else if (cp > r[1]) lo = mid + 1;
    else return r[2];
  }
  return undefined;
}

/**
 * Escape one displayed field with an allow-list (spec/README.md section 5):
 * only code points the pinned Unicode 15.0 table marks as shown pass as
 * themselves (letters, digits, punctuation, symbols; combining marks after a
 * shown base, at most displayTable.max_marks in a row; U+0020 only between two
 * other code points and not right after another space); a backslash
 * becomes \\; everything else becomes a visible \u{XXXX}.
 */
export function escapeField(s: string): string {
  let out = "";
  let based = false;
  let marks = 0;
  const chars = Array.from(s);
  for (const [i, ch] of chars.entries()) {
    const cp = ch.codePointAt(0) ?? 0;
    const c = displayClass(cp);
    if (ch === "\\") {
      out += "\\\\";
      based = true;
      marks = 0;
    } else if (ch === " ") {
      // A space is shown only between two other code points and never right after another space.
      const shown = i > 0 && i < chars.length - 1 && chars[i - 1] !== " ";
      out += shown ? " " : "\\u{0020}";
      based = false;
      marks = 0;
    } else if (c === "b") {
      out += ch;
      based = true;
      marks = 0;
    } else if (c === "m" && based && marks < displayTable.max_marks) {
      out += ch;
      marks += 1;
    } else {
      out += `\\u{${cp.toString(16).toUpperCase().padStart(4, "0")}}`;
      based = false;
      marks = 0;
    }
  }
  return out;
}

/** sha256(request salt || UTF-8(JCS(code))): what the log keeps instead of the code. */
export function confirmCodeHash(salt: string, code: string): string {
  return payloadCommit(salt, code);
}

/**
 * Confirmation request templates (spec section 5): 2 is what a host writes;
 * 0 is the text written before v2, still accepted on replay and verify so
 * existing logs keep verifying. They differ only for `invalidate` (v2 adds a
 * `反证` line per counter-evidence message) and `naming` (v2 states that the
 * confirmed content is a hypothesis).
 */
export type ConfirmTemplate = 0 | 2;
/** v2 `种类` value of a naming proposal: only a naming update waiting at step 4 asks, and once confirmed its content is a hypothesis. */
const NAMING_V2 = "事实（确认后为假设）";

/**
 * Host template for a confirmation request, one field per line, every field
 * escaped. The UI shows the same fields with the code itself; the log keeps
 * this text, whose last line carries only the code's salted hash. `counter`
 * holds the contents of the change's `contradicts` messages, in that order
 * (`counterEvidence`); only the v2 invalidate request shows them. Required, so a
 * caller cannot drop the counter-evidence by leaving it out.
 */
export function renderConfirmText(batchId: string, c: Change, codeHash: string, counter: readonly string[], template: ConfirmTemplate = 2): string {
  const lines = [`确认 ${batchId}/${c.change_id}`];
  if (c.op === "invalidate") {
    // An invalidate (pending only at step 4) has no kind, content or conditions: the request shows what it would invalidate.
    lines.push("操作：失效", `原内容：「${escapeField(c.target_content ?? "")}」`);
    // v2: and the user's own words it rests on, so the request says why it asks.
    if (template === 2) for (const t of counter) lines.push(`反证：「${escapeField(t)}」`);
  } else {
    const kind = template === 2 && c.kind === "naming" ? NAMING_V2 : Object.hasOwn(KIND_NAME, c.kind ?? "") ? KIND_NAME[c.kind ?? ""] : undefined;
    lines.push(`种类：${kind ?? escapeField(String(c.kind))}`);
    if (c.op === "update") lines.push(`原内容：「${escapeField(c.target_content ?? "")}」`);
    lines.push(`新内容：「${escapeField(c.content ?? "")}」`, `条件：${escapeField(canonicalize((c.conditions ?? []) as Json))}`);
  }
  lines.push(`确认码摘要：${codeHash}`);
  return lines.join("\n");
}

/**
 * The contents of a change's `contradicts` messages, in order, as a request
 * shows them; undefined when one is purged or missing (then no request text
 * can match). A retracted message still has its text: whether the change can
 * still take effect is the switch's question (section 7), not the template's.
 */
export function counterEvidence(set: ObsSet, c: Change): string[] | undefined {
  const out: string[] = [];
  for (const s of c.contradicts ?? []) {
    const o = hasSeq(set.purged, s) ? undefined : set.observations[String(s)];
    if (o === undefined) return undefined;
    out.push(o.content);
  }
  return out;
}

/** The code hash a request text carries, if the text is exactly the escaped host template (v2, or v0 as older hosts wrote it) for this change. */
export function confirmCodeHashIn(batchId: string, c: Change, text: string, counter: readonly string[]): string | undefined {
  const h = HASH_LINE.exec(text)?.[1];
  if (h === undefined) return undefined;
  return text === renderConfirmText(batchId, c, h, counter, 2) || text === renderConfirmText(batchId, c, h, counter, 0) ? h : undefined;
}

/** Route B: is verdictSeq a valid confirmation of the pending change written in dream record batch.seq? */
export function checkConfirmation(ctx: PromotionContext, batch: Batch, change: Change, verdictSeq: number): { ok: boolean; rule?: string } {
  const v = ctx.checks[String(verdictSeq)]?.payload;
  if (!v || v.check !== "confirm_verdict") return { ok: false, rule: "confirm.verdict" };
  const reqSeq = Number(v.request);
  const r = ctx.checks[String(reqSeq)];
  const req = r?.payload;
  const counter = counterEvidence(ctx, change);
  const code =
    r?.salt !== undefined &&
    counter !== undefined &&
    req?.check === "confirm_request" &&
    req.batch_id === batch.batch_id &&
    req.change_id === change.change_id &&
    req.dream === batch.seq &&
    batch.seq < reqSeq &&
    reqSeq < verdictSeq &&
    req.proposal_commit === payloadCommit(r.salt, proposalOf(change))
      ? confirmCodeHashIn(batch.batch_id, change, String(req.text), counter)
      : undefined;
  if (code === undefined || r?.salt === undefined) return { ok: false, rule: "confirm.request" };
  const reply = liveObs(ctx, Number(v.reply));
  const replySeq = Number(v.reply);
  if (!isTypedUser(reply) || reply.reply_to !== reqSeq || replySeq <= reqSeq || replySeq >= verdictSeq) {
    return { ok: false, rule: "confirm.reply" };
  }
  if (v.detector !== CODE_MATCH) return { ok: false, rule: "confirm.detector" };
  // The reply must be exactly the code (after trimming); a reply that merely mentions it is not a confirmation.
  if (confirmCodeHash(r.salt, trimSpace(reply.content)) !== code) return { ok: false, rule: "confirm.code" };
  if (v.label !== "confirm") return { ok: false, rule: "confirm.label" };
  return { ok: true };
}

// ---------------------------------------------------------------------------
// host-assigned ids and retract targets
// ---------------------------------------------------------------------------
/** A dream record's ids: batch_id is b<n> for the n-th dream record, change_ids are c1, c2, ... in order. Anything else rejects the batch. */
export function checkBatchIds(batchNo: number, payload: { batch_id: string; changes: { change_id: string }[] }): { ok: boolean; rule?: string } {
  const ok = payload.batch_id === `b${batchNo}` && payload.changes.every((c, i) => c.change_id === `c${i + 1}`);
  return ok ? { ok: true } : { ok: false, rule: "batch.ids" };
}

/**
 * Verify view of batch ids: a batch whose ids break the rule is fine if the
 * writer rejected all of it (every change rejected with rule batch.ids);
 * otherwise verify reports duplicate_batch. An empty batch has no change to
 * mark rejected, so it must carry the host-assigned id (spec/README.md
 * section 1, dream).
 */
export function verifyBatchIds(
  batchNo: number,
  payload: { batch_id: string; changes: { change_id: string; verdict?: string; rule?: string }[] },
): "ok" | "duplicate_batch" {
  if (checkBatchIds(batchNo, payload).ok) return "ok";
  const wholeBatchRejected = payload.changes.length > 0 && payload.changes.every((c) => c.verdict === "rejected" && c.rule === "batch.ids");
  return wholeBatchRejected ? "ok" : "duplicate_batch";
}

/** A purge chain's id: pg<n> for the n-th purge chain. */
export function checkPurgeId(purgeNo: number, purgeId: string): boolean {
  return purgeId === `pg${purgeNo}`;
}

/** A retract may only name an earlier observation or perfume; anything else is bad_retract_target and has no effect. */
export function checkRetractTarget(log: readonly { seq: number; type: string }[], target: number, retractSeq: number): "ok" | "bad_retract_target" {
  if (target >= retractSeq) return "bad_retract_target";
  // A log indexed by seq (the usual case) needs no search: a scan per retract is quadratic over many retracts.
  const at = log[target];
  const t = (at?.seq === target ? at : log.find((e) => e.seq === target))?.type;
  return t === "observation" || t === "perfume" ? "ok" : "bad_retract_target";
}

// ---------------------------------------------------------------------------
// purge
// ---------------------------------------------------------------------------
/** A log record as verify sees it; a tombstone has tombstone: true and an empty payload. */
export interface LogEntry { seq: number; type: string; payload: Record<string, Json>; tombstone?: boolean }
export const PURGEABLE = new Set(["observation", "perfume", "trace", "check", "dream"]);
/** Purged text shorter than this (code points, after trimming) is not used for the content scan. */
export const MIN_SCAN_LENGTH = 8;
/** Most cascade entries one purge record may list; the rest go to continuation records. */
export const MAX_CASCADE_PER_RECORD = 256;

type Obj = Record<string, Json>;
const nums = (v: Json | undefined): number[] => (Array.isArray(v) ? v.map(Number) : []);
const objs = (v: Json | undefined): Obj[] => (Array.isArray(v) ? (v as Obj[]) : []);

/** The free-text fields of a record: what a content scan compares. */
export function textsOf(e: LogEntry): string[] {
  const p = e.payload;
  const out: string[] = [];
  if (e.type === "observation" && typeof p.content === "string") out.push(p.content);
  if (e.type === "perfume") {
    const c = (p.input as Obj | undefined)?.content;
    if (typeof c === "string") out.push(c);
  }
  if (e.type === "check" && typeof p.text === "string") out.push(p.text);
  if (e.type === "dream") for (const c of objs(p.changes)) if (typeof c.content === "string") out.push(c.content);
  return out;
}

function closure(
  log: readonly LogEntry[],
  producers: Record<string, number[]>,
  targets: readonly number[],
  withScan = true,
): { s: Set<number>; affected: Set<string> } {
  const bySeq = new Map(log.map((e) => [e.seq, e]));
  const scan = withScan
    ? targets
        .flatMap((t) => textsOf(bySeq.get(t) as LogEntry))
        .map(trimSpace)
        .filter((t) => Array.from(t).length >= MIN_SCAN_LENGTH)
    : [];
  const s = new Set(targets);
  let affected = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    affected = new Set(Object.keys(producers).filter((id) => (producers[id] ?? []).some((p) => s.has(p))));
    const producerSeqs = new Set([...affected].flatMap((id) => producers[id] ?? []));
    const purgedBatches = new Set(log.filter((e) => e.type === "dream" && s.has(e.seq)).map((e) => String(e.payload.batch_id)));
    for (const e of log) {
      if (s.has(e.seq) || !PURGEABLE.has(e.type)) continue;
      const p = e.payload;
      let hit = producerSeqs.has(e.seq) || textsOf(e).some((t) => scan.some((x) => t.includes(x)));
      if (e.type === "perfume") hit ||= nums((p.input as Obj | undefined)?.cites).some((x) => s.has(x));
      if (e.type === "trace") hit ||= objs(p.items).some((it) => affected.has(String(it.seed_id)));
      if (e.type === "dream") {
        // Rejected changes never took effect: they create no cause links (their text is still scanned).
        hit ||= objs(p.changes).some(
          (c) =>
            c.verdict !== "rejected" &&
            (nums(c.evidence).some((x) => s.has(x)) ||
            nums(c.quotes).some((x) => s.has(x)) ||
            nums(c.contradicts).some((x) => s.has(x)) ||
            (c.relevance !== undefined && s.has(Number(c.relevance))) ||
            (c.contradiction !== undefined && s.has(Number(c.contradiction))) ||
            affected.has(String(c.seed_id))),
        );
      }
      if (e.type === "check") {
        hit ||=
          purgedBatches.has(String(p.batch_id)) ||
          nums(p.quotes).some((x) => s.has(x)) ||
          (p.dream !== undefined && s.has(Number(p.dream))) ||
          (p.request !== undefined && s.has(Number(p.request))) ||
          (p.reply !== undefined && s.has(Number(p.reply))) ||
          // a correction check (spec section 11.10) rests on the user message and the model message it names
          (p.message !== undefined && s.has(Number(p.message))) ||
          (p.corrected !== undefined && s.has(Number(p.corrected)));
      }
      if (hit) {
        s.add(e.seq);
        grew = true;
      }
    }
  }
  affected = new Set(Object.keys(producers).filter((id) => (producers[id] ?? []).some((p) => s.has(p))));
  return { s, affected };
}

export function purgeCascade(
  log: readonly LogEntry[],
  producers: Record<string, number[]>,
  targets: readonly number[],
): { cascade: number[] } | { error: "purge.target" } {
  const bySeq = new Map(log.map((e) => [e.seq, e]));
  if (targets.some((t) => !PURGEABLE.has(bySeq.get(t)?.type ?? ""))) return { error: "purge.target" };
  const { s } = closure(log, producers, targets);
  const named = new Set(targets);
  return { cascade: [...s].filter((x) => !named.has(x)).sort((a, b) => a - b) };
}

/** Purge preview: what a purge of targets would clear, shown to the user before the purge is written. */
export function purgePreview(
  log: readonly LogEntry[],
  producers: Record<string, number[]>,
  targets: readonly number[],
): { cascade: number[]; seeds: string[] } | { error: "purge.target" } {
  const r = purgeCascade(log, producers, targets);
  if ("error" in r) return r;
  return { cascade: r.cascade, seeds: [...closure(log, producers, targets).affected].sort() };
}

export interface PurgePart {
  purge_id: string;
  part: number;
  parts?: number;
  targets?: number[];
  cascade: number[];
  reason?: string;
  requested_by?: string;
}

/** Split a purge into a head record and continuation records of at most `max` cascade entries each. */
export function planPurge(purgeId: string, targets: number[], cascade: number[], reason: string, requestedBy: string, max = MAX_CASCADE_PER_RECORD): PurgePart[] {
  const chunks: number[][] = [];
  for (let i = 0; i < cascade.length; i += max) chunks.push(cascade.slice(i, i + max));
  if (chunks.length === 0) chunks.push([]);
  return chunks.map((c, part) =>
    part === 0 ? { purge_id: purgeId, part, parts: chunks.length, targets, cascade: c, reason, requested_by: requestedBy } : { purge_id: purgeId, part, cascade: c },
  );
}

/** Join a purge chain back together; any missing or extra part makes it incomplete. */
export function mergePurgeChain(parts: readonly PurgePart[]): { targets: number[]; cascade: number[] } | { error: "incomplete_purge" } {
  const head = parts.find((p) => p.part === 0);
  const n = head?.parts;
  if (!head?.targets || n === undefined || parts.length !== n) return { error: "incomplete_purge" };
  const sorted = [...parts].sort((a, b) => a.part - b.part);
  if (sorted.some((p, i) => p.part !== i || p.purge_id !== head.purge_id)) return { error: "incomplete_purge" };
  return { targets: head.targets, cascade: sorted.flatMap((p) => p.cascade) };
}

interface Lineage {
  v: number;
  content: string | undefined;
  sources: Set<number> | undefined;
  kind: string | undefined;
  nature: Nature | undefined;
  active: boolean;
  /** Set for one seed (unknown state); every seed is also opaque once it predates a switch of a purged dream. */
  opaque: boolean;
  /** Seq of the record at which this entry entered the replay. */
  entered: number;
  producers: Set<number>;
  /** Ambiguous perfumes since the seed's version was last fixed that may have reinforced it. */
  amb: Set<number>;
  /** Of those, the ones not yet named as unverifiable (each is named once, by the first record that needed it). */
  pending: number[];
  /**
   * When the seed entered the projection: its creating perfume's seq, or for a dream create the applying switch's
   * seq plus a fraction for the change's position in the dream's changes; -Infinity when unknown.
   */
  born: number;
}

/** A live perfume the replay cannot attribute: it reinforced one of `cands`, or (when `mayCreate`) created an unreferenced p<k>. */
interface Ambiguous {
  cands: Set<string>;
  mayCreate: boolean;
}

/** What the payload-free closure check finds: proven offenders, and records whose closure it cannot decide. */
export interface CascadeCheck {
  offenders: number[];
  unverifiable: number[];
}

type LineageState = Pick<Lineage, "content" | "sources" | "kind" | "nature" | "active">;

const sameNature = (a: Nature | undefined, b: Nature) => a !== undefined && a.trust === b.trust && a.realm === b.realm && a.status === b.status;

/**
 * Live records that break closure of S0 = targets ∪ stored cascade, on the log
 * as it is after the purge (records in S0 are tombstones). A payload-free
 * replay of seed lineage, in log order (spec/README.md section 6):
 * - a live perfume creates or reinforces a seed only under every condition of
 *   section 4, judged with what the log says at that point: suggested_kind
 *   naming, importance at or above the threshold of the config then in force,
 *   cites that are observations not retracted before it; reinforcement also
 *   needs an active naming seed with the same content, the same derived
 *   nature and sources that include the cites;
 * - a seed id p<k> named by a live trace, non-rejected dream change or
 *   rollback proves perfume k created a seed;
 * - a retract deactivates, from its position on, the seeds that rest on the
 *   retracted observation, and the seed a retracted perfume created;
 * - a switch applying a live dream change and a rollback record what they
 *   replaced, so a rollback of either restores it; a switch applying a purged
 *   dream record makes every seed opaque (it keeps its last known state), and
 *   a rollback of it leaves a seed no live switch or rollback changed since
 *   as it is (the host rolls back only an unchanged seed, so its state is the
 *   one before the switch); any other rollback with nothing recorded, which
 *   an honest host does not write, makes the seeds it restores opaque with
 *   unknown state (they fit any perfume). After a rollback the host's
 *   retraction rules still hold: a seed resting on a retracted observation,
 *   or created by a retracted perfume, stays inactive;
 * - a live change a switch lists as applied is void (takes no effect) when
 *   any of its evidence was retracted before the switch;
 * - a perfume that fits several seeds reinforces the one that entered the
 *   projection first (section 4). A perfume after an opaque seed, not proven
 *   to have created p<k>, is ambiguous when an opaque naming seed it could
 *   match (one whose last known state it fits, or one whose state is unknown)
 *   entered the projection before the earliest certain match, or there is no
 *   certain match. Its candidates are those opaque seeds and that certain
 *   match (with no certain match it may instead have created an unreferenced
 *   p<k>). The replay does not guess: the perfume is neither a producer nor a
 *   source of taint, and each candidate counts it as a possible version;
 * - a version used by a live trace or dream base_version is checked against
 *   the seed's certain versions v and its possible versions a: at most v is
 *   explained; above v + a only a purged record can have produced it, so the
 *   seed is tainted; in between the record is unverifiable, and so are the
 *   ambiguous perfumes counted in a. A record whose seeds in between need
 *   more versions in total than the distinct ambiguous perfumes they count
 *   (each explains one version of one seed) misses in every attribution: it
 *   is an offender, and those perfumes stay unverifiable. Its total work is
 *   capped at 8 × the log length; a record that would exceed the cap stays
 *   unverifiable;
 * - a switch applying a change at base_version b fixes the version (the host
 *   applies it only at that version): b = v proves none of the counted
 *   perfumes reinforced the seed, which leaves their candidates (an ambiguous
 *   perfume left with one candidate and no create option reinforced that
 *   one); otherwise b is checked as above. The seed is then at b + 1 with no
 *   possible versions;
 * - a seed is also tainted by host-assigned id: p<k> for a purged perfume k,
 *   b<n>.<change_id> for a change a switch applied from the purged n-th dream
 *   record.
 * Offenders are live records with a cause edge into S0, live traces and
 * non-rejected dream changes on tainted seeds, certain live producers of
 * tainted seeds, and ambiguous perfumes whose candidates are all tainted with
 * no create option. An ambiguous perfume with some tainted candidates is
 * unverifiable. Unverifiable records exclude offenders. A perfume is compared
 * only with the seeds of its content and the opaque seeds whose state is
 * unknown, and a retract only with the seeds resting on its target, so the
 * replay no longer grows with the log times the number of seeds.
 *
 * The lineage replay reads only the log as it is after the purge (which
 * records are tombstones), never S0; S0 enters only through the cause edges
 * checked at the end. cascadeCheckChains uses this to replay once for every
 * purge chain of a log.
 */
export function cascadeCheck(log: readonly LogEntry[], targets: readonly number[], stored: readonly number[]): CascadeCheck {
  const s0 = new Set([...targets, ...stored]);
  const lineage = replayLineage(log);
  const out: number[] = [];
  for (const e of log) {
    if (s0.has(e.seq) || e.tombstone || !PURGEABLE.has(e.type)) continue;
    const c = causesOf(e, lineage);
    if (c.always || c.refs.some((x) => s0.has(x))) out.push(e.seq);
  }
  const offenders = out.sort((a, b) => a - b);
  const proven = new Set(offenders);
  return { offenders, unverifiable: [...lineage.unverifiable].filter((q) => !proven.has(q) && !s0.has(q)).sort((a, b) => a - b) };
}

/**
 * cascadeCheck for every purge chain of one log at once, each record given to
 * the first chain (in the order given) that reports it: `offenders` maps a
 * record to the first chain whose check proves it an offender, `unverifiable`
 * to the first chain whose check leaves it unverifiable. The same results as
 * calling cascadeCheck per chain, but the lineage replay runs once instead of
 * once per chain, and each record's cause edges are looked up in an index of
 * the chains' S0, so the cost no longer grows with the number of chains times
 * the log.
 */
export function cascadeCheckChains(
  log: readonly LogEntry[],
  chains: readonly { targets: readonly number[]; cascade: readonly number[] }[],
): { offenders: Map<number, number>; unverifiable: Map<number, number> } {
  const offenders = new Map<number, number>();
  const unverifiable = new Map<number, number>();
  if (chains.length === 0) return { offenders, unverifiable };
  const lineage = replayLineage(log);
  const holders = new Map<number, Set<number>>(); // record -> chains whose S0 names it
  chains.forEach((c, i) => {
    for (const q of [...c.targets, ...c.cascade]) {
      const h = holders.get(q) ?? new Set<number>();
      h.add(i);
      holders.set(q, h);
    }
  });
  const none = new Set<number>();
  // Chains in which a record is an offender, before removing those whose S0 names it: "all" for a cause that does
  // not depend on S0 (taint, a missing version), else the chains whose S0 holds a record it has a cause edge to.
  const hitBy = new Map<number, Set<number> | "all">();
  for (const e of log) {
    if (e.tombstone || !PURGEABLE.has(e.type)) continue;
    const c = causesOf(e, lineage);
    const before = hitBy.get(e.seq);
    if (c.always || before === "all") {
      hitBy.set(e.seq, "all");
      continue;
    }
    const hit = before ?? new Set<number>();
    for (const x of c.refs) for (const i of holders.get(x) ?? none) hit.add(i);
    if (hit.size > 0) hitBy.set(e.seq, hit);
  }
  /** The first chain not in any of `skip`: at most one step more than their total size. */
  const firstOutside = (skip: readonly ReadonlySet<number>[]): number | undefined => {
    for (let i = 0; i < chains.length; i++) if (!skip.some((s) => s.has(i))) return i;
    return undefined;
  };
  for (const [q, hit] of hitBy) {
    const own = holders.get(q) ?? none;
    const first = hit === "all" ? firstOutside([own]) : Math.min(...[...hit].filter((i) => !own.has(i)));
    if (first !== undefined && Number.isFinite(first)) offenders.set(q, first);
  }
  for (const q of lineage.unverifiable) {
    const hit = hitBy.get(q) ?? none;
    // An offender of every chain that does not name it is unverifiable in none.
    if (hit === "all") continue;
    const first = firstOutside([holders.get(q) ?? none, hit]);
    if (first !== undefined) unverifiable.set(q, first);
  }
  return { offenders, unverifiable };
}

/** What the lineage replay leaves for the cause-edge check: everything in cascadeCheck that does not depend on S0. */
interface LineageResult {
  /** Batch id (b<n> for the n-th dream record, tombstones included) -> that dream record's seq. */
  dreamOfBatch: Map<string, number>;
  tainted: Set<string>;
  /** Certain live producers of tainted seeds, and ambiguous perfumes whose candidates are all tainted. */
  producerOfTainted: Set<number>;
  missing: Set<number>;
  /** Records whose closure cannot be decided, before offenders and S0 are taken out. */
  unverifiable: Set<number>;
}

/**
 * The cause edges of a live record: `always` when it offends whatever S0 is
 * (a producer of a tainted seed, a record missing in every attribution, a
 * trace or non-rejected dream change on a tainted seed); else `refs`, the
 * records it rests on, any of which in S0 makes it an offender. A check rests
 * on the dream record of its batch.
 */
function causesOf(e: LogEntry, lineage: LineageResult): { always: boolean; refs: number[] } {
  const p = e.payload;
  const refs: number[] = [];
  const opt = (v: Json | undefined) => {
    if (v !== undefined) refs.push(Number(v));
  };
  let always = lineage.producerOfTainted.has(e.seq) || lineage.missing.has(e.seq);
  if (e.type === "perfume") refs.push(...nums((p.input as Obj | undefined)?.cites));
  if (e.type === "trace") always ||= objs(p.items).some((it) => lineage.tainted.has(String(it.seed_id)));
  if (e.type === "dream") {
    for (const c of objs(p.changes)) {
      if (c.verdict === "rejected") continue;
      always ||= lineage.tainted.has(String(c.seed_id));
      refs.push(...nums(c.evidence), ...nums(c.quotes), ...nums(c.contradicts));
      opt(c.relevance);
      opt(c.contradiction);
    }
  }
  if (e.type === "check") {
    const batch = lineage.dreamOfBatch.get(String(p.batch_id));
    if (batch !== undefined) refs.push(batch);
    refs.push(...nums(p.quotes));
    opt(p.dream);
    opt(p.request);
    opt(p.reply);
    // a correction check (spec section 11.10) rests on the user message and the model message it names
    opt(p.message);
    opt(p.corrected);
  }
  return { always, refs };
}

/** The lineage replay of cascadeCheck: reads the log as it is after the purge, never S0. */
function replayLineage(log: readonly LogEntry[]): LineageResult {
  const ordered = [...log].sort((a, b) => a.seq - b.seq);
  const bySeq = new Map(ordered.map((e) => [e.seq, e]));
  const batchOf = new Map(ordered.filter((e) => e.type === "dream").map((e, i) => [e.seq, `b${i + 1}`]));
  const live = ordered.filter((e) => !e.tombstone);
  const configs: ConfigRecord[] = live.filter((e) => e.type === "config").map((e) => ({ seq: e.seq, payload: e.payload as unknown as Config }));
  // Seed ids named by live records: p<k> named here proves perfume k created a seed.
  const named = new Set<string>();
  for (const e of live) {
    if (e.type === "trace") for (const it of objs(e.payload.items)) named.add(String(it.seed_id));
    if (e.type === "dream") for (const c of objs(e.payload.changes)) if (c.verdict !== "rejected") named.add(String(c.seed_id));
    if (e.type === "switch" && e.payload.op === "rollback") for (const x of Array.isArray(e.payload.applied) ? e.payload.applied : []) named.add(String(x));
  }
  const obs: ObsSet = {
    observations: Object.fromEntries(live.filter((e) => e.type === "observation").map((e) => [String(e.seq), e.payload as unknown as Observation])),
    retracted: new Set<number>(), // grows in log order
    purged: new Set(ordered.filter((e) => e.type === "observation" && e.tombstone).map((e) => e.seq)),
  };
  const retracted = obs.retracted as Set<number>;
  const seeds = new Map<string, Lineage>();
  const tainted = new Set<string>();
  const snapshots = new Map<string, LineageState | undefined>(); // `${switchSeq}:${seedId}` -> state before
  const newSeed = (over: Partial<Lineage>): Lineage => ({
    v: 1, content: undefined, sources: undefined, kind: undefined, nature: undefined,
    active: true, opaque: false, entered: current, producers: new Set(), amb: new Set(), pending: [], born: Number.NEGATIVE_INFINITY, ...over,
  });
  const purgedSwitches = new Set<number>(); // live switches that applied a purged dream record
  let lastPurgedSwitch = Number.NEGATIVE_INFINITY; // every seed that entered before it is opaque
  let current = Number.NEGATIVE_INFINITY; // seq of the record being replayed
  const isOpaque = (sd: Lineage) => sd.opaque || sd.entered < lastPurgedSwitch;
  const touched = new Map<string, number>(); // seed -> seq of the last live switch or rollback that changed it
  const stateOf = (sd: Lineage): LineageState => ({ content: sd.content, sources: sd.sources, kind: sd.kind, nature: sd.nature, active: sd.active });
  const known = (sd: Lineage) => sd.content !== undefined && sd.nature !== undefined && sd.sources !== undefined;
  // Indexes over the seeds now in `seeds`, so a perfume and a retract look only at the seeds they can concern instead
  // of every seed. A perfume fits only a naming seed with its content and a known state, or (when that seed is
  // opaque) a seed of kind naming or unknown whose state is unknown; a retract of t concerns only the seeds whose
  // sources hold t. Opacity and `active` are read at lookup time, so a purged switch still turns every older seed
  // opaque in O(1). Every assignment to a seed's kind, content, nature or sources goes through `put` or `reindex`.
  const byContent = new Map<string, Set<Lineage>>(); // naming seeds with a known state, by content
  const blank = new Set<Lineage>(); // seeds of kind naming or unknown whose state is unknown
  const bySource = new Map<number, Set<Lineage>>(); // observation or perfume seq -> seeds whose sources hold it
  const idOf = new Map<Lineage, string>();
  const rank = new Map<string, number>(); // seed id -> its position in `seeds` (a Map keeps a key's first position)
  const slotOf = new Map<Lineage, Set<Lineage>>();
  const sourcesOf = new Map<Lineage, Set<number>>(); // the sources each seed is filed under in bySource
  const unindex = (sd: Lineage) => {
    slotOf.get(sd)?.delete(sd);
    slotOf.delete(sd);
    for (const s of sourcesOf.get(sd) ?? []) bySource.get(s)?.delete(sd);
    sourcesOf.delete(sd);
  };
  const reindex = (sd: Lineage) => {
    unindex(sd);
    let slot: Set<Lineage> | undefined;
    if (!known(sd)) {
      if (sd.kind === "naming" || sd.kind === undefined) slot = blank;
    } else if (sd.kind === "naming") {
      const content = sd.content as string;
      slot = byContent.get(content) ?? new Set();
      byContent.set(content, slot);
    }
    if (slot) {
      slot.add(sd);
      slotOf.set(sd, slot);
    }
    if (sd.sources) {
      for (const s of sd.sources) {
        const holders = bySource.get(s) ?? new Set();
        holders.add(sd);
        bySource.set(s, holders);
      }
      sourcesOf.set(sd, sd.sources);
    }
  };
  /** seeds.set, keeping the indexes: the seed it replaces leaves them. */
  const put = (id: string, sd: Lineage) => {
    const old = seeds.get(id);
    if (old) {
      unindex(old);
      idOf.delete(old);
    }
    if (!rank.has(id)) rank.set(id, rank.size);
    seeds.set(id, sd);
    idOf.set(sd, id);
    reindex(sd);
  };
  /** Earlier in the projection (section 4); a tie goes to the seed first in `seeds`, as a stable sort over it would. */
  const enteredFirst = (a: Lineage, b: Lineage) => a.born < b.born || (a.born === b.born && (rank.get(idOf.get(a) ?? "") ?? 0) < (rank.get(idOf.get(b) ?? "") ?? 0));
  const ambiguous = new Map<number, Ambiguous>();
  const unverifiable = new Set<number>();
  const settle = (sd: Lineage) => {
    sd.amb = new Set();
    sd.pending = [];
  };
  const missing = new Set<number>(); // records missing from the cascade in every attribution
  let budget = 8 * log.length; // total union work the pigeonhole check may spend
  /** The seed versions record `at` uses: each explained, tainted, or open; open ones decide the record. */
  const check = (uses: readonly (readonly [string, number])[], at: number) => {
    const need = new Map<Lineage, number>(); // open seed -> versions above its certain ones
    for (const [x, version] of uses) {
      const sd = seeds.get(x);
      if (!sd || version > sd.v + sd.amb.size) tainted.add(x);
      else if (version > sd.v) need.set(sd, Math.max(need.get(sd) ?? 0, version - sd.v));
    }
    if (need.size === 0) return;
    // Pigeonhole over this record's seeds: each ambiguous perfume explains one version of one seed. Only possible
    // when the record needs more than any one seed's perfumes; the union costs the sum of their sizes, charged to
    // a budget linear in the log, so the whole check stays linear.
    const total = [...need.values()].reduce((a, b) => a + b, 0);
    let short = false;
    // A reduce, not Math.max(...): a trace or dream record may use any number of seeds.
    if (need.size > 1 && total > [...need.keys()].reduce((m, sd) => (sd.amb.size > m ? sd.amb.size : m), Number.NEGATIVE_INFINITY)) {
      const cost = [...need.keys()].reduce((a, sd) => a + sd.amb.size, 0);
      if (cost <= budget) {
        budget -= cost;
        const union = new Set<number>();
        for (const sd of need.keys()) for (const q of sd.amb) union.add(q);
        short = union.size < total;
      }
    }
    if (short) missing.add(at);
    else unverifiable.add(at);
    // The ambiguous perfumes so far could explain these versions; which of them did cannot be told.
    for (const sd of need.keys()) {
      for (const q of sd.pending) if (sd.amb.has(q)) unverifiable.add(q);
      sd.pending = [];
    }
  };
  /** b = v at a switch: none of x's ambiguous perfumes reinforced x. */
  const exclude = (x: string, sd: Lineage) => {
    for (const q of sd.amb) {
      const a = ambiguous.get(q);
      if (!a) continue;
      a.cands.delete(x);
      if (a.mayCreate || a.cands.size !== 1) continue;
      const [y] = [...a.cands];
      const target = y === undefined ? undefined : seeds.get(y);
      ambiguous.delete(q);
      if (!target) continue;
      target.v += 1;
      target.producers.add(q);
      target.amb.delete(q);
    }
    settle(sd);
  };
  for (const e of ordered) {
    const p = e.payload;
    current = e.seq;
    if (e.type === "retract" && !e.tombstone) {
      const t = Number(p.target);
      retracted.add(t);
      for (const sd of bySource.get(t) ?? []) sd.active = false;
      const created = seeds.get(`p${t}`);
      if (created) created.active = false;
    } else if (e.type === "perfume") {
      if (e.tombstone) {
        tainted.add(`p${e.seq}`);
        continue;
      }
      const input = p.input as Obj;
      const importance = (p.computed as Obj | undefined)?.importance;
      if (input.suggested_kind !== "naming" || typeof importance !== "number" || !perfumeTakesEffect(configs, e.seq, importance)) continue;
      const content = String(input.content);
      const cites = nums(input.cites);
      const id = `p${e.seq}`;
      const nature = derivePerfume(obs, content, cites, ((p.activity as Obj | undefined)?.ceiling ?? "model") as Trust);
      if ("error" in nature) {
        // A tombstoned cite leaves the effect unknown; a cite retracted before it means no effect.
        if (named.has(id)) put(id, newSeed({ opaque: true, kind: "naming", producers: new Set([e.seq]), born: e.seq }));
        continue;
      }
      if (named.has(id)) {
        put(id, newSeed({ content, sources: new Set(cites), kind: "naming", nature, producers: new Set([e.seq]), born: e.seq }));
        continue;
      }
      const fits = (sd: Lineage) =>
        sd.active && sd.kind === "naming" && sd.content === content && sameNature(sd.nature, nature) && cites.every((c) => sd.sources?.has(c));
      // Only seeds with this content can fit; opaque seeds whose state is unknown are in `blank`.
      const same = byContent.get(content) ?? new Set<Lineage>();
      // Several fitting seeds: the one that entered the projection first is reinforced (section 4).
      let certain: Lineage | undefined;
      for (const sd of same) if (!isOpaque(sd) && fits(sd) && (certain === undefined || enteredFirst(sd, certain))) certain = sd;
      // An opaque seed a live record still references was not changed by the purged record (a complete purge
      // removes every producer and citer of a seed it affects), so its last known state still holds: only a
      // perfume that fits that state can have reinforced it. Opaque seeds whose state is unknown fit anything.
      // Only an opaque seed that entered the projection before the earliest certain match can take precedence.
      const bound = certain?.born ?? Number.POSITIVE_INFINITY;
      const opaqueFits = [
        ...[...same].filter((sd) => isOpaque(sd) && fits(sd) && sd.born < bound),
        ...[...blank].filter((sd) => isOpaque(sd) && sd.active && sd.born < bound),
      ];
      if (opaqueFits.length > 0) {
        // Ambiguous: an earlier opaque seed may still fit, or may have changed so that the certain match (or,
        // with none, a new p<k>) took the perfume. The replay records the candidates and does not guess.
        const fitting = new Set<Lineage>(opaqueFits);
        if (certain) fitting.add(certain);
        const cands = new Set([...fitting].map((sd) => idOf.get(sd) as string));
        ambiguous.set(e.seq, { cands, mayCreate: certain === undefined });
        for (const sd of fitting) {
          sd.amb.add(e.seq);
          sd.pending.push(e.seq);
        }
      } else if (certain) {
        certain.v += 1;
        certain.producers.add(e.seq);
      } else {
        put(id, newSeed({ content, sources: new Set(cites), kind: "naming", nature, producers: new Set([e.seq]), born: e.seq }));
      }
    } else if (e.type === "trace" && !e.tombstone) {
      check(objs(p.items).map((it) => [String(it.seed_id), Number(it.version)] as const), e.seq);
    } else if (e.type === "dream" && !e.tombstone) {
      const based = objs(p.changes).filter((c) => c.verdict !== "rejected" && c.base_version !== null && c.base_version !== undefined);
      check(based.map((c) => [String(c.seed_id), Number(c.base_version)] as const), e.seq);
    } else if (e.type === "switch" && !e.tombstone && p.op === "switch") {
      const d = Number(p.target);
      const applied = Array.isArray(p.applied) ? p.applied.map(String) : [];
      const dream = bySeq.get(d);
      if (!dream || dream.tombstone) {
        for (const cid of applied) tainted.add(`${batchOf.get(d) ?? ""}.${cid}`);
        // No snapshot: a rollback of this switch finds a seed unchanged since, so its current state is the one before.
        purgedSwitches.add(e.seq);
        lastPurgedSwitch = e.seq; // every seed existing now becomes opaque, in O(1)
        continue;
      }
      const batchCeiling = (dream.payload.ceiling ?? "model") as Trust;
      const changes = objs(dream.payload.changes);
      // Changes take effect in the dream's changes order, whatever the order of `applied` (section 4).
      for (const [i, c] of changes.entries()) {
        if (!applied.includes(String(c.change_id))) continue;
        const x = String(c.seed_id);
        const evidence = nums(c.evidence);
        // Evidence retracted before the switch: the change is void (`evidence.invalid`); the seed stays as it was.
        if (evidence.some((s) => retracted.has(s))) continue;
        const before = seeds.get(x);
        snapshots.set(`${e.seq}:${x}`, before ? stateOf(before) : undefined);
        touched.set(x, e.seq);
        const kind = typeof c.kind === "string" ? c.kind : before?.kind;
        const content = typeof c.content === "string" ? c.content : undefined;
        const nature =
          kind === "naming" && content !== undefined && evidence.every((s) => obs.observations[String(s)] !== undefined && !retracted.has(s))
            ? deriveNature(obs, content, evidence, batchCeiling)
            : undefined;
        if (c.op === "create") {
          const born = e.seq + i / (changes.length + 1);
          put(x, newSeed({ content, sources: new Set(evidence), kind: kind ?? "naming", nature, producers: new Set([d]), born }));
          continue;
        }
        let sd = before;
        if (!sd) {
          sd = newSeed({ v: 0, opaque: true });
          put(x, sd);
        }
        const base = Number(c.base_version);
        if (base === sd.v) exclude(x, sd);
        else {
          check([[x, base]], d);
          settle(sd);
        }
        sd.v = base + 1;
        if (c.op === "update") {
          Object.assign(sd, { content, sources: new Set(evidence), nature });
          reindex(sd);
        }
        if (c.op === "invalidate") sd.active = false;
        sd.producers.add(d);
      }
    } else if (e.type === "switch" && !e.tombstone && p.op === "rollback") {
      const target = Number(p.target);
      for (const x of Array.isArray(p.applied) ? p.applied.map(String) : []) {
        const sd = seeds.get(x);
        if (!sd) continue;
        sd.v += 1;
        const key = `${target}:${x}`;
        const replaced = stateOf(sd); // a rollback of this rollback restores it
        if (snapshots.has(key)) {
          const prev = snapshots.get(key);
          if (prev === undefined) sd.active = false; // rolling back a create
          else Object.assign(sd, prev);
        } else if (!(purgedSwitches.has(target) && (touched.get(x) ?? -1) < target)) {
          // Nothing recorded and not provably unchanged (an honest host lists only seeds the target changed): the
          // restored state is unknown, so the seed fits any perfume rather than its stale content.
          Object.assign(sd, { opaque: true, content: undefined, sources: undefined, nature: undefined });
        }
        reindex(sd);
        // The host's retraction rules hold after a rollback too (spec sections 4 and 7): a restored seed resting on a retracted
        // observation, or created by a retracted perfume, stays inactive.
        const creator = /^p(\d+)$/.exec(x);
        if ([...(sd.sources ?? [])].some((s) => retracted.has(s)) || (creator && retracted.has(Number(creator[1])))) sd.active = false;
        touched.set(x, e.seq);
        snapshots.set(`${e.seq}:${x}`, replaced);
      }
    }
  }
  const producerOfTainted = new Set([...tainted].flatMap((x) => [...(seeds.get(x)?.producers ?? [])]));
  for (const [q, a] of ambiguous) {
    const hit = [...a.cands].filter((x) => tainted.has(x)).length;
    if (hit === 0) continue;
    // It reinforced one of its candidates: certainly a producer of a tainted seed only if all are tainted.
    if (!a.mayCreate && hit === a.cands.size) producerOfTainted.add(q);
    else unverifiable.add(q);
  }
  const dreamOfBatch = new Map([...batchOf].map(([seq, batch]) => [batch, seq]));
  return { dreamOfBatch, tainted, producerOfTainted, missing, unverifiable };
}

/** Live records proven to break closure of S0 (see cascadeCheck). */
export function cascadeOffenders(log: readonly LogEntry[], targets: readonly number[], stored: readonly number[]): number[] {
  return cascadeCheck(log, targets, stored).offenders;
}

/**
 * cascade_mismatch when a live record is proven to break closure; otherwise
 * cascade_unverifiable when the replay meets an ambiguity it cannot decide
 * (informational: the purge's completeness cannot be proven after the fact);
 * otherwise ok. See cascadeCheck.
 */
export function verifyCascade(
  log: readonly LogEntry[],
  targets: readonly number[],
  stored: readonly number[],
): "ok" | "cascade_mismatch" | "cascade_unverifiable" {
  const r = cascadeCheck(log, targets, stored);
  if (r.offenders.length > 0) return "cascade_mismatch";
  return r.unverifiable.length > 0 ? "cascade_unverifiable" : "ok";
}

/**
 * Crash recovery: the host runs this on start, before any other write and
 * before completing tombstones. If the
 * last purge chain is missing parts, recompute its cascade over the prefix
 * before the head and return the continuation records still to be written.
 */
export function recoverPurgeChain(
  prefix: readonly LogEntry[],
  producers: Record<string, number[]>,
  written: readonly PurgePart[],
  max = MAX_CASCADE_PER_RECORD,
): { missing: PurgePart[] } | { error: "purge.unrecoverable" } {
  const head = written.find((p) => p.part === 0);
  if (!head?.targets || head.parts === undefined) return { error: "purge.unrecoverable" };
  // Recovery recomputes from payloads, so it must run before any tombstone of this chain is written.
  const named = new Set([...head.targets, ...written.flatMap((w) => w.cascade)]);
  if (prefix.some((e) => e.tombstone && named.has(e.seq))) return { error: "purge.unrecoverable" };
  const r = purgeCascade(prefix, producers, head.targets);
  if ("error" in r) return { error: "purge.unrecoverable" };
  const plan = planPurge(head.purge_id, head.targets, r.cascade, head.reason ?? "", head.requested_by ?? "", max);
  if (plan.length !== head.parts) return { error: "purge.unrecoverable" };
  for (const w of written) {
    if (canonicalize(w as unknown as Json) !== canonicalize(plan[w.part] as unknown as Json)) return { error: "purge.unrecoverable" };
  }
  const have = new Set(written.map((w) => w.part));
  return { missing: plan.filter((p) => !have.has(p.part)) };
}
