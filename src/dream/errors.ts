import type { ConditionErrorCode } from "../conditions/index.js";

export type DreamErrorCode =
  /** The backend's model id is not `name@n`. */
  | "backend.model"
  /** The backend threw or rejected. */
  | "backend.failed"
  /** The backend's output does not fit the proposal schema (proposal.ts). */
  | "output.schema"
  /** The read range is not within the log, or the base seeds asked for are not in the projection or too many to list. */
  | "input.invalid"
  /** The input for one backend call is over `maxInputBytes`: nothing was sent; narrow the range or base seeds. */
  | "input.too_large"
  /** A purge is unfinished (`writer.pendingPurge`): its records must not reach the backend; finish it first. */
  | "purge.pending"
  /** Another dream run is in progress on the same writer. */
  | "busy"
  /** The log refused or failed a write (LogError as cause). */
  | "log.write";

/** Why an output failed `output.schema`: a closed list, so a diagnostic never carries text the model chose. */
export const SCHEMA_REASONS = [
  /** The output could not be copied as JSON data (a circular object, say). */
  "json",
  /** The backend returned text that is not one JSON value (prose, a code fence). */
  "text",
  /** A value of the wrong JSON type, or a required field missing. */
  "type",
  /** An array with too few or too many items. */
  "count",
  /** A string out of its length bounds. */
  "length",
  /** Not a log seq (a non-negative safe integer). */
  "seq",
  /** A seq listed twice. */
  "duplicate",
  /** Not one of the allowed values (op, kind). */
  "enum",
  /** `target` is not a seed id. */
  "id",
  /** `conditions`, or a habit's `trigger`, fail the condition language. */
  "conditions",
  /** Two of `content`, `belief` and `habit` given together, or `evidence` or `conditions` beside `habit`. */
  "exclusive",
  /** `belief` on a kind other than self or other, or `habit` on a create of a kind other than habit. */
  "kind",
] as const;
export type SchemaReason = (typeof SCHEMA_REASONS)[number];

/**
 * Where and why an output failed `output.schema`. `path` is built from fixed field names and indices only, e.g.
 * `proposals[3].kind`, `proposals[0].belief.aspect` or `proposals[1].habit.episodes[2].outcome` (`(other)` if that
 * ever failed to hold), so it is safe to log.
 */
export interface SchemaDiagnostic {
  path: string;
  reason: SchemaReason;
  /** With reason `conditions`: the condition language's error code (`CONDITION_ERROR_CODES`), never the value or key that failed. */
  code?: ConditionErrorCode;
}

/**
 * A dream round that failed. Whatever failed, the projection is as it was
 * before that round: no switch of it was written. A run returns as soon as a
 * round is written, so no round of the same run precedes the failed one.
 */
export class DreamError extends Error {
  constructor(
    readonly code: DreamErrorCode,
    message: string,
    options?: { cause?: unknown },
    /** Set for `output.schema`. */
    readonly diagnostic?: SchemaDiagnostic,
  ) {
    super(`${code}: ${message}`, options);
    this.name = "DreamError";
  }
}
