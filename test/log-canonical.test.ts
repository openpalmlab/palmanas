// verify: every stored line must be the JCS canonical form of its record
// (spec/README.md sections 1 and 2). Hashes and commits cover JCS forms only, so
// byte edits that keep the parsed value are caught by this check alone.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LogWriter, verifyLog } from "../src/log/index.js";
import type { ObservationPayload } from "../src/log/index.js";
import { tempRoot } from "./fixtures/log/helpers.js";

const BS = String.fromCharCode(0x5c);
const obs = (content: string): ObservationPayload => ({ channel: "user", session: "s1", content, message_id: "m1", input_mode: "typed" });

/** A namespace with three observations; the second one's content has a control character, stored as an escape. */
function sample(): { root: string; path: string; lines: string[] } {
  const root = tempRoot();
  const w = LogWriter.open(root, "demo");
  w.appendObservation(obs("green tea"));
  w.appendObservation(obs(`tab${String.fromCharCode(0x1f)}here`));
  w.appendObservation(obs("a"));
  w.close();
  const path = join(root, "demo", "000001.jsonl");
  return { root, path, lines: readFileSync(path, "utf8").split("\n") };
}

function rewrite(path: string, lines: string[], line: number, edit: (s: string) => string): void {
  const out = [...lines];
  const before = out[line - 1] as string;
  const after = edit(before);
  expect(after).not.toBe(before);
  // The edited line still parses to the same value.
  expect(JSON.parse(after)).toEqual(JSON.parse(before));
  out[line - 1] = after;
  writeFileSync(path, out.join("\n"));
}

describe("log verify: canonical lines", () => {
  it("the writer's own lines pass", () => {
    const { root } = sample();
    const report = verifyLog(root, "demo");
    expect(report.findings).toEqual([]);
    expect(report.ok).toBe(true);
  });

  const edits: [string, number, (s: string) => string][] = [
    ["hex case of an escape", 2, (s) => s.replace(`${BS}u001f`, `${BS}u001F`)],
    ["needless escape of a plain letter", 3, (s) => s.replace(`"content":"a"`, `"content":"${BS}u0061"`)],
    ["space after a colon", 1, (s) => s.replace(`"channel":"user"`, `"channel": "user"`)],
    ["key order", 1, (s) => `{"salt":${JSON.stringify(JSON.parse(s).salt)},${s.slice(1).replace(/,"salt":"[0-9a-f]{32}"/, "")}`],
  ];

  it.each(edits)("reports %s as non_canonical_line at its segment and line, and nothing else", (_name, line, edit) => {
    const { root, path, lines } = sample();
    rewrite(path, lines, line, edit);
    const report = verifyLog(root, "demo");
    expect(report.ok).toBe(false);
    expect(report.findings.map((f) => [f.result, f.segment, f.line, f.seq])).toEqual([["non_canonical_line", "000001.jsonl", line, line - 1]]);
    // The record itself is intact, so it is still read.
    expect(report.entries.map((e) => e.seq)).toEqual([0, 1, 2]);
  });
});
