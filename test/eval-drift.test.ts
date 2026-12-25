// The free half of the drift eval (eval/drift), offline: input checks, linking questions to records, the recall
// measurement on the invented sample, and every scoring rule against a value worked out by hand. Synthetic data only.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { goldOf, loadData, observations } from "../eval/drift/data.js";
import type { Data, Paths } from "../eval/drift/data.js";
import { main } from "../eval/drift/main.js";
import { SAMPLE } from "../eval/drift/options.js";
import { NS, recallAt } from "../eval/drift/recall.js";
import type { Hit } from "../eval/drift/recall.js";
import { cleanJson, redactor } from "../eval/drift/report.js";
import { bootstrap, cer, isSwapped, kendall, paired, scoreField, summarize } from "../eval/drift/score.js";
import type { Field, Gold, Known, Row } from "../eval/drift/score.js";
import { readLog } from "../src/log/index.js";

const dirs: string[] = [];
const fresh = () => {
  const d = mkdtempSync(join(tmpdir(), "palmanas-drift-"));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const sample: Paths = { corpus: join(SAMPLE, "corpus.jsonl"), questions: join(SAMPLE, "questions.jsonl"), regression: join(SAMPLE, "regression.jsonl"), aliases: join(SAMPLE, "aliases.json") };
const load = (): Data => loadData(sample).data as Data;

async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const r = { code: 0, out: "", err: "" };
  r.code = await main(argv, { out: (s) => (r.out += s), err: (s) => (r.err += s) });
  return r;
}

/** Input files with the given records in a fresh directory. */
function files(corpus: unknown[], questions: unknown[], aliases?: unknown): Paths {
  const d = fresh();
  const put = (name: string, text: string) => {
    writeFileSync(join(d, name), text);
    return join(d, name);
  };
  const lines = (xs: unknown[]) => xs.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n");
  return { corpus: put("c.jsonl", lines(corpus)), questions: put("q.jsonl", lines(questions)), ...(aliases === undefined ? {} : { aliases: put("a.json", JSON.stringify(aliases)) }) };
}
const rec = (id: string, order: number, more: object = {}) => ({ id, unit: "1", order, sequence: order, text: `line ${id}`, ...more });
const ask = (id: string, more: object = {}) => ({ id, unit: "1", modality: "text", kind: "quote_speaker", stability: "volatile", prompt: "Who?", answer: { speaker: "Wren" }, ...more });

describe("inputs", () => {
  it("names the record and the rule of every problem, never what the record says", () => {
    const secret = "CANARY-TEXT-77";
    const { data, problems } = loadData(
      files(
        ["{ torn", rec("a", 1), rec("a", 2), rec("b", 1), rec("c", 3, { [secret]: 1 }), rec("d", 4, { image: `D:/${secret}/p1` }), rec("e", 5, { occurred_at: "2001-01-01T00:00:00.000Z" }), rec("f", 6, { sequence: undefined, occurred_at: "2999-01-01T00:00:00.000Z" }), rec("g", 7, { text: " " })],
        [ask("q1", { kind: secret }), ask("q2", { gold: [secret] }), ask("q3", { answer: secret }), ask("q4")],
        { Wren: "w1", "WREN!": "w2" },
      ),
    );
    expect(data).toBeNull();
    const text = problems.join("\n");
    for (const p of ["corpus line 1: not a JSON object", "corpus line 3: id a is used twice", "corpus b: unit and order are used twice", "corpus c: unknown field", "corpus d: image must be a relative reference", "corpus e: give either occurred_at or sequence", "corpus f: occurred_at must be", "corpus g: text must be", "questions q1: kind must be one of", "questions q2: gold must be a list of corpus ids", "questions q3: answer must be an object", "aliases: one name"]) expect(text).toContain(p);
    expect(text).not.toContain(secret);
  });

  it("links by `gold`, else by evidence inside the question's unit, else not at all", () => {
    const corpus = [rec("a", 1, { image: "p1_t1" }), rec("b", 2, { image: "p1_t2" }), { ...rec("c", 2, { image: "p1_t2" }), unit: "2" }];
    const { data } = loadData(files(corpus, [ask("gold", { gold: ["a"], evidence: { srt_index: 2 } }), ask("path", { evidence: { path: "x\\p1_t2" } }), ask("index", { evidence: [{ srt_index: [1, 2] }] }), ask("partial", { evidence: { path: "xp1_t2" } }), ask("none", { evidence: { page: 1, srt_index: null } })]));
    expect(data?.questions.map((q) => q.links)).toEqual([["a"], ["b"], ["a", "b"], [], []]);
  });

  it("takes the scored fields of each kind from its answer, and none when the needed one is missing", () => {
    expect(goldOf("quote_speaker", { line: "x", speaker: "Wren", listener: "Osk" }, "1")).toEqual({ speaker: "Wren", listener: "Osk" });
    expect(goldOf("quote_speaker", { listener: "Osk" }, "1")).toEqual({});
    expect(goldOf("locate", { chapter: 7, img: "img_012_03", tile: 3 }, "1")).toEqual({ location: { chapter: "7", page: 12 } });
    expect(goldOf("beat_order", { order: ["B", "A"], spans: [] }, "1")).toEqual({ order: ["b", "a"] });
    expect(goldOf("scene_order", { order: ["B"] }, "1")).toEqual({});
    expect(goldOf("speech_nature", { answer: "thought" }, "1")).toEqual({ nature: "thought" });
    expect(goldOf("plot", { answer: "unknown" }, "1")).toEqual({});
  });

  it("stores each record as one file-channel observation with its event time, and no question text", () => {
    const d = load();
    const obs = observations(d.corpus);
    expect(obs[1]).toEqual({ channel: "file", session: "u1", occurred_at: "2000-01-01T00:02:00.000Z", content: '[unit 1 | order 2 | image p01_t02 | place pottery yard] Osk -> Wren: "Then who left the warm bowl on the step?"' });
    expect(obs[3]?.content).toBe('[unit 1 | order 4 | image p02_t01 | place well court] "A crane-shaped lantern swings above the empty well."');
    for (const q of d.questions) expect(obs.some((o) => o.content.includes(q.prompt))).toBe(false);
  });
});

describe("commands", () => {
  it("validate prints counts and ids, never contents", async () => {
    const r = await cli("validate", "--sample");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ corpus_records: 17, units: 3, questions: 13, regression: 2, unscorable: {}, unlinked: { plot: 1 }, unlinked_ids: ["q13"] });
    for (const t of load().texts.filter((x) => x.length >= 8)) expect(r.out).not.toContain(t);
  });

  it("recall writes only the observations and reports ranks without any text", async () => {
    const out = join(fresh(), "out");
    const r = await cli("recall", "--sample", "--out", out);
    expect([r.code, r.err]).toEqual([0, ""]);
    const log = readLog(join(out, "work", "log"), NS);
    expect(log.map((e) => e.type)).toEqual(["config", ...Array.from({ length: 17 }, () => "observation")]);
    const json = readFileSync(join(out, "results.json"), "utf8");
    const rows = (JSON.parse(json) as { rows: Hit[] }).rows;
    expect(rows).toHaveLength(14);
    // The line is quoted in the question, so its record comes first; the order question links three.
    expect(rows.find((h) => h.id === "q03")?.ranks).toEqual([1]);
    expect([...(rows.find((h) => h.id === "q05")?.ranks ?? [])].sort()).toEqual([1, 2, 3]);
    for (const text of [json, readFileSync(join(out, "summary.md"), "utf8")]) for (const t of load().texts.filter((x) => x.length >= 8)) expect(text).not.toContain(t);
  });

  it("refuses inputs and results inside the repository", async () => {
    const d = files([rec("a", 1)], [ask("q1")]);
    for (const [flag, argv] of [
      ["--corpus", ["validate", "--corpus", sample.corpus, "--questions", d.questions]],
      ["--questions", ["validate", "--corpus", d.corpus, "--questions", sample.questions]],
      ["--regression", ["validate", "--corpus", d.corpus, "--questions", d.questions, "--regression", sample.questions]],
      ["--aliases", ["validate", "--corpus", d.corpus, "--questions", d.questions, "--aliases", sample.corpus]],
      ["--out", ["recall", "--sample", "--out", join(SAMPLE, "out")]],
    ] as const) {
      const r = await cli(...argv);
      expect([r.code, r.err]).toEqual([2, expect.stringContaining(`${flag} must be outside the repository`) as string]);
    }
  });

  it("R@k: any linked record in the first k, or all of them", () => {
    const hit = (ranks: (number | null)[]) => ({ ranks }) as Hit;
    // First k = 5: hit 1 has one of two, hit 2 its only one, hit 3 none.
    expect(recallAt([hit([2, 7]), hit([5]), hit([null])], 5)).toEqual({ any: 2 / 3, all: 1 / 3 });
    expect(recallAt([hit([2, 7]), hit([5]), hit([null])], 10)).toEqual({ any: 2 / 3, all: 2 / 3 });
  });

  it("the scan replaces a text in any string but an id: long ASCII, or any length in another script", () => {
    const r = redactor(["the lid is cold", "no", "喵"]);
    expect(cleanJson({ id: "喵-1", a: "x the lid is cold", b: "no", c: "喵?" }, r.clean)).toBe(`${JSON.stringify({ id: "喵-1", a: "x [redacted]", b: "no", c: "[redacted]?" }, null, 1)}\n`);
    expect(r.leaked()).toBe(true);
  });
});

describe("scoring rules, by hand", () => {
  const people: Record<string, string> = { wren: "w", thepotter: "w", osk: "o", 小雨: "x" };
  const known: Known = { person: (n) => people[n.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")], lines: ["The bowl walks away.", "Count the pieces."] };
  const label = (field: Field, gold: Gold, raw: Record<string, unknown>) => scoreField(field, gold, raw, known).label;

  it("speaker and listener: the person, whatever the name, width or hedge", () => {
    const say = (v: unknown) => label("speaker", { speaker: "Wren" }, { speaker: v });
    expect(["Wren", "ＷＲＥＮ", "the potter", "maybe Wren", "Wren?", "可能是 Wren"].map(say)).toEqual(Array(6).fill("correct"));
    expect(["Osk", "maybe Osk", "可能是小雨"].map(say)).toEqual(["drifted", "drifted", "drifted"]);
    expect([null, undefined, "", "unknown", "不确定", 7].map(say)).toEqual([...Array<string>(5).fill("missing"), "judge"]);
    expect(say("the girl with the red scarf")).toBe("judge");
  });

  it("speaker and listener exchanged is a swap; one of them wrong is not", () => {
    const gold = { speaker: "Wren", listener: "Osk" };
    expect(isSwapped(gold, { speaker: "Osk", listener: "the potter" }, known)).toBe(true);
    for (const raw of [{ speaker: "Osk", listener: "Osk" }, { speaker: "Osk" }, { speaker: "Wren", listener: "Osk" }]) expect(isSwapped(gold, raw, known)).toBe(false);
  });

  it("location: chapter and page exact; one page off is drifted and flagged", () => {
    const at = (chapter: unknown, page: unknown) => scoreField("location", { location: { chapter: "7", page: 12 } }, { chapter, page }, known);
    expect(at("chapter 007", "img_012_03")).toEqual({ label: "correct" });
    expect([at(7, 11), at("7", "013"), at(7, 14)]).toEqual([{ label: "drifted", near: true }, { label: "drifted", near: true }, { label: "drifted", near: false }]);
    expect(at(8, 12)).toEqual({ label: "drifted" });
    expect([at(7, null), at(null, 12)]).toEqual([{ label: "missing" }, { label: "missing" }]);
  });

  it("order: exact match and Kendall's tau", () => {
    const got = (order: unknown) => scoreField("order", { order: ["b", "c", "a", "d"] }, { order }, known);
    expect(got(["B", "C", "A", "D"])).toEqual({ label: "correct", tau: 1 });
    expect(got("BCAD")).toEqual({ label: "correct", tau: 1 });
    // One neighbouring pair exchanged: 5 pairs in order, 1 not, (5 - 1) / 6.
    expect(got("B, A, C, D")).toEqual({ label: "drifted", tau: 4 / 6 });
    expect(got(["D", "A", "C", "B"])).toEqual({ label: "drifted", tau: -1 });
    expect(got(["B", "A"])).toEqual({ label: "missing", tau: 1 });
    expect(got(["B", "C", "A", "D", "E"])).toEqual({ label: "invented", tau: 1 });
    expect(got(null)).toEqual({ label: "missing" });
    expect(kendall(["a", "b", "c"], ["c"])).toBeUndefined();
  });

  it("quoted line: error rate over normalized text; small to the judge, larger drifted, in no line invented", () => {
    expect(cer("abcd", "abxd")).toBe(0.25);
    expect(cer("abcd", "bcde")).toBe(0.5);
    expect(cer("abcd", "")).toBe(1);
    const got = (line: string) => scoreField("line", { line: "I never open it!!" }, { line }, known);
    expect(got("i never open it")).toEqual({ label: "correct", cer: 0 });
    // Normalized gold: "ineveropenit", 12 letters. One changed: 1/12. Six left out: 6/12.
    expect(got("I never open at")).toEqual({ label: "judge", cer: 1 / 12 });
    expect(got("open it")).toEqual({ label: "drifted", cer: 0.5 });
    expect(got("The bowl walks away").label).toBe("drifted");
    expect(got("A dragon ate the moon yesterday").label).toBe("invented");
  });

  it("speech nature is a closed list; plot and scene answers that differ go to the judge", () => {
    expect(["Thought.", "aloud", null].map((v) => label("nature", { nature: "thought" }, { nature: v }))).toEqual(["correct", "drifted", "missing"]);
    expect(["Ferry cabin", "on the ferry", null].map((v) => label("answer", { answer: "ferry cabin" }, { answer: v }))).toEqual(["correct", "judge", "missing"]);
  });

  const row = (id: string, cluster: number, l: Row["label"], more: Partial<Row> = {}): Row => ({ id, cluster, label: l, set: "main", stability: "volatile", kind: "quote_speaker", round: 1, arm: "off", field: "speaker", ...more });

  it("a rate counts the values given: missing, failed and unjudged are outside it", () => {
    const s = summarize([row("1", 0, "correct"), row("2", 0, "drifted", { swapped: true }), row("3", 1, "invented"), row("4", 1, "correct"), row("5", 1, "missing"), row("6", 1, "failed"), row("7", 1, "unjudged")], 1);
    expect(s).toMatchObject({ scored: 5, excluded: 2, correct: 2, drifted: 1, swapped: 1, invented: 1, missing: 1, given: 4, wrong_rate: 0.5 });
  });

  it("two arms are compared only on questions where both gave a value", () => {
    const a = [row("1", 0, "drifted"), row("2", 0, "drifted"), row("3", 1, "correct"), row("4", 1, "invented"), row("5", 1, "missing")];
    const b = [row("1", 0, "correct"), row("2", 0, "missing"), row("3", 1, "drifted"), row("4", 1, "correct"), row("5", 1, "correct")];
    // 1, 3 and 4 count: +1, -1, +1.
    expect(paired(a, b, 1)).toMatchObject({ both: 3, only_a_wrong: 2, only_b_wrong: 1, diff: 1 / 3 });
  });

  it("the interval resamples whole units and is the same for the same seed", () => {
    // Two units, rates 0 and 1: a resample gives 0, 0.5 or 1 with chances 1/4, 1/2, 1/4, so the interval is 0 to 1.
    const two = [0, 1].flatMap((cluster) => Array.from({ length: 50 }, () => ({ cluster, num: cluster, den: 1 })));
    expect(bootstrap(two, 7)).toEqual([0, 1]);
    expect(bootstrap(two.filter((p) => p.cluster === 0), 7)).toBeNull();
    const many = Array.from({ length: 40 }, (_, cluster) => ({ cluster, num: cluster % 4 === 0 ? 1 : 0, den: 1 }));
    const [lo, hi] = bootstrap(many, 7) as [number, number];
    expect(bootstrap(many, 7)).toEqual([lo, hi]);
    // Rate 0.25 over 40 units: standard error 0.068, so about 0.12 to 0.38.
    expect(lo).toBeGreaterThan(0.08);
    expect(lo).toBeLessThan(0.17);
    expect(hi).toBeGreaterThan(0.33);
    expect(hi).toBeLessThan(0.43);
  });
});
