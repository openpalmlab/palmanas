// Feeding the projection from the log layer: records as the reader returns
// them, with each line's citation for seed edges.
import { citeEntries, readLog } from "../log/index.js";
import type { LogEntry } from "../log/index.js";
import type { Json } from "../jcs.js";
import { replay } from "./projection.js";
import type { Alaya, AlayaOptions } from "./projection.js";
import type { ReplayRecord } from "./types.js";

/** One read log entry as a replay record. */
export function toReplayRecord(e: LogEntry): ReplayRecord {
  const ref = citeEntries(e.header.ns, [e]);
  const base = { seq: e.seq, type: e.type, ts: e.header.ts, ref };
  if (e.kind === "tombstone") return { ...base, tombstone: true, payload: {} };
  return { ...base, tombstone: false, payload: e.payload as unknown as { [k: string]: Json }, salt: e.salt };
}

/** Replay read entries (seq order from 0). */
export function replayLog(entries: readonly LogEntry[], opts: AlayaOptions = {}): Alaya {
  return replay(entries.map(toReplayRecord), opts);
}

/** Read a namespace (fails closed on any damage, like readLog) and replay it. */
export function replayNamespace(root: string, ns: string, opts: AlayaOptions = {}): Alaya {
  return replayLog(readLog(root, ns), opts);
}
