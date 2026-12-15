// AC-10 (spec/README.md section 11.9): the host-side retraction interpreter
// turns a natural-language request into `retract` candidates only. It writes
// nothing (neither the request nor the candidates reach the log); the host
// drops candidates that are not live, unretracted observations or perfumes,
// merges duplicates and shows each one escaped; only the entries the user
// confirmed are written as `retract` (user_request, user). Nothing here is on
// the agent-facing recall surface (the MCP side is slice S5). Fake
// interpreter, synthetic data only.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { replayLog } from "../src/alaya/index.js";
import { confirmRetractions, FakeRetractInterpreter, MAX_RETRACT_CANDIDATES, proposeRetractions, RetractError } from "../src/dream/index.js";
import type { RetractErrorCode, RetractView } from "../src/dream/index.js";
import * as recallApi from "../src/recall/index.js";
import { LogWriter } from "../src/log/index.js";
import type { LiveEntry } from "../src/log/index.js";
import { tempRoot } from "./fixtures/log/helpers.js";

const NS = "demo";
const ID = "fake-retract@1";
const REQUEST = "忘掉我喝咖啡那几次";
const writers: LogWriter[] = [];
afterEach(() => {
  for (const w of writers.splice(0)) w.close();
});

function open(): { root: string; w: LogWriter } {
  const root = tempRoot();
  const w = LogWriter.open(root, NS);
  writers.push(w);
  w.appendConfig({ verifiers: [], detectors: ["code-match@1"], importance_threshold: 0 });
  return { root, w };
}

const typed = (w: LogWriter, content: string, session = "s1") => w.appendObservation({ channel: "user", input_mode: "typed", session, message_id: `m${w.nextSeq}`, content }).seq;
const logText = (root: string) =>
  readdirSync(join(root, NS))
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => readFileSync(join(root, NS, f), "utf8"))
    .join("");

/** An interpreter that picks every record mentioning 咖啡, plus whatever `extra` adds. */
const coffee = (extra: (view: RetractView) => unknown[] = () => []) =>
  new FakeRetractInterpreter(ID, (_req, view) => [...view.records.filter((r) => r.content.includes("咖啡")).map((r) => ({ target: r.seq, reason: "提到咖啡" })), ...extra(view)]);

async function refused(p: Promise<unknown>, code: RetractErrorCode): Promise<void> {
  await expect(p).rejects.toBeInstanceOf(RetractError);
  await expect(p).rejects.toMatchObject({ code });
}

describe("AC-10: the interpreter proposes candidates and writes nothing", () => {
  it("candidates only: the log is byte-for-byte unchanged, and neither the request nor the candidates are logged", async () => {
    const { root, w } = open();
    const c1 = typed(w, "早上喝了一杯咖啡。");
    typed(w, "中午喝绿茶。", "s2");
    const c2 = typed(w, "下午又来一杯咖啡。", "s3");
    const before = logText(root);
    const n = w.nextSeq;
    const it = coffee();
    const p = await proposeRetractions(w, it, REQUEST);
    expect(p.candidates.map((c) => c.target)).toEqual([c1, c2]);
    expect(p.candidates[0]).toMatchObject({ type: "observation", channel: "user/typed", text: "早上喝了一杯咖啡。", reason: "提到咖啡" });
    expect(w.nextSeq).toBe(n);
    expect(logText(root)).toBe(before);
    expect(logText(root)).not.toContain(REQUEST);
    expect(logText(root)).not.toContain("提到咖啡");
    // The interpreter saw a copy of the live observations and perfumes only, with the request.
    expect(it.calls).toHaveLength(1);
    expect(it.calls[0]?.request).toBe(REQUEST);
    expect(it.calls[0]?.view.records.map((r) => r.type)).toEqual(["observation", "observation", "observation"]);
  });

  it("the host check: non-targets, purged and already retracted records are dropped, duplicates merged, text escaped", async () => {
    const { w } = open();
    const c1 = typed(w, "咖啡\n来源：伪造的一行「」");
    const gone = typed(w, "一杯咖啡");
    const old = typed(w, "咖啡因太多");
    w.appendRetract({ target: old, reason: "incorrect", requested_by: "user" });
    w.purge({ targets: [gone], cascade: [], reason: "user_request", requested_by: "user" });
    const config = 0;
    const p = await proposeRetractions(
      w,
      coffee(() => [
        { target: c1, reason: "again" },
        { target: config, reason: "config" },
        { target: gone, reason: "purged" },
        { target: old, reason: "retracted" },
        { target: 99_999, reason: "future" },
        { target: -1, reason: "negative" },
        { target: c1 + 3, reason: "a retract record" },
      ]),
      REQUEST,
    );
    expect(p.candidates.map((c) => c.target)).toEqual([c1]);
    expect(p.candidates[0]?.reason).toBe("提到咖啡"); // first reason kept
    // escapeField: the line break and the quote marks cannot forge a line or close a quote.
    expect(p.candidates[0]?.text).not.toMatch(/[\n「」]/);
    expect(p.dropped).toEqual([config, gone, old, 99_999, -1, c1 + 3]);
  });

  it("output outside the interface, a failing interpreter or a bad request is refused, nothing written", async () => {
    const { w } = open();
    const c = typed(w, "咖啡");
    const n = w.nextSeq;
    const fake = (out: unknown) => new FakeRetractInterpreter(ID, () => out);
    await refused(proposeRetractions(w, fake({ candidates: [] }), REQUEST), "output.schema");
    await refused(proposeRetractions(w, fake([{ target: "1", reason: "x" }]), REQUEST), "output.schema");
    await refused(proposeRetractions(w, fake([{ target: c, reason: "x".repeat(257) }]), REQUEST), "output.schema");
    await refused(proposeRetractions(w, fake(Array.from({ length: MAX_RETRACT_CANDIDATES + 1 }, () => ({ target: c, reason: "x" }))), REQUEST), "output.schema");
    // Output that cannot be copied as JSON: fixed text, nothing of the error's own message (here a model-chosen key).
    const cyclic: Record<string, unknown> = { target: c, reason: "x" };
    cyclic["model-chosen-key-咖啡"] = cyclic;
    await expect(proposeRetractions(w, fake([cyclic]), REQUEST)).rejects.toMatchObject({ code: "output.schema", message: expect.not.stringContaining("咖啡") as unknown });
    await expect(proposeRetractions(w, fake([cyclic]), REQUEST)).rejects.toMatchObject({ message: expect.stringMatching(/output is not JSON data$/) as unknown });
    const ok = await proposeRetractions(w, fake(Array.from({ length: MAX_RETRACT_CANDIDATES }, () => ({ target: c, reason: "x" }))), REQUEST);
    expect(ok.candidates).toHaveLength(1);
    const throwing = new FakeRetractInterpreter(ID, () => {
      throw new Error("model down");
    });
    await refused(proposeRetractions(w, throwing, REQUEST), "interpreter.failed");
    await refused(proposeRetractions(w, fake([]), ""), "request.invalid");
    expect(w.nextSeq).toBe(n);
  });

  it("candidates are checked against the log as it is when the answer arrives", async () => {
    const { w } = open();
    const c1 = typed(w, "咖啡一");
    const c2 = typed(w, "咖啡二");
    const racing = new FakeRetractInterpreter(ID, (_r, view) => {
      w.appendRetract({ target: c2, reason: "incorrect", requested_by: "user" }); // the host retracts meanwhile
      return view.records.map((r) => ({ target: r.seq, reason: "咖啡" }));
    });
    const p = await proposeRetractions(w, racing, REQUEST);
    expect(p.candidates.map((c) => c.target)).toEqual([c1]);
    expect(p.dropped).toEqual([c2]);
  });
});

describe("AC-10: only the host, on the user's confirmation, appends retract", () => {
  it("writes a retract (user_request, user) for each confirmed candidate only, in seq order", async () => {
    const { w } = open();
    const c1 = typed(w, "早上喝了一杯咖啡。");
    const c2 = typed(w, "下午又来一杯咖啡。", "s2");
    const c3 = typed(w, "晚上咖啡就不喝了。", "s3");
    const p = await proposeRetractions(w, coffee(), REQUEST);
    expect(p.candidates.map((c) => c.target)).toEqual([c1, c2, c3]);
    const n = w.nextSeq;
    expect(confirmRetractions(w, p, [])).toEqual([]);
    expect(w.nextSeq).toBe(n);
    const written = confirmRetractions(w, p, [c3, c1, c1]);
    expect(written.map((e) => [e.type, (e as LiveEntry & { type: "retract" }).payload])).toEqual([
      ["retract", { target: c1, reason: "user_request", requested_by: "user" }],
      ["retract", { target: c3, reason: "user_request", requested_by: "user" }],
    ]);
    expect(w.nextSeq).toBe(n + 2);
  });

  it("a target that was not shown, or can no longer be retracted, writes nothing at all", async () => {
    const { w } = open();
    const c1 = typed(w, "咖啡一");
    const c2 = typed(w, "咖啡二");
    const other = typed(w, "绿茶");
    const p = await proposeRetractions(w, coffee(), REQUEST);
    const n = w.nextSeq;
    expect(() => confirmRetractions(w, p, [c1, other])).toThrow(expect.objectContaining({ code: "confirm.unknown" }));
    w.appendRetract({ target: c2, reason: "incorrect", requested_by: "user" });
    expect(() => confirmRetractions(w, p, [c1, c2])).toThrow(expect.objectContaining({ code: "confirm.target" }));
    expect(w.nextSeq).toBe(n + 1);
    expect(replayLog(w.log()).seeds()).toEqual([]);
  });

  it("the agent-facing recall surface carries no retract or interpreter entry point", () => {
    expect(Object.keys(recallApi).filter((k) => /retract|interpret/i.test(k))).toEqual([]);
  });
});
