// Errors raised by the log layer. Every refusal carries a stable code so callers
// (and tests) can tell a refused write from a broken log.

export type LogErrorCode =
  | "ns.invalid" // namespace is not a lowercase slug (spec/README.md section 1)
  | "lock.held" // another writer holds the namespace lock (section 7)
  | "lock.not_held" // the writer was closed or lost its lock file
  | "line.malformed" // a stored line fails the strict reader or the schema
  | "log.corrupt" // seq / prev / hash chain or segment layout broken: no writes
  | "record.invalid" // a record to append fails the schema
  | "record.type" // this API cannot write that record type
  | "retract.target" // retract names something other than an earlier observation / perfume
  | "batch.ids" // dream ids are not the host-assigned b<n> / c1.. sequence
  | "purge.target" // purge names a missing, live-less, later or unpurgeable record
  | "purge.cascade" // cascade not ascending, overlaps targets, or names an unpurgeable record
  | "purge.pending" // an incomplete purge chain must be completed before other writes
  | "purge.unrecoverable" // the written part of a chain does not match the completion plan
  | "segment.full" // segment numbering would exceed 999999
  | "io.failed" // a file operation failed; nothing was half-applied, the call can be retried
  | "writer.failed"; // a failed append could not be rolled back: close and reopen the namespace

export class LogError extends Error {
  constructor(
    readonly code: LogErrorCode,
    message: string,
    readonly where?: { segment: string; line: number },
    options?: { cause?: unknown },
  ) {
    super(where ? `${code}: ${message} (${where.segment}#L${where.line})` : `${code}: ${message}`, options);
    this.name = "LogError";
  }
}
