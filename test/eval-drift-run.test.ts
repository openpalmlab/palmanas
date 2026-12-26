// The paid half of the drift eval, end to end against the fake endpoint: nothing here is sent anywhere or billed.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { knownWrong, loadData } from "../eval/drift/data.js";
import type { Data, Question } from "../eval/drift/data.js";
import { fakeEndpoint } from "../eval/drift/fake.js";
import type { FakeRequest } from "../eval/drift/fake.js";
import { answerInput, ARMS, fieldsAsked, repeats } from "../eval/drift/harness.js";
import { main } from "../eval/drift/main.js";
import { readLines } from "../eval/drift/model.js";
import { SAMPLE } from "../eval/drift/options.js";
import { NS } from "../eval/drift/recall.js";
import type { Results } from "../eval/drift/run-report.js";
import { replayLog } from "../src/alaya/index.js";
import { logDigest, readLog } from "../src/log/index.js";

const ENV = "PALMANAS_TEST_DRIFT_KEY";
const KEY = ["fake", "drift", "key", "0042"].join("-");
const TIMEOUT = 60_000;
const dirs: string[] = [];
const fresh = () => {
  const d = mkdtempSync(join(tmpdir(), "palmanas-drift-paid-"));
  dirs.push(d);
  return join(d, "out");
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
afterEach(() => vi.unstubAllEnvs());

const data = loadData({ corpus: join(SAMPLE, "corpus.jsonl"), questions: join(SAMPLE, "questions.jsonl"), regression: join(SAMPLE, "regression.jsonl"), aliases: join(SAMPLE, "aliases.json") }).data as Data;

interface Run {
  code: number;
  text: string;
  err: string;
  stdout: string;
  out: string;
  requests: FakeRequest[];
  results: Results;
}
type Send = (url: string, init: RequestInit) => void;
async function run(flags: string[], fake: Parameters<typeof fakeEndpoint>[0] = {}, spy: Send = () => undefined, consent = ["--paid"]): Promise<Run> {
  vi.stubEnv(ENV, KEY);
  const f = fakeEndpoint(fake);
  const out = fresh();
  let [err, stdout] = ["", ""];
  const code = await main(["run", "--sample", "--base-url", "http://127.0.0.1:9/v1", "--model", "m", "--key-env", ENV, "--price-in", "1", "--price-out", "1", "--max-tokens", "2000", "--out", out, ...consent, ...flags], {
    env: (n) => process.env[n],
    setEnv: () => undefined,
    readJson: () => ({}),
    out: (s) => (stdout += s),
    err: (s) => (err += s),
    fetch: ((url: string, init: RequestInit) => {
      spy(url, init);
      return f.fetch(url, init);
    }) as typeof fetch,
  });
  const json = code === 2 ? "{}" : readFileSync(join(out, "results.json"), "utf8");
  return { code, err, stdout, out, requests: f.requests, text: code === 2 ? "" : json + readFileSync(join(out, "summary.md"), "utf8"), results: JSON.parse(json) as Results };
}
const cell = (r: Results, round: number, arm: string) => r.analysis.find((a) => a.set === "main_volatile" && a.field === "speaker")?.arms.find((a) => a.round === round && a.arm === arm);

describe("a whole run on the invented sample", () => {
  it("finds the misbound speakers in the seeds and none in the observations, and leaks no text", async () => {
    const r = await run(["--max-usd", "1"]);
    expect([r.code, r.results.status]).toEqual([0, "finished"]);
    // The fake dream gives every third line the speaker before it: three of the five speaker questions hit such a line.
    expect(cell(r.results, 1, "off")).toMatchObject({ scored: 5, correct: 2, drifted: 3 });
    expect(cell(r.results, 1, "only")).toMatchObject({ scored: 5, correct: 5, drifted: 0 });
    expect(cell(r.results, 0, "off")).toMatchObject({ missing: 5, given: 0, wrong_rate: null });
    expect(r.results.states.map((s) => [s.round, s.active_seeds])).toEqual([[0, 0], [1, 17], [2, 17], [4, 17]]);
    const written = [...data.texts, KEY].filter((t) => t.length >= 8);
    for (const t of written) expect(r.text).not.toContain(t);
    expect(r.text).not.toContain("[redacted]");
  }, TIMEOUT);

  it("the answerer sees the question and the memory, never the gold answer, the evidence or the unit asked for", async () => {
    const r = await run(["--max-usd", "1", "--rounds", "0"]);
    const asked = r.requests.filter((x) => x.role === "answerer");
    expect(asked).toHaveLength(15);
    for (const x of asked) expect(Object.keys(x.data)).toEqual(["question", "fields", "memory"]);
    // "end of the clip" is an evidence note: the judge's only.
    expect(JSON.stringify(asked)).not.toContain("end of the clip");
    expect(JSON.stringify(r.requests.filter((x) => x.role === "judge"))).toContain("end of the clip");
  }, TIMEOUT);

  it("arms read one saved state and leave it as it was, in any order", async () => {
    const r = await run(["--max-usd", "1", "--rounds", "1"]);
    const dir = join(r.out, "work", "states", "r1");
    expect(logDigest(readLog(dir, NS))).toBe(r.results.states[0]?.log_digest);
    const ask = async (arms: readonly (typeof ARMS)[number][]) => {
      const alaya = replayLog(readLog(dir, NS));
      const got: Record<string, unknown> = {};
      for (const arm of arms) for (const q of data.questions) got[`${arm} ${q.id}`] = await answerInput(alaya, q, arm, 10, data.natures);
      return got;
    };
    expect(await ask([...ARMS].reverse())).toEqual(await ask(ARMS));
  }, TIMEOUT);
});

describe("money", () => {
  it.each(["dream", "answerer", "judge"] as const)("the cap stops before a %s call it cannot cover, and a resume goes on without paying twice", async (role) => {
    // The judge is made dear, so that the calls before its first one fit under a cap that its worst case does not.
    const once = ["--concurrency", "1", "--rounds", "0,1", "--judge-price-out", role === "judge" ? "20" : "1"];
    const full = await run(["--max-usd", "1", ...once]);
    const calls = readLines<{ n: number; role: string; worst: number; cost: number }>(join(full.out, "work", "calls.jsonl"));
    const last = new Map(calls.map((c) => [c.n, c]));
    const first = [...last.values()].find((c) => c.role === role) as { n: number; worst: number };
    const before = [...last.values()].filter((c) => c.n < first.n).reduce((s, c) => s + c.cost, 0);
    const cap = String(before + first.worst * 0.99);
    const cut = await run(["--max-usd", cap, ...once]);
    expect(cut.code).toBe(3);
    expect(cut.results.budget.stopped).toMatchObject({ role });
    expect(cut.results.budget.spent).toBeLessThanOrEqual(Number(cap));
    expect(cut.requests).toHaveLength(first.n);
    // What was answered is kept, and what is missing is said: 6 arms (2 rounds, 3 arms) of 15 questions.
    const answered = new Set(cut.results.rows.map((x) => `${x.round} ${x.arm} ${x.id}`)).size;
    expect(cut.results.incomplete).toMatchObject({ planned: 90, missing: 90 - answered, rounds_not_reached: [1] });
    for (const t of [cut.text, cut.stdout]) expect(t).toContain(`${90 - answered} of 90 answers are missing`);
    expect(full.results.incomplete).toEqual({ planned: 90, missing: 0, rounds_not_reached: [], arms: [] });
    const rest = await run(["--max-usd", "1", ...once, "--resume", cut.out]);
    expect(rest.code).toBe(0);
    expect(cut.requests.length + rest.requests.length).toBe(full.requests.length);
    expect(rest.results.budget.spent).toBeCloseTo(full.results.budget.spent, 3);
    expect(rest.results.rows).toEqual(full.results.rows);
  }, TIMEOUT);

  it("before every request of every role its full worst case fits under what is left of the cap", async () => {
    const prices = { m: [1, 1], a: [2, 3], j: [5, 7] } as Record<string, [number, number]>;
    const cap = 0.35;
    let settled = 0;
    const sent = new Set<string>();
    const r = await run(["--max-usd", String(cap), "--concurrency", "1", "--answer-model", "a", "--answer-price-in", "2", "--answer-price-out", "3", "--judge-model", "j", "--judge-price-in", "5", "--judge-price-out", "7"], {}, (_url, init) => {
      const text = String(init.body);
      const body = JSON.parse(text) as { model: string; max_tokens: number };
      const [i, o] = prices[body.model] as [number, number];
      sent.add(body.model);
      expect(settled + (Buffer.byteLength(text) * i + body.max_tokens * o) / 1e6).toBeLessThanOrEqual(cap);
      // The fake endpoint bills a token per 4 bytes; its short answer is left out, so this sum is a little low.
      settled += (Math.ceil(Buffer.byteLength(text) / 4) * i) / 1e6;
    });
    expect(sent).toEqual(new Set(["m", "a", "j"]));
    expect(r.results.budget.spent).toBeGreaterThanOrEqual(settled);
    expect(r.results.budget.spent).toBeLessThanOrEqual(cap);
  }, TIMEOUT);

  it.each(["answerer", "judge"] as const)("a failed %s call is not sent again and stays at its worst case", async (role) => {
    let sent = 0;
    const r = await run(["--max-usd", "50", "--rounds", "0", "--concurrency", "1"], { status: { [role]: 500 } }, () => sent++);
    const calls = new Map(readLines<{ n: number; stage: string; run: string; role: string; worst: number; cost: number; accounting: string }>(join(r.out, "work", "calls.jsonl")).map((c) => [c.n, c]));
    expect(calls.size).toBe(sent);
    // One call per question, arm and role. (Two arms with the same request share an answer, but each asks for itself after a failure.)
    expect(new Set([...calls.values()].map((c) => `${c.stage} ${c.run} ${c.role}`)).size).toBe(sent);
    const failed = [...calls.values()].filter((c) => c.role === role);
    expect(failed.length).toBeGreaterThan(0);
    for (const c of failed) expect([c.accounting, c.cost]).toEqual(["worst_case", c.worst]);
  }, TIMEOUT);

  it("nothing is sent without --paid, without a cap, or with a model whose price is not given", async () => {
    const cap = ["--max-usd", "1"];
    for (const [flags, message, consent] of [
      [cap, "needs --paid", []],
      [[], "--max-usd", ["--paid"]],
      [[...cap, "--dry-run"], "exclude each other", ["--paid"]],
      [[...cap, "--answer-model", "a"], "--answer-price-in is required", ["--paid"]],
      [[...cap, "--answer-model", "a", "--answer-price-in", "1"], "--answer-price-out is required", ["--paid"]],
      [[...cap, "--judge-model", "j"], "--judge-price-in is required", ["--paid"]],
      [[...cap, "--judge-price-out", "0"], "--judge-price-out must be", ["--paid"]],
      // Back to the dream's model, but the price at hand is the answerer's.
      [[...cap, "--answer-model", "a", "--answer-price-in", "1", "--answer-price-out", "1", "--judge-model", "m"], "--judge-price-in is required", ["--paid"]],
    ] as [string[], string, string[]][]) {
      const r = await run(flags, {}, undefined, consent);
      expect([r.code, r.requests.length], message).toEqual([2, 0]);
      expect(r.err).toContain(message);
    }
    // The dream's own price has no default either.
    const f = fakeEndpoint();
    let err = "";
    const code = await main(["run", "--sample", "--paid", "--max-usd", "1", "--base-url", "http://127.0.0.1:9/v1", "--model", "m", "--key-env", ENV, "--out", fresh()], { env: () => KEY, setEnv: () => undefined, readJson: () => ({}), out: () => undefined, err: (s) => (err += s), fetch: f.fetch });
    expect([code, f.requests.length, err.includes("--price-in is required")]).toEqual([2, 0, true]);
  }, TIMEOUT);

  it("a dry run sends nothing", async () => {
    const r = await run(["--max-usd", "1", "--dry-run"], {}, undefined, []);
    expect([r.code, r.requests.length, r.results.config.dry_run]).toEqual([0, 0, true]);
  }, TIMEOUT);

  it("the key is sent as the authorization and is in no file and no output, however the run ends", async () => {
    const files = (dir: string): string[] => readdirSync(dir).map((n) => join(dir, n)).flatMap((p) => (statSync(p).isDirectory() ? files(p) : [p]));
    let authorized = 0;
    const spy: Send = (_url, init) => {
      expect(String(init.body)).not.toContain(KEY);
      if (new Headers(init.headers).get("authorization") === `Bearer ${KEY}`) authorized++;
    };
    for (const [flags, fake, code] of [[["--max-usd", "1"], {}, 0], [["--max-usd", "0.03"], {}, 3], [["--max-usd", "50", "--rounds", "0"], { status: { answerer: 503 } }, 4]] as [string[], Parameters<typeof fakeEndpoint>[0], number][]) {
      const r = await run(flags, fake, spy);
      expect(r.code).toBe(code);
      const written = files(r.out);
      expect(written.length).toBeGreaterThan(3);
      for (const p of written) expect(readFileSync(p, "utf8").includes(KEY), p).toBe(false);
      expect(r.err + r.stdout).not.toContain(KEY);
    }
    expect(authorized).toBeGreaterThan(0);
    // A key typed where a flag belongs is not repeated in the message.
    for (const typed of [KEY, `--key=${KEY}`]) {
      const r = await run(["--max-usd", "1", typed]);
      expect([r.code, r.err.includes("unknown argument"), r.err.includes(KEY)]).toEqual([2, true, false]);
    }
  }, TIMEOUT);

  it("an endpoint that only fails stops the run; nothing is asked twice", async () => {
    const r = await run(["--max-usd", "50", "--rounds", "0", "--concurrency", "1"], { status: { answerer: 503 } });
    expect([r.code, r.requests.length]).toEqual([4, 10]);
    expect(r.results.budget.spent).toBeGreaterThan(0);
    expect(new Set(r.requests.map((x) => x.data.question)).size).toBe(10);
  }, TIMEOUT);

  it("a dream call that failed at the endpoint is not taken for a round without seeds", async () => {
    const r = await run(["--max-usd", "50", "--rounds", "1"], { status: { dream: 502 } });
    expect([r.code, r.results.rows.length]).toEqual([4, 0]);
    const next = await run(["--max-usd", "50", "--rounds", "1", "--resume", r.out]);
    expect([next.code, next.results.states[0]?.active_seeds]).toEqual([0, 17]);
  }, TIMEOUT);

  it("an unusable output counts as no result, not as a wrong or missing one", async () => {
    const r = await run(["--max-usd", "1", "--rounds", "0"], { reply: { answerer: "I cannot say.", dream: "[]" } });
    expect(cell(r.results, 0, "only")).toMatchObject({ scored: 0, excluded: 5, given: 0 });
    const d = await run(["--max-usd", "1", "--rounds", "1"], { reply: { dream: "[]" } });
    expect(d.results.states[0]?.failed).toEqual({ "output.schema": 1 });
  }, TIMEOUT);

  it("usage errors send nothing: no cap, a remote endpoint without consent, a resume with other inputs or settings", async () => {
    const first = await run(["--max-usd", "1", "--rounds", "0"]);
    for (const [flags, message] of [
      [[], "--max-usd"],
      [["--max-usd", "1", "--base-url", "https://example.com/v1"], "more than once"],
      [["--max-usd", "1", "--verifier-model", "x"], "no meaning here"],
      [["--max-usd", "1", "--resume", SAMPLE], "--resume must be outside the repository"],
      [["--max-usd", "1", "--resume", first.out, "--k", "5"], "the earlier run had other"],
    ] as const) {
      const r = await run([...flags]);
      expect([r.code, r.requests.length]).toEqual([2, 0]);
      expect(r.err).toContain(message);
    }
  }, TIMEOUT);
});

describe("known errors of the regression set", () => {
  const q = (fields: Question["fields"], unit = "3"): Pick<Question, "fields" | "unit"> => ({ fields, unit });
  const hit = (x: Pick<Question, "fields" | "unit">, wrong: unknown, raw: Record<string, unknown>) => x.fields.map((f) => repeats(f, knownWrong(x, wrong), raw, data));

  it("a location repeats by chapter and page, an order by its labels, a person by who it is", () => {
    const at = q(["location"]);
    expect([hit(at, { chapter: 3, img: "p04_t01" }, { chapter: "chapter 3", page: 4 }), hit(at, { page: 4 }, { chapter: 3, page: "page 4 of 9" })]).toEqual([[true], [true]]);
    expect([hit(at, { chapter: 3, page: 4 }, { chapter: 3, page: 5 }), hit(at, { chapter: 3, page: 4 }, { chapter: "extra 3", page: 4 }), hit(at, { chapter: 3, page: 4 }, { chapter: null, page: 4 })]).toEqual([[false], [false], [false]]);
    const order = q(["order"]);
    expect([hit(order, "CAB", { order: ["C", "A", "B"] }), hit(order, ["C", "A", "B"], { order: "C, A, B" }), hit(order, { order: ["C", "A", "B"] }, { order: "CAB" })]).toEqual([[true], [true], [true]]);
    expect([hit(order, "CAB", { order: "CBA" }), hit(order, "CAB", { order: "CA" }), hit(order, "CAB", { order: null })]).toEqual([[false], [false], [false]]);
    const who = q(["speaker", "listener"]);
    expect([hit(who, "Osk", { speaker: "maybe Osk", listener: "Osk" }), hit(who, { listener: "Osk" }, { speaker: "Osk", listener: "Osk" })]).toEqual([[true, false], [false, true]]);
  });

  it("an entry nothing can be read from is said to be uncounted", async () => {
    expect([knownWrong(q(["location"]), "chapter 3"), knownWrong(q(["location"]), { chapter: 3 }), knownWrong(q(["order"]), "B")]).toEqual([{}, {}, {}]);
    const r = await run(["--max-usd", "1", "--rounds", "0"]);
    expect(r.results.inputs.known_errors).toEqual({ listed: 2, unreadable: 0 });
    expect(r.text).toContain("Known wrong answers: 2 listed, 0 of them not readable");
  }, TIMEOUT);

  it("the answerer is asked for the page as an integer only", () => {
    expect(fieldsAsked({ ...(data.questions[0] as Question), fields: ["location"] }, []).page).toMatch(/one integer and nothing else/);
  });
});
