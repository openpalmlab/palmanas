// TypeScript shapes of log records (spec/log-record.schema.json). The schema is the
// authority: every record is validated against it on write and on read, so these
// types only describe what validation already guarantees.

/**
 * The version the writer writes (spec section 1: only the current one); 2 since section 12.1 (occurred_at). Readers
 * accept every version up to it ({1, 2} in the schema); the migration v1 -> v2 is the identity, since a version-1
 * record has no occurred_at.
 */
export const SCHEMA_VERSION = 2;

export const RECORD_TYPES = ["observation", "perfume", "trace", "retract", "check", "dream", "switch", "purge", "config"] as const;
export type RecordType = (typeof RECORD_TYPES)[number];

export type Channel = "user" | "tool" | "file" | "web" | "model";

export interface Header {
  schema_version: number;
  seq: number;
  ts: string;
  type: RecordType;
  ns: string;
  payload_commit: string;
  prev: string | null;
  hash: string;
}

export interface ObservationPayload {
  channel: Channel;
  session: string;
  content: string;
  input_mode?: "typed" | "pasted" | "forwarded" | "attachment" | "unknown";
  message_id?: string;
  reply_to?: number;
  source?: string;
  /**
   * Spec section 12.1: when the content was produced at its source, set by the host's sense adapter from the
   * source's metadata. Only in schema_version 2 records; never later than the record's ts (the writer refuses it,
   * verify reports bad_occurred_at). Read it through `eventTime`.
   */
  occurred_at?: string;
}

export interface PerfumeInput {
  content: string;
  cites: number[];
  /** `other` is added by spec v1 (section 11.4): logged as dream input only, never a seed. */
  suggested_kind: "naming" | "self" | "habit" | "other";
  used_refs?: string[];
}

export interface PerfumePayload {
  input: PerfumeInput;
  activity: {
    kind: "turn" | "tool_call";
    session: string;
    ceiling: Channel;
    recalled?: string[];
    sources?: number[];
    sources_truncated?: true;
    source_floor?: Channel;
  };
  computed: { importance: number; importance_fn: string; contradicts?: string[]; contradiction_fn?: string };
}

/** `referenced` (spec v1): a self belief cited by manas_refs or a seed returned in the others column. */
export type TraceOutcome = "activated" | "hit_not_activated" | "budget_exhausted" | "seed_cap_exceeded" | "conditions_invalid" | "written" | "referenced";

/** Spec v1 (section 11.6): absent for a main-result candidate. */
export type TraceRole = "habit" | "belief" | "other";

export interface TraceItem {
  seed_id: string;
  version: number;
  outcome: TraceOutcome;
  manas_adjusted?: boolean;
  role?: TraceRole;
  /** Coalesced records only: how many of the merged traces had this item. */
  count?: number;
}

/**
 * One trace (session required, no coalesced, items without count) or a coalesced count record
 * (coalesced required, no session, no query_digest, every item with count); the schema enforces which.
 */
export interface TracePayload {
  op: "recall" | "perfume" | "dream";
  session?: string;
  items: TraceItem[];
  mode?: "raw" | "manas" | "audited";
  query_digest?: string;
  coalesced?: { count: number; from_ts: string; to_ts: string; dropped?: number };
}

export interface RetractPayload {
  target: number;
  reason: "user_request" | "incorrect" | "superseded" | "policy";
  requested_by: "user" | "host";
}

export type CheckPayload =
  | {
      check: "relevance";
      batch_id: string;
      change_id: string;
      proposal_commit: string;
      quotes: number[];
      verifier: string;
      label: "relevant" | "not_relevant" | "unclear";
    }
  | {
      check: "contradiction";
      batch_id: string;
      change_id: string;
      subject_commit: string;
      quotes: number[];
      verifier: string;
      label: "contradicts" | "consistent" | "unclear";
    }
  | { check: "confirm_request"; batch_id: string; change_id: string; dream: number; proposal_commit: string; text: string }
  | { check: "confirm_verdict"; request: number; reply: number; detector: string; label: "confirm" | "deny" | "unclear" };

export interface DreamChange {
  change_id: string;
  op: "create" | "update" | "invalidate";
  seed_id: string;
  base_version: number | null;
  evidence: number[];
  verdict: "accepted" | "rejected" | "pending";
  target_content?: string;
  /** `other` is added by spec v1 (section 11.4), as in spec/log-record.schema.json. */
  kind?: "naming" | "self" | "habit" | "other";
  content?: string;
  conditions?: unknown[];
  quotes?: number[];
  relevance?: number;
  contradicts?: number[];
  contradiction?: number;
  rule?: string;
}

export interface DreamPayload {
  batch_id: string;
  base_switch: number | null;
  range: { from_seq: number; to_seq: number };
  model: string;
  ceiling: Channel;
  changes: DreamChange[];
  base_seeds?: string[];
}

export interface SwitchPayload {
  op: "switch" | "rollback";
  target: number;
  applied: string[];
  voided: string[];
  confirmations?: { change_id: string; verdict: number }[];
}

export interface PurgePayload {
  purge_id: string;
  part: number;
  cascade: number[];
  parts?: number;
  targets?: number[];
  reason?: "user_request" | "legal" | "policy";
  requested_by?: "user" | "host";
}

/** A named other (spec v1 section 11.2); the writer checks the rules the schema cannot state (config.subjects). */
export interface ConfigSubject {
  id: string;
  names: string[];
}

export interface ConfigPayload {
  verifiers: string[];
  detectors: string[];
  importance_threshold: number;
  /** Spec v1 (section 11.1); absent counts as 0. */
  ruleset?: number;
  /** Spec v1 (section 11.2). */
  subjects?: ConfigSubject[];
  /** Spec v1 (section 11.10). */
  correction_detectors?: string[];
  /** Spec v1 (section 11.11): per-mille thresholds. */
  metrics?: {
    stale_window_days?: number;
    thresholds?: { stale_belief?: number; contradiction_ignored?: number; correction_recurrence?: number; self_citation?: number };
  };
}

export interface PayloadByType {
  observation: ObservationPayload;
  perfume: PerfumePayload;
  trace: TracePayload;
  retract: RetractPayload;
  check: CheckPayload;
  dream: DreamPayload;
  switch: SwitchPayload;
  purge: PurgePayload;
  config: ConfigPayload;
}

/** Where a record sits: segment file name and 1-based line inside it. */
export interface Location {
  segment: string;
  line: number;
}

/** A live record as read back: header, salt and payload, plus its location. */
export type LiveEntry = {
  [T in RecordType]: Location & { kind: "live"; type: T; seq: number; header: Header & { type: T }; salt: string; payload: PayloadByType[T] };
}[RecordType];

/** A purged record: the header survives, payload and salt are gone. */
export interface TombstoneEntry extends Location {
  kind: "tombstone";
  type: RecordType;
  seq: number;
  header: Header;
  purgedBy: number;
}

export type LogEntry = LiveEntry | TombstoneEntry;

/** Spec section 6: only these types may be purged. */
export const PURGEABLE: ReadonlySet<RecordType> = new Set<RecordType>(["observation", "perfume", "trace", "check", "dream"]);
/** Spec section 6: one purge record lists at most this many cascade entries. */
export const MAX_CASCADE_PER_RECORD = 256;
