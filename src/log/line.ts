// One segment line: split, strict-read, schema-check, and build / serialize.
import { canonicalize, headerHash, payloadCommit } from "../jcs.js";
import type { Json } from "../jcs.js";
import { parseStrict, StrictJsonError } from "../strict-json.js";
import { lineSchemaError } from "./schema.js";
import { SCHEMA_VERSION } from "./types.js";
import type { Header, LogEntry, Location, PayloadByType, RecordType } from "./types.js";

/** Lines over this many bytes are rejected before parsing (spec section 1). */
export const MAX_LINE_BYTES = 1024 * 1024;

const LF = 0x0a;
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Split segment bytes into LF-terminated lines. A trailing piece without LF is an
 * uncommitted (torn) append: readers ignore it, the writer truncates it.
 */
export function splitLines(data: Uint8Array): { lines: Uint8Array[]; tail: Uint8Array | null } {
  const lines: Uint8Array[] = [];
  let start = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] === LF) {
      lines.push(data.subarray(start, i));
      start = i + 1;
    }
  }
  return { lines, tail: start < data.length ? data.subarray(start) : null };
}

export type LineParse = { ok: true; value: { [k: string]: Json } } | { ok: false; reason: string };

/** Strict reader, then a schema_version gate, then the record schema. */
export function parseLine(bytes: Uint8Array): LineParse {
  if (bytes.length > MAX_LINE_BYTES) return { ok: false, reason: "line longer than 1 MiB" };
  let text: string;
  try {
    text = UTF8.decode(bytes);
  } catch {
    return { ok: false, reason: "not valid UTF-8" };
  }
  let value: Json;
  try {
    value = parseStrict(text);
  } catch (e) {
    if (e instanceof StrictJsonError) return { ok: false, reason: `strict reader: ${e.code} at ${e.at}` };
    throw e;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return { ok: false, reason: "line is not an object" };
  const header = value.header;
  if (header !== null && typeof header === "object" && !Array.isArray(header)) {
    const v = header.schema_version;
    // Readers refuse anything newer than the version they know (fail closed).
    if (typeof v === "number" && v > SCHEMA_VERSION) return { ok: false, reason: `schema_version ${v} is newer than ${SCHEMA_VERSION}` };
  }
  const err = lineSchemaError(value);
  if (err !== null) return { ok: false, reason: `schema: ${err}` };
  return { ok: true, value };
}

/** Turn a parsed, schema-valid line into a typed entry. */
export function toEntry(value: { [k: string]: Json }, at: Location): LogEntry {
  const header = value.header as unknown as Header;
  if ("purged" in value) {
    const by = (value.purged as { by: number }).by;
    return { ...at, kind: "tombstone", type: header.type, seq: header.seq, header, purgedBy: by };
  }
  return { ...at, kind: "live", type: header.type, seq: header.seq, header, salt: value.salt as string, payload: value.payload } as LogEntry;
}

/** The stored form of an entry, as an object (inverse of toEntry). */
export function lineObject(e: LogEntry): { [k: string]: Json } {
  const header = e.header as unknown as Json;
  if (e.kind === "tombstone") return { header, purged: { by: e.purgedBy } };
  return { header, salt: e.salt, payload: e.payload as unknown as Json };
}

/** A line as written: JCS of the line object plus LF. */
export function serializeLine(obj: { [k: string]: Json }): string {
  return `${canonicalize(obj)}\n`;
}

export interface NewRecord<T extends RecordType> {
  ns: string;
  seq: number;
  ts: string;
  type: T;
  prev: string | null;
  salt: string;
  payload: PayloadByType[T];
}

/** Build header (payload_commit, hash) for a new record. */
export function buildRecord<T extends RecordType>(r: NewRecord<T>): { header: Header; salt: string; payload: PayloadByType[T] } {
  const payload_commit = payloadCommit(r.salt, r.payload as unknown as Json);
  const partial = { schema_version: SCHEMA_VERSION, seq: r.seq, ts: r.ts, type: r.type, ns: r.ns, payload_commit, prev: r.prev };
  const header: Header = { ...partial, hash: headerHash(partial) };
  return { header, salt: r.salt, payload: r.payload };
}
