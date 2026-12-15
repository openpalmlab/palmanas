// Log layer (P1a): the append-only, hash-chained event log that is the single
// source of truth. See spec/README.md sections 1, 2, 6 and 7.
import { canonicalize, sha256Hex } from "../jcs.js";
import type { Json } from "../jcs.js";
import { lineObject } from "./line.js";
import type { LogEntry } from "./types.js";

export { LogError } from "./errors.js";
export type { LogErrorCode } from "./errors.js";
export * from "./types.js";
export { assertNs, listSegments, nsDir, segmentName } from "./layout.js";
export { breakLock } from "./lock.js";
export type { LockInfo } from "./lock.js";
export { MAX_LINE_BYTES, parseLine, serializeLine } from "./line.js";
export { loadNamespace, readLog } from "./reader.js";
export { DEFAULT_MAX_LINES_PER_SEGMENT, LogWriter, planPurgeParts } from "./writer.js";
export type { PendingPurge, PurgeRequest, WriterOptions } from "./writer.js";
export { checkCitation, citeEntries, formatCitation, parseCitation, resolveCitation } from "./citation.js";
export type { Citation, CitationResult } from "./citation.js";
export { verifyLog } from "./verify.js";
export { eventTime, occurredAtOk } from "./event-time.js";
export type { ExtensionReport, Finding, LogVerifyResult, Notice, ProjectionVerifyResult, SkippedCheck, VerifyExtension, VerifyOptions, VerifyReport, VerifyResult } from "./verify.js";

/**
 * Canonical export digest of a log: sha256 over JCS of the stored lines in seq
 * order. It does not depend on how the log is split into segments.
 */
export function logDigest(entries: readonly LogEntry[]): string {
  return sha256Hex(canonicalize(entries.map((e) => lineObject(e)) as Json));
}
