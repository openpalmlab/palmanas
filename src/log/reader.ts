// Lock-free reader (spec/README.md section 7). Reads only LF-terminated lines and
// ignores a torn last line of the last segment; every other line must pass the
// strict reader, the schema, the namespace check, the hash chain and (for live
// records) the payload commit, or reading fails closed. Each call re-reads the
// files, so a purge's atomic rename is picked up on the next call.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { headerHash, payloadCommit } from "../jcs.js";
import type { Json } from "../jcs.js";
import { LogError } from "./errors.js";
import { listSegments, nsDir, segmentName } from "./layout.js";
import { parseLine, splitLines, toEntry } from "./line.js";
import type { LogEntry } from "./types.js";

export interface SegmentInfo {
  name: string;
  lines: number;
  /** Bytes after the last LF: an uncommitted append. */
  tailBytes: number;
}

export interface NamespaceLog {
  segments: SegmentInfo[];
  entries: LogEntry[];
}

export function readSegmentBytes(root: string, ns: string, segment: string): Buffer {
  return readFileSync(join(nsDir(root, ns), segment));
}

/** Read and check a whole namespace. Throws LogError on anything but a torn tail. */
export function loadNamespace(root: string, ns: string): NamespaceLog {
  const names = listSegments(root, ns);
  const segments: SegmentInfo[] = [];
  const entries: LogEntry[] = [];
  let prev: string | null = null;
  names.forEach((name, i) => {
    if (name !== segmentName(i + 1)) throw new LogError("log.corrupt", `segment ${name} out of sequence; expected ${segmentName(i + 1)}`);
    const { lines, tail } = splitLines(readSegmentBytes(root, ns, name));
    const last = i === names.length - 1;
    if (tail && !last) throw new LogError("log.corrupt", `segment ${name} ends without LF but is not the last segment`);
    if (lines.length === 0 && !last) throw new LogError("log.corrupt", `segment ${name} is empty`);
    lines.forEach((bytes, j) => {
      const at = { segment: name, line: j + 1 };
      const parsed = parseLine(bytes);
      if (!parsed.ok) throw new LogError("line.malformed", parsed.reason, at);
      const e = toEntry(parsed.value, at);
      if (e.header.ns !== ns) throw new LogError("line.malformed", `header.ns ${e.header.ns} does not match namespace ${ns}`, at);
      if (e.seq !== entries.length) throw new LogError("log.corrupt", `seq ${e.seq}, expected ${entries.length}`, at);
      if (e.header.prev !== prev) throw new LogError("log.corrupt", "prev does not match the previous record's hash", at);
      if (headerHash(e.header as unknown as { [k: string]: Json }) !== e.header.hash) throw new LogError("log.corrupt", "hash does not match the header", at);
      if (e.kind === "live" && payloadCommit(e.salt, e.payload as unknown as Json) !== e.header.payload_commit) {
        throw new LogError("log.corrupt", "payload_commit does not match salt and payload", at);
      }
      prev = e.header.hash;
      entries.push(e);
    });
    segments.push({ name, lines: lines.length, tailBytes: tail?.length ?? 0 });
  });
  return { segments, entries };
}

/** All committed records of a namespace, in seq order. */
export function readLog(root: string, ns: string): LogEntry[] {
  return loadNamespace(root, ns).entries;
}
