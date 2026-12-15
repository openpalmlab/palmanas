// The log layer against spec/vectors/records.json: writing the vector records
// through LogWriter reproduces every hash and commit and the stored segment byte
// for byte; reading, verify and citation resolution give the expected results.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalize } from "../src/jcs.js";
import type { Json } from "../src/jcs.js";
import { lineObject } from "../src/log/line.js";
import { LogWriter, readLog, resolveCitation, verifyLog } from "../src/log/index.js";
import type { PayloadByType, PurgePayload, RecordType } from "../src/log/index.js";
import { PURGEABLE as RULES_PURGEABLE } from "../src/rules.js";
import { PURGEABLE } from "../src/log/index.js";
import { tempRoot } from "./fixtures/log/helpers.js";

type Obj = { [k: string]: Json };
interface RecordVector { line: number; header: Obj; salt: string; payload: Obj }
interface Doc {
  ns: string;
  segment: string;
  trace_request: Obj;
  records: RecordVector[];
  stored_lines: Obj[];
  citations: { citation: string; verify: string; purged_lines?: number[] }[];
  tampered: { name: string; replace: Record<string, Obj>; verify: string; line: number }[];
}

const doc = JSON.parse(readFileSync(new URL("../spec/vectors/records.json", import.meta.url), "utf8")) as Doc;

function writeSegment(root: string, lines: readonly Obj[]): void {
  mkdirSync(join(root, doc.ns), { recursive: true });
  writeFileSync(join(root, doc.ns, doc.segment), lines.map((l) => `${canonicalize(l)}\n`).join(""));
}

/** Append every vector record through the writer, with the vector's own salts and timestamps. */
function writeVectors(root: string): LogWriter {
  const salts: string[] = [];
  const times: string[] = [];
  const w = LogWriter.open(root, doc.ns, { salt: () => salts.shift() as string, clock: () => new Date(times.shift() as string) });
  for (const r of doc.records) {
    salts.push(r.salt);
    times.push(r.header.ts as string);
    const type = r.header.type as RecordType;
    const p = r.payload as unknown;
    if (type === "purge") {
      const pp = p as PurgePayload;
      expect(w.nextPurgeId()).toBe(pp.purge_id);
      w.purge({ targets: pp.targets ?? [], cascade: pp.cascade, reason: pp.reason ?? "user_request", requested_by: pp.requested_by ?? "user" });
    } else if (type === "trace") {
      const { query_digest, ...rest } = p as PayloadByType["trace"];
      expect(query_digest).toBeDefined();
      w.appendTrace(rest, doc.trace_request);
    } else if (type === "observation") w.appendObservation(p as PayloadByType["observation"]);
    else if (type === "perfume") w.appendPerfume(p as PayloadByType["perfume"]);
    else if (type === "retract") w.appendRetract(p as PayloadByType["retract"]);
    else if (type === "check") w.appendCheck(p as PayloadByType["check"]);
    else if (type === "dream") w.appendDream(p as PayloadByType["dream"]);
    else if (type === "switch") w.appendSwitch(p as PayloadByType["switch"]);
    else w.appendConfig(p as PayloadByType["config"]);
  }
  return w;
}

describe("log layer reproduces spec/vectors/records.json", () => {
  it("uses the spec's set of purgeable types", () => {
    expect([...PURGEABLE].sort()).toEqual([...RULES_PURGEABLE].sort());
  });

  it("writes every record type with the vector's hashes and commits, and the stored segment byte for byte", () => {
    const root = tempRoot();
    const w = writeVectors(root);
    w.close();
    const entries = readLog(root, doc.ns);
    expect(entries.map((e) => e.header)).toEqual(doc.records.map((r) => r.header));
    expect(new Set(entries.map((e) => e.type)).size).toBe(9);
    expect(entries.map((e) => lineObject(e))).toEqual(doc.stored_lines);
    const expected = doc.stored_lines.map((l) => `${canonicalize(l)}\n`).join("");
    expect(readFileSync(join(root, doc.ns, doc.segment), "utf8")).toBe(expected);
    expect(verifyLog(root, doc.ns)).toMatchObject({ ok: true, findings: [] });
  });

  it("reads back the stored segment: every line validates, live payloads match their commits", () => {
    const root = tempRoot();
    writeSegment(root, doc.stored_lines);
    const entries = readLog(root, doc.ns);
    expect(entries).toHaveLength(doc.records.length);
    entries.forEach((e, i) => {
      const r = doc.records[i] as RecordVector;
      expect(e.header).toEqual(r.header);
      expect({ segment: e.segment, line: e.line }).toEqual({ segment: doc.segment, line: r.line });
      if (e.kind === "live") {
        expect(e.salt).toBe(r.salt);
        expect(e.payload).toEqual(r.payload);
      }
    });
    expect(entries.filter((e) => e.kind === "tombstone").length).toBeGreaterThan(0);
  });

  it.each(doc.tampered)("verify: $name -> $verify at line $line", (t) => {
    const root = tempRoot();
    writeSegment(root, doc.stored_lines.map((l, i) => t.replace[String(i + 1)] ?? l));
    const report = verifyLog(root, doc.ns);
    expect(report.ok).toBe(false);
    expect(report.findings[0]).toMatchObject({ result: t.verify, segment: doc.segment, line: t.line });
  });

  it.each(doc.citations)("citation $citation -> $verify", (c) => {
    const root = tempRoot();
    writeSegment(root, doc.stored_lines);
    const r = resolveCitation(root, c.citation);
    expect(r.result).toBe(c.verify);
    expect("purged_lines" in r ? r.purged_lines : []).toEqual(c.purged_lines ?? []);
  });
});
