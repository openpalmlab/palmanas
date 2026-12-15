// Citations <ns>:<segment>#L<start>-L<end>@<sha8> (spec/README.md section 2).
import { citationSha8 } from "../jcs.js";
import { readLog } from "./reader.js";
import { citationSchemaOk } from "./schema.js";
import type { LogEntry } from "./types.js";

export interface Citation {
  ns: string;
  segment: string;
  start: number;
  end: number;
  sha8: string;
}

export type CitationResult =
  | { result: "ok"; entries: LogEntry[] }
  | { result: "purged"; entries: LogEntry[]; purged_lines: number[] }
  | { result: "mismatch" | "not_found" | "bad_citation" };

const PARTS = /^([a-z0-9][a-z0-9-]{0,62}):([0-9]{6}\.jsonl)#L([1-9][0-9]*)-L([1-9][0-9]*)@([0-9a-f]{8})$/;

/** null for a malformed citation (pattern, leading zeros, start > end). */
export function parseCitation(text: string): Citation | null {
  if (!citationSchemaOk(text)) return null;
  const m = PARTS.exec(text);
  if (!m) return null;
  const [, ns, segment, a, b, sha8] = m as unknown as [string, string, string, string, string, string];
  if (BigInt(a) > BigInt(b)) return null;
  const start = Number(a);
  const end = Number(b);
  // Beyond 2^53 a line number cannot be represented exactly, and no segment that long exists.
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return { ns, segment, start: Number.MAX_SAFE_INTEGER, end: Number.MAX_SAFE_INTEGER, sha8 };
  return { ns, segment, start, end, sha8 };
}

export function formatCitation(c: Citation): string {
  return `${c.ns}:${c.segment}#L${c.start}-L${c.end}@${c.sha8}`;
}

/** Citation of entries that sit on consecutive lines of one segment. */
export function citeEntries(ns: string, entries: readonly LogEntry[]): string {
  const [first] = entries;
  if (!first) throw new RangeError("a citation covers at least one record");
  entries.forEach((e, i) => {
    if (e.segment !== first.segment || e.line !== first.line + i) throw new RangeError("cited records must be consecutive lines of one segment");
  });
  const sha8 = citationSha8(entries.map((e) => e.header.payload_commit));
  return formatCitation({ ns, segment: first.segment, start: first.line, end: first.line + entries.length - 1, sha8 });
}

/** Check a citation against already-read entries of its namespace. */
export function checkCitation(text: string, ns: string, entries: readonly LogEntry[]): CitationResult {
  const c = parseCitation(text);
  if (!c) return { result: "bad_citation" };
  if (c.ns !== ns) return { result: "not_found" };
  const inSeg = entries.filter((e) => e.segment === c.segment);
  if (inSeg.length === 0 || c.end > inSeg.length) return { result: "not_found" };
  const range = inSeg.slice(c.start - 1, c.end);
  if (citationSha8(range.map((e) => e.header.payload_commit)) !== c.sha8) return { result: "mismatch" };
  const purged_lines = range.filter((e) => e.kind === "tombstone").map((e) => e.line);
  return purged_lines.length > 0 ? { result: "purged", entries: range, purged_lines } : { result: "ok", entries: range };
}

/** Resolve a citation by reading its namespace under root. */
export function resolveCitation(root: string, text: string): CitationResult {
  const c = parseCitation(text);
  if (!c) return { result: "bad_citation" };
  return checkCitation(text, c.ns, readLog(root, c.ns));
}
