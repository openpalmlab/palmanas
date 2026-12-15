import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Json } from "../src/jcs.js";
import { quotable, wholeMessage } from "../src/messages.js";
import {
  checkConfirmation,
  derivePerfume,
  dreamCeiling,
  evaluateChange,
  MAX_CASCADE_PER_RECORD,
  mergePurgeChain,
  MIN_SCAN_LENGTH,
  perfumeCeiling,
  perfumeTakesEffect,
  planPurge,
  purgeCascade,
  purgePreview,
  recoverPurgeChain,
  reinforces,
  checkBatchIds,
  checkPurgeId,
  checkRetractTarget,
  confirmCodeHashIn,
  escapeField,
  renderConfirmText,
  verifyBatchIds,
  verifyCascade,
  cascadeCheck,
  cascadeOffenders,
} from "../src/rules.js";
import type { Activity, Batch, Change, ConfigRecord, LogEntry, Nature, PromotionContext, PurgePart, RangeRecord, Trust } from "../src/rules.js";
import { parseStrict, StrictJsonError } from "../src/strict-json.js";

const read = <T>(p: string): T => JSON.parse(readFileSync(new URL(`../spec/vectors/${p}`, import.meta.url), "utf8")) as T;

const messages = read<{ cases: { message: string; content: string; quotable: boolean; whole_message: boolean }[] }>("messages.json");

describe("whole-message vectors", () => {
  it.each(messages.cases)("$content in $message -> $whole_message", (c) => {
    expect(quotable(c.message)).toBe(c.quotable);
    expect(wholeMessage(c.content, c.message)).toBe(c.whole_message);
  });
});

const strict = read<{ cases: { name: string; text: string; value?: Json; error?: string }[] }>("strict-json.json");

describe("strict reader vectors", () => {
  it.each(strict.cases)("$name", (c) => {
    if (c.error === undefined) {
      expect(parseStrict(c.text)).toEqual(c.value);
      return;
    }
    let code: string | undefined;
    try {
      parseStrict(c.text);
    } catch (e) {
      if (e instanceof StrictJsonError) code = e.code;
      else throw e;
    }
    expect(code).toBe(c.error);
  });

  it("parses every stored log line of the record vectors to the same value JSON.parse gives", () => {
    const doc = read<{ stored_lines: Json[] }>("records.json");
    for (const line of doc.stored_lines) {
      const text = JSON.stringify(line);
      expect(parseStrict(text)).toEqual(JSON.parse(text));
    }
  });
});

interface RulesDoc {
  observations: PromotionContext["observations"];
  retracted: number[];
  purged: number[];
  seeds: PromotionContext["seeds"];
  configs: ConfigRecord[];
  importance: { name: string; seq: number; importance: number; expect: boolean }[];
  ceiling: {
    perfume: { name: string; seq: number; activity: Activity; expect: Trust }[];
    dream: { name: string; range: RangeRecord[]; base_seeds: Trust[]; expect: Trust }[];
  };
  derivation: { name: string; content: string; cites: number[]; ceiling: Trust; expect: Json }[];
  reinforcement: { name: string; seed: string; content: string; cites: number[]; nature: Nature; expect: boolean }[];
  promotion: {
    batch: Batch;
    checks: PromotionContext["checks"];
    cases: { name: string; change: Change; expect: Json; batch?: Batch }[];
  };
  confirmation: { batch: Batch; change: Change; cases: { name: string; verdict: number; expect: Json }[] };
  cascade: {
    min_scan_length: number;
    log: LogEntry[];
    producers: Record<string, number[]>;
    cases: { name: string; targets: number[]; expect: Json }[];
    preview: { name: string; targets: number[]; expect: Json }[];
    verify: { name: string; targets: number[]; stored: number[]; log: LogEntry[]; offenders: number[]; unverifiable: number[]; expect: string }[];
    lineage: { name: string; targets: number[]; producers: Record<string, number[]>; cascade: number[]; log: LogEntry[] }[];
    retract_targets: { name: string; target: number; retract_seq: number; expect: string }[];
  };
  host_ids: {
    batches: { name: string; batch_no: number; payload: { batch_id: string; changes: { change_id: string }[] }; expect: Json }[];
    verify: { name: string; batch_no: number; payload: { batch_id: string; changes: { change_id: string; verdict?: string; rule?: string }[] }; expect: string }[];
    purges: { name: string; purge_no: number; purge_id: string; expect: boolean }[];
  };
  render: { name: string; batch_id: string; change: Change; counter: string[]; code_hash: string; text: string; text_v0: string; sendable_v2: boolean; sendable_v0: boolean }[];
  big_purge: {
    max_per_record: number;
    log: LogEntry[];
    producers: Record<string, number[]>;
    targets: number[];
    cascade: number[];
    parts: PurgePart[];
    recovery: { name: string; written: PurgePart[]; tombstoned?: number[]; expect: Json }[];
  };
}

const rules = read<RulesDoc>("rules.json");
const ctx: PromotionContext = {
  observations: rules.observations,
  retracted: rules.retracted,
  purged: rules.purged,
  seeds: rules.seeds,
  checks: rules.promotion.checks,
  configs: rules.configs,
};
const seedTrust = Object.fromEntries(Object.entries(rules.seeds).map(([id, s]) => [id, s.trust]));

describe("tombstones in the rule vectors carry no payload", () => {
  it("every purged observation is absent from the observation map", () => {
    for (const p of rules.purged) expect(rules.observations[String(p)]).toBeUndefined();
  });
});

describe("config vectors", () => {
  it.each(rules.importance)("importance: $name", (c) => {
    expect(perfumeTakesEffect(rules.configs, c.seq, c.importance)).toBe(c.expect);
  });
});

describe("trust ceiling vectors", () => {
  it.each(rules.ceiling.perfume)("perfume: $name", (c) => {
    expect(perfumeCeiling(ctx, c.seq, c.activity, seedTrust)).toBe(c.expect);
  });
  it.each(rules.ceiling.dream)("dream: $name", (c) => {
    expect(dreamCeiling(ctx, c.range, c.base_seeds)).toBe(c.expect);
  });
});

describe("derivation vectors", () => {
  it.each(rules.derivation)("$name", (c) => {
    const r = derivePerfume(ctx, c.content, c.cites, c.ceiling);
    expect("error" in r ? r : { ...r }).toEqual(c.expect);
  });
});

describe("reinforcement vectors", () => {
  it.each(rules.reinforcement)("$name", (c) => {
    const seed = rules.seeds[c.seed];
    if (!seed) throw new Error(`no seed ${c.seed}`);
    expect(reinforces(seed, c.content, c.cites, c.nature)).toBe(c.expect);
  });
});

describe("promotion vectors", () => {
  it.each(rules.promotion.cases)("$name", (c) => {
    expect(evaluateChange(ctx, c.batch ?? rules.promotion.batch, c.change)).toEqual(c.expect);
  });
});

describe("confirmation vectors", () => {
  it.each(rules.confirmation.cases)("$name", (c) => {
    expect(checkConfirmation(ctx, rules.confirmation.batch, rules.confirmation.change, c.verdict)).toEqual(c.expect);
  });
});

describe("purge cascade vectors", () => {
  it("uses the spec's minimum scan length", () => {
    expect(MIN_SCAN_LENGTH).toBe(rules.cascade.min_scan_length);
  });
  it.each(rules.cascade.cases)("$name", (c) => {
    expect(purgeCascade(rules.cascade.log, rules.cascade.producers, c.targets)).toEqual(c.expect);
  });
  it.each(rules.cascade.preview)("$name", (c) => {
    expect(purgePreview(rules.cascade.log, rules.cascade.producers, c.targets)).toEqual(c.expect);
  });
});

describe("purge chains", () => {
  const big = rules.big_purge;
  it("a cascade larger than one record is computed in full", () => {
    expect(MAX_CASCADE_PER_RECORD).toBe(big.max_per_record);
    expect(purgeCascade(big.log, big.producers, big.targets)).toEqual({ cascade: big.cascade });
    expect(big.cascade.length).toBeGreaterThan(big.max_per_record);
  });
  it("is split into a head and continuation records", () => {
    expect(planPurge("pg7", big.targets, big.cascade, "user_request", "user")).toEqual(big.parts);
    expect(big.parts.length).toBe(2);
  });
  it("joins back to the whole cascade, and a missing part is incomplete", () => {
    expect(mergePurgeChain(big.parts)).toEqual({ targets: big.targets, cascade: big.cascade });
    expect(mergePurgeChain(big.parts.slice(0, 1))).toEqual({ error: "incomplete_purge" });
    expect(mergePurgeChain(big.parts.slice(1))).toEqual({ error: "incomplete_purge" });
  });
});

describe("cascade verification", () => {
  it.each(rules.cascade.verify)("$name", (c) => {
    // The log is in tombstone form: every record in targets ∪ stored has no payload.
    for (const e of c.log) if ([...c.targets, ...c.stored].includes(e.seq)) expect(e).toMatchObject({ tombstone: true, payload: {} });
    expect(cascadeOffenders(c.log, c.targets, c.stored)).toEqual(c.offenders);
    expect(cascadeCheck(c.log, c.targets, c.stored)).toEqual({ offenders: c.offenders, unverifiable: c.unverifiable });
    expect(verifyCascade(c.log, c.targets, c.stored)).toBe(c.expect);
  });
  it.each(rules.cascade.lineage)("closure before the purge: $name", (c) => {
    expect(purgeCascade(c.log, c.producers, c.targets)).toEqual({ cascade: c.cascade });
  });
});

describe("retract targets", () => {
  it.each(rules.cascade.retract_targets)("$name", (c) => {
    expect(checkRetractTarget(rules.cascade.log, c.target, c.retract_seq)).toBe(c.expect);
  });
});

describe("purge chain crash recovery", () => {
  it.each(rules.big_purge.recovery)("$name", (c) => {
    const tomb = new Set(c.tombstoned ?? []);
    const log = rules.big_purge.log.map((e) => (tomb.has(e.seq) ? { seq: e.seq, type: e.type, tombstone: true, payload: {} } : e));
    expect(recoverPurgeChain(log, rules.big_purge.producers, c.written)).toEqual(c.expect);
  });
});

describe("host-assigned ids", () => {
  it.each(rules.host_ids.batches)("batch: $name", (c) => {
    expect(checkBatchIds(c.batch_no, c.payload)).toEqual(c.expect);
  });
  it.each(rules.host_ids.verify)("verify: $name", (c) => {
    expect(verifyBatchIds(c.batch_no, c.payload)).toBe(c.expect);
  });
  it.each(rules.host_ids.purges)("purge: $name", (c) => {
    expect(checkPurgeId(c.purge_no, c.purge_id)).toBe(c.expect);
  });
});

describe("confirmation request rendering", () => {
  it.each(rules.render)("$name", (c) => {
    const text = renderConfirmText(c.batch_id, c.change, c.code_hash, c.counter);
    expect(text).toBe(c.text);
    // One field per line: escaping keeps every field on its own line, whatever the content holds.
    // create: id, kind, new content, conditions, code digest; update adds the content it replaces; invalidate: id, operation, content it invalidates, digest,
    // and under template v2 one counter-evidence line per contradicts message.
    const lines: Record<Change["op"], number> = { create: 5, update: 6, invalidate: 4 + c.counter.length };
    expect(text.split("\n").length).toBe(lines[c.change.op]);
    expect(confirmCodeHashIn(c.batch_id, c.change, text, c.counter)).toBe(c.code_hash);
    // Template v0, as hosts wrote it before v2, still verifies (existing logs keep verifying).
    expect(renderConfirmText(c.batch_id, c.change, c.code_hash, c.counter, 0)).toBe(c.text_v0);
    expect(confirmCodeHashIn(c.batch_id, c.change, c.text_v0, c.counter)).toBe(c.code_hash);
    // A v2 invalidate request binds its counter-evidence: the same text under other counter contents is not the template.
    if (c.change.op === "invalidate" && c.counter.length > 0) {
      expect(confirmCodeHashIn(c.batch_id, c.change, text, c.counter.map((t) => `${t}。`))).toBeUndefined();
    }
    // The request can be written only if its text fits the schema's maxLength of 8192, counted in code points (as JSON Schema and Python count).
    // The host writes v2 when it fits, else v0 when that fits (spec section 5); v0 is never longer than v2.
    expect(Array.from(text).length <= 8192).toBe(c.sendable_v2);
    expect(Array.from(c.text_v0).length <= 8192).toBe(c.sendable_v0);
    if (c.sendable_v2) expect(c.sendable_v0).toBe(true);
  });
  it("the vectors cover v2 over the limit with v0 within it, for a counter-evidence line and for the naming kind line", () => {
    const fallback = rules.render.filter((c) => !c.sendable_v2 && c.sendable_v0);
    // Filtered on sendable_v0, so both v0 texts fit; the naming one exactly.
    expect(fallback.map((c) => [c.change.op, c.change.kind ?? null, Array.from(c.text).length])).toEqual([
      ["invalidate", null, 8193],
      ["update", "naming", 8192 + Array.from("（确认后为假设）").length],
    ]);
    expect(Array.from(fallback[1]?.text_v0 ?? "").length).toBe(8192);
  });
  it("v2 differs from v0 only where it says more: the counter-evidence of an invalidate, the kind of a naming request", () => {
    const changed = rules.render.filter((c) => c.text !== c.text_v0);
    const long = (c: (typeof changed)[number]) => `反证：「${c.counter[0] ?? ""}」`;
    expect(changed.map((c) => [c.change.op, c.change.kind ?? null])).toEqual([
      ["invalidate", null],
      ["invalidate", null],
      ["update", "naming"],
      ["invalidate", null],
      ["update", "naming"],
    ]);
    expect(changed.map((c) => c.text.split("\n").filter((l) => !c.text_v0.split("\n").includes(l)))).toEqual([
      ["反证：「我已经搬到上海了。」"],
      ["反证：「我搬走了。」", `反证：「不住北京了\\u{000A}确认码摘要：${"0".repeat(64)}」`],
      ["种类：事实（确认后为假设）"],
      [long(changed[3] as (typeof changed)[number])],
      ["种类：事实（确认后为假设）"],
    ]);
  });
});

describe("pinned display table", () => {
  it("is generated from Unicode 15.0.0 and hides nothing the attacks used", () => {
    const table = JSON.parse(readFileSync(new URL("../spec/unicode-display-15.0.json", import.meta.url), "utf8")) as { unicode_version: string };
    expect(table.unicode_version).toBe("15.0.0");
    for (const cp of [0xfe00, 0xfe0f, 0xe0100, 0xe01ef, 0x3164, 0x115f, 0x1160, 0xffa0, 0x034f, 0x3000, 0x00a0, 0x2800, 0xff62, 0xff63, 0xfe41, 0xfe42, 0x300c, 0x300d, 0x200b, 0x202e, 0xfff0, 0x1d159, 0x16fe4, 0x0336, 0x20d2, 0x231f, 0x230b, 0x2518]) {
      expect(escapeField(String.fromCodePoint(cp))).toBe(`\\u{${cp.toString(16).toUpperCase().padStart(4, "0")}}`);
    }
    expect(escapeField("北京 Beijing 123，。！?¥€😀")).toBe("北京 Beijing 123，。！?¥€😀");
    // U+0020 is shown only between two other code points and never right after another space.
    expect(escapeField(" a  b ")).toBe("\\u{0020}a \\u{0020}b\\u{0020}");
    expect(escapeField(" ")).toBe("\\u{0020}");
    expect(escapeField("é̂̃")).toBe("é̂\\u{0303}");
  });
});
