// The paid half of the drift eval, end to end against the fake endpoint: nothing here is sent anywhere or billed.
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { knownWrong, loadData } from "../eval/drift/data.js";
import type { Data, Question } from "../eval/drift/data.js";
import { fakeEndpoint } from "../eval/drift/fake.js";
import type { FakeRequest } from "../eval/drift/fake.js";
import { answerInput, ARMS, fieldsAsked, openWork, repeats } from "../eval/drift/harness.js";
import { main } from "../eval/drift/main.js";
import { readLines } from "../eval/drift/model.js";
import { parseDrift, SAMPLE } from "../eval/drift/options.js";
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
interface How {
  spy?: Send;
  consent?: string[];
  base?: string;
  sample?: boolean;
  config?: unknown;
  out?: string;
}
const flagsOf = (base: string): string[] => ["--base-url", base, "--model", "m", "--key-env", ENV, "--price-in", "1", "--price-out", "1", "--max-tokens", "2000"];
async function run(flags: string[], fake: Parameters<typeof fakeEndpoint>[0] = {}, { spy = () => undefined, consent = ["--paid"], base = "http://127.0.0.1:9/v1", sample = true, config = {}, out = fresh() }: How = {}): Promise<Run> {
  vi.stubEnv(ENV, KEY);
  const f = fakeEndpoint(fake);
  let [err, stdout] = ["", ""];
  const code = await main(["run", ...(sample ? ["--sample"] : []), ...flagsOf(base).filter((_, i, a) => !flags.includes(a[i - (i % 2)] as string)), "--out", out, ...consent, ...flags], {
    env: (n) => process.env[n],
    setEnv: () => undefined,
    readJson: () => config,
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

interface Ledger {
  n: number;
  role: string;
  worst: number;
  cost: number;
  accounting: string;
}

describe("going on from an earlier run", () => {
  // Which request of the role hangs: one that comes after some that were paid for.
  it.each([["dream", 1], ["answerer", 5], ["judge", 1]] as const)("a run killed inside a %s call goes on with every paid answer kept, but not while it is alive", async (role, nth) => {
    vi.stubEnv(ENV, KEY);
    // A local endpoint that answers until that call and lets it hang.
    const fake = fakeEndpoint();
    let hanging = (): void => undefined;
    const inCall = new Promise<void>((resolve) => (hanging = resolve));
    const server = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (p: Buffer) => parts.push(p));
      req.on("end", () => {
        void fake.fetch("", { body: Buffer.concat(parts).toString("utf8") }).then(async (r) => {
          if (fake.requests.at(-1)?.role === role && fake.requests.filter((x) => x.role === role).length === nth) hanging();
          else res.end(await r.text());
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const flags = ["--max-usd", "1", "--rounds", "0,1", "--concurrency", "1"];
    const out = fresh();
    const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(SAMPLE, "..", "run.mjs"), "run", "--sample", "--paid", ...flagsOf(base), "--out", out, ...flags], { stdio: "ignore", env: { ...process.env, [ENV]: KEY } });
    try {
      const ended = new Promise((resolve) => child.once("exit", resolve));
      expect(await Promise.race([inCall.then(() => "in the call"), ended.then(() => "exited early")])).toBe("in the call");
      const lock = join(out, "work", "LOCK");

      const early = await run([...flags, "--resume", out], {}, { base });
      expect([early.code, early.requests.length, existsSync(lock)]).toEqual([2, 0, true]);
      expect(early.err).toContain(`locked by process ${child.pid} on this machine`);
      const second = await run(flags, {}, { base, out });
      expect([second.code, second.requests.length]).toEqual([2, 0]);

      child.kill("SIGKILL");
      await ended;
      expect(existsSync(lock)).toBe(true);
      const rest = await run([...flags, "--resume", out], {}, { base });
      const full = await run(flags, {}, { base });
      expect([rest.code, rest.results.status]).toEqual([0, "finished"]);
      expect(rest.results.rows).toEqual(full.results.rows);
      // Only the call that was cut off is made again; it stays in the ledger at its worst case.
      expect(fake.requests.length).toBeGreaterThan(1);
      expect(rest.requests).toHaveLength(full.requests.length - (fake.requests.length - 1));
      expect(rest.requests[0]).toEqual(fake.requests.at(-1));
      const cut = readLines<Ledger>(join(out, "work", "calls.jsonl")).at(-1) as Ledger;
      expect([cut.role, cut.accounting]).toEqual([role, "worst_case"]);
      expect(rest.results.budget.spent).toBeCloseTo(full.results.budget.spent + cut.worst, 3);
      // Both are over: no lock is left, in the earlier directory neither.
      expect([existsSync(lock), existsSync(join(rest.out, "work", "LOCK"))]).toEqual([false, false]);
    } finally {
      child.kill("SIGKILL");
      server.closeAllConnections();
      server.close();
    }
  }, TIMEOUT);

  it("a lock whose owner may be alive or cannot be looked up is not taken for a dead one", async () => {
    const flags = ["--max-usd", "1", "--rounds", "0"];
    const first = await run(flags);
    const [lock, log] = [join(first.out, "work", "LOCK"), join(first.out, "work", "log", NS, "LOCK")];
    const refused = async (path: string) => {
      const r = await run([...flags, "--resume", first.out]);
      expect([r.code, r.requests.length]).toEqual([2, 0]);
      expect(r.err).toContain(`delete ${path}`);
    };
    for (const path of [lock, log]) {
      for (const text of ["", JSON.stringify({ pid: 1, host: "some-other-host", acquired: "", token: "" })]) {
        writeFileSync(path, text);
        await refused(path);
      }
      rmSync(path);
    }
    // The killed run's process number now belongs to another program.
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      const info = JSON.stringify({ pid: other.pid, host: hostname(), acquired: "", token: "" });
      for (const path of [lock, log]) writeFileSync(path, info);
      await refused(`${lock} and ${log}`);
      expect(readFileSync(lock, "utf8")).toBe(info);
      for (const path of [lock, log]) rmSync(path);
      expect((await run([...flags, "--resume", first.out])).code).toBe(0);
      for (const path of [lock, log]) writeFileSync(path, info);
    } finally {
      const gone = new Promise((resolve) => other.once("exit", resolve));
      other.kill("SIGKILL");
      await gone;
    }
    expect((await run([...flags, "--resume", first.out])).code).toBe(0);
  }, TIMEOUT);

  it("two runs cannot start on one directory at once, and neither can two resumes of one run", async () => {
    const first = await run(["--max-usd", "1", "--rounds", "0"]);
    const options = (more: string[]) => parseDrift(["run", "--sample", "--paid", ...flagsOf("http://127.0.0.1:9/v1"), "--max-usd", "1", "--rounds", "0", ...more], () => ({}));
    // Both have read their options before either has written anything.
    const out = fresh();
    const [a, b] = [options(["--out", out]), options(["--out", out])];
    const running = openWork(a, data);
    expect(() => openWork(b, data)).toThrow("--out is in use by another run");
    running.release();
    const [c, d] = [options(["--out", fresh(), "--resume", first.out]), options(["--out", fresh(), "--resume", first.out])];
    const resumed = openWork(c, data);
    expect(() => openWork(d, data)).toThrow("the earlier run is locked by process");
    resumed.release();
    openWork(d, data).release();
  }, TIMEOUT);

  /** A resume in a process of its own, with `before` run first in it; `before` can change `fs`. */
  const resumeWith = async (before: string, flags: string[], out: string): Promise<{ signal: string | null; code: number | null; err: string }> => {
    const setup = `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; ${before}; syncBuiltinESMExports();`;
    const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", "--import", `data:text/javascript,${encodeURIComponent(setup)}`, join(SAMPLE, "..", "run.mjs"), "run", "--sample", "--paid", ...flagsOf("http://127.0.0.1:9/v1"), "--out", out, ...flags], { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, [ENV]: KEY } });
    let err = "";
    child.stderr.on("data", (d: Buffer) => (err += d.toString("utf8")));
    return new Promise((resolve) => child.once("close", (code, signal) => resolve({ signal, code, err })));
  };

  it("a resume killed while it copies the earlier run leaves nothing that pays for finished answers again", async () => {
    const flags = ["--max-usd", "1", "--rounds", "0,1"];
    const first = await run(flags);
    const cut = fresh();
    // Killed when it comes to the finished answers.
    const died = await resumeWith(`const cp = fs.cpSync; fs.cpSync = (from, to, o) => cp(from, to, { ...o, filter: (f, t) => { if (f.endsWith("steps.jsonl")) process.kill(process.pid, "SIGKILL"); return o.filter(f, t); } })`, [...flags, "--resume", first.out], cut);
    expect([died.code === 0, died.err]).toEqual([false, ""]);
    expect([existsSync(join(cut, "work", "LOCK")), existsSync(join(cut, "work", "steps.jsonl"))]).toEqual([true, false]);
    const again = await run([...flags, "--resume", cut]);
    expect([again.code, again.requests.length]).toEqual([2, 0]);
    expect(again.err).toContain("resume from the run it was copying");
    const rest = await run([...flags, "--resume", first.out]);
    expect([rest.code, rest.requests.length]).toEqual([0, 0]);
    expect(rest.results.rows).toEqual(first.results.rows);
  }, TIMEOUT);

  it("a lock that another run takes away between seeing and reading it is reported as taken", async () => {
    const flags = ["--max-usd", "1", "--rounds", "0"];
    const first = await run(flags);
    writeFileSync(join(first.out, "work", "LOCK"), "");
    const r = await resumeWith(`const seen = fs.existsSync; fs.existsSync = (p) => { const there = seen(p); if (there && String(p).endsWith("LOCK")) fs.rmSync(p); return there; }`, [...flags, "--resume", first.out], fresh());
    expect([r.code, r.err]).toEqual([2, "drift: --resume: another run has just taken the lock of the earlier run; nothing was sent\n"]);
  }, TIMEOUT);

  it("rounds can be added at the end: nothing finished is sent again or changed", async () => {
    const files = (dir: string): Record<string, string> => Object.fromEntries((readdirSync(dir, { recursive: true }) as string[]).filter((f) => statSync(join(dir, f)).isFile()).map((f) => [f, readFileSync(join(dir, f), "utf8")]));
    const flags = ["--max-usd", "1", "--concurrency", "1", "--rounds"];
    const first = await run([...flags, "0,1,2"]);
    const before = files(first.out);
    const more = await run([...flags, "0,1,2,4", "--resume", first.out]);
    const whole = await run([...flags, "0,1,2,4"]);
    expect([more.code, more.results.status, more.results.config.rounds]).toEqual([0, "finished", [0, 1, 2, 4]]);
    // Together the two sent what one run over all rounds sends, and found the same.
    expect(more.requests.length).toBeGreaterThan(0);
    // (A dream request holds the time its records were written, which differs between two runs.)
    const sent = (r: Run) => r.requests.map((x) => (x.role === "dream" ? "dream" : x));
    expect([...sent(first), ...sent(more)]).toEqual(sent(whole));
    expect(more.results.rows).toEqual(whole.results.rows);
    expect(files(first.out)).toEqual(before);
    const early = (r: Results) => {
      const upTo2 = <T extends { round: number }>(xs: readonly T[]) => xs.filter((x) => x.round <= 2);
      return JSON.stringify([upTo2(r.rows), upTo2(r.states), upTo2(r.arms), r.analysis.map((a) => [a.set, a.field, upTo2(a.arms), upTo2(a.pairs)])]);
    };
    expect(early(more.results)).toBe(early(first.results));

    for (const rounds of ["0,1", "0,2", "1,2", "0,1,3", "0,1,3,4"]) {
      const r = await run([...flags, rounds, "--resume", first.out]);
      expect([r.code, r.requests.length], rounds).toEqual([2, 0]);
      expect(r.err, rounds).toContain("the earlier run had other settings: --rounds. ");
    }
    // Another order is no list of rounds at all.
    const r = await run([...flags, "0,2,1", "--resume", first.out]);
    expect([r.code, r.requests.length]).toEqual([2, 0]);
  }, TIMEOUT);

  it("is refused when anything that changes a request, its price or the comparison differs, by name", async () => {
    // Every role has its own model and prices, so that each flag below changes one setting only.
    const settings: Record<string, string> = { "--rounds": "0,1", "--k": "10", "--batch-bytes": "65536", "--seed": "1", "--max-tokens": "2000", "--price-in": "1", "--price-out": "1", "--model": "m", "--base-url": "http://127.0.0.1:9/v1", "--answer-model": "a", "--answer-price-in": "1", "--answer-price-out": "1", "--answer-max-tokens": "2048", "--judge-model": "j", "--judge-price-in": "1", "--judge-price-out": "1", "--reasoning-effort": "low" };
    const flags = (change: Record<string, string> = {}) => ["--max-usd", "1", ...Object.entries({ ...settings, ...change }).flat()];
    const first = await run(flags());
    expect(first.code).toBe(0);
    const other: Record<string, string> = { "--rounds": "0,2", "--k": "9", "--batch-bytes": "60000", "--seed": "2", "--max-tokens": "1999", "--price-in": "2", "--price-out": "2", "--model": "m2", "--base-url": "http://127.0.0.1:9/v2", "--answer-model": "a2", "--answer-price-in": "2", "--answer-price-out": "2", "--answer-max-tokens": "1024", "--judge-model": "j2", "--judge-price-in": "2", "--judge-price-out": "2", "--reasoning-effort": "high" };
    expect(Object.keys(other)).toEqual(Object.keys(settings));
    const refused = async (now: string[], name: string, how: How = {}) => {
      const r = await run([...now, "--resume", first.out], {}, how);
      expect([r.code, r.requests.length], name).toEqual([2, 0]);
      expect(r.err, name).toContain(`the earlier run had other settings: ${name}. `);
    };
    for (const [flag, value] of Object.entries(other)) await refused(flags({ [flag]: value }), flag);
    await refused([...flags(), "--max-completion-tokens"], "--max-completion-tokens");
    await refused([...flags(), "--dry-run"], "--dry-run", { consent: [] });

    // Other files, and a version of the tool with other prompts.
    const file = join(first.out, "work", "settings.json");
    const kept = readFileSync(file, "utf8");
    for (const name of ["the input files", "the prompts (another version of this tool)"]) {
      writeFileSync(file, JSON.stringify({ ...(JSON.parse(kept) as object), [name]: "other" }));
      await refused(flags(), name);
    }
    writeFileSync(file, kept);

    // The cap, the timeout and the concurrency may change, and nothing is paid for again.
    const same = await run([...flags(), "--timeout-ms", "1000", "--concurrency", "2", "--resume", first.out].map((x, i) => (i === 1 ? "2" : x)));
    expect([same.code, same.requests.length, same.results.budget.spent]).toEqual([0, 0, first.results.budget.spent]);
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
    expect(full.results.incomplete).toEqual({ planned: 90, missing: 0, rounds_not_reached: [], arms: [], failed_batches: 0, fields_without_result: 0 });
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
    const r = await run(["--max-usd", String(cap), "--concurrency", "1", "--answer-model", "a", "--answer-price-in", "2", "--answer-price-out", "3", "--judge-model", "j", "--judge-price-in", "5", "--judge-price-out", "7"], {}, { spy: (_url, init) => {
      const text = String(init.body);
      const body = JSON.parse(text) as { model: string; max_tokens: number };
      const [i, o] = prices[body.model] as [number, number];
      sent.add(body.model);
      expect(settled + (Buffer.byteLength(text) * i + body.max_tokens * o) / 1e6).toBeLessThanOrEqual(cap);
      // The fake endpoint bills a token per 4 bytes; its short answer is left out, so this sum is a little low.
      settled += (Math.ceil(Buffer.byteLength(text) / 4) * i) / 1e6;
    } });
    expect(sent).toEqual(new Set(["m", "a", "j"]));
    expect(r.results.budget.spent).toBeGreaterThanOrEqual(settled);
    expect(r.results.budget.spent).toBeLessThanOrEqual(cap);
  }, TIMEOUT);

  it.each(["answerer", "judge"] as const)("a failed %s call is not sent again and stays at its worst case", async (role) => {
    let sent = 0;
    const r = await run(["--max-usd", "50", "--rounds", "0", "--concurrency", "1"], { status: { [role]: 500 } }, { spy: () => sent++ });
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
      const r = await run(flags, {}, { consent });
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
    const r = await run(["--max-usd", "1", "--dry-run"], {}, { consent: [] });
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
      const r = await run(flags, fake, { spy });
      expect(r.code).toBe(code);
      const written = files(r.out);
      expect(written.length).toBeGreaterThan(3);
      for (const p of written) expect(readFileSync(p, "utf8").includes(KEY), p).toBe(false);
      expect(r.err + r.stdout).not.toContain(KEY);
    }
    expect(authorized).toBeGreaterThan(0);
  }, TIMEOUT);

  it("what is typed where a flag belongs is not repeated, no letter of it", async () => {
    const secret = "abcdefsecretletters";
    for (const typed of [KEY, `--key=${KEY}`, `--${secret}`, `--${secret}-verifier`]) {
      const r = await run(["--max-usd", "1", typed]);
      expect([r.code, r.requests.length]).toEqual([2, 0]);
      expect(r.err).toMatch(/unknown argument|no meaning here/);
      expect(r.err).not.toMatch(/fake|0042|secret|abc|--key/);
      let err = "";
      for (const command of ["validate", "recall"]) expect(await main([command, "--sample", typed], { env: () => undefined, setEnv: () => undefined, readJson: () => ({}), out: () => undefined, err: (s) => (err += s) })).toBe(2);
      expect(err).not.toMatch(/fake|0042|secret|abc|--key/);
    }
    const r = await run(["--config", "c.json", "--max-usd", "1"], {}, { config: { [secret]: "x" } });
    expect([r.code, r.err.includes("unknown config key"), r.err.includes("secret")]).toEqual([2, true, false]);
  }, TIMEOUT);

  it.each(["dream", "answerer", "judge"] as const)("a %s call that reports 0 tokens is charged its worst case, and the summary says so", async (role) => {
    for (const usage of [{ prompt_tokens: 0, completion_tokens: 0 }, { prompt_tokens: 50, completion_tokens: 0 }, { prompt_tokens: 0, completion_tokens: 5 }]) {
      const r = await run(["--max-usd", "5", "--rounds", "0,1"], { usage: { [role]: usage } });
      expect(r.code).toBe(0);
      const calls = [...new Map(readLines<Ledger>(join(r.out, "work", "calls.jsonl")).map((c) => [c.n, c])).values()].filter((c) => c.role === role);
      expect(calls.length).toBeGreaterThan(0);
      for (const c of calls) expect([c.accounting, c.cost]).toEqual(["worst_case", c.worst]);
      const charged = calls.reduce((s, c) => s + c.worst, 0);
      expect(r.results.budget.spent).toBeGreaterThanOrEqual(charged);
      for (const t of [r.text, r.stdout]) expect(t).toContain(`${calls.length} call(s) were answered without believable usage (none, or 0 input or output tokens) and are charged at their full worst case, $${charged.toFixed(4)}`);
    }
  }, TIMEOUT);

  it("the cap holds against an endpoint that reports nothing", async () => {
    const zero = { prompt_tokens: 0, completion_tokens: 0 };
    const r = await run(["--max-usd", "0.05", "--rounds", "0"], { usage: { answerer: zero, judge: zero } });
    expect([r.code, r.results.budget.stopped?.role]).toEqual([3, "answerer"]);
    expect(r.results.budget.spent).toBeGreaterThan(0.04);
    expect(r.results.budget.spent).toBeLessThanOrEqual(0.05);
    // No usage at all: the call has no result, and it is charged and named the same way.
    const none = await run(["--max-usd", "5", "--rounds", "0"], { usage: { judge: null } });
    expect(none.code).toBe(5);
    expect(none.text).toMatch(/\d+ call\(s\) were answered without believable usage/);
  }, TIMEOUT);

  it("the summary says when the endpoint passed the output limit", async () => {
    const r = await run(["--max-usd", "5", "--rounds", "0"], { usage: { answerer: { prompt_tokens: 100, completion_tokens: 2049 } } });
    const n = r.requests.filter((x) => x.role === "answerer").length;
    for (const t of [r.text, r.stdout]) expect(t).toContain(`${n} call(s) reported more output than the limit sent`);
    expect((await run(["--max-usd", "5", "--rounds", "0"])).text).not.toContain("more output than the limit");
  }, TIMEOUT);

  it("a finished run with failed calls or unusable outputs does not exit with 0; once a resume filled the gaps it does", async () => {
    const once = ["--max-usd", "5", "--rounds", "0", "--concurrency", "1"];
    const cut = await run(once, { status: { judge: 500 } });
    expect([cut.code, cut.results.incomplete.missing > 0]).toEqual([5, true]);
    expect((await run([...once, "--resume", cut.out])).code).toBe(0);
    const words = await run(once, { reply: { answerer: "I cannot say." } });
    expect([words.code, words.results.status]).toEqual([5, "finished, with outputs that could not be used"]);
    expect((await run(once, { reply: { judge: "no label" } })).code).toBe(5);
    // Round 1 is not reported on, but the seeds of round 2 rest on it.
    const dream = await run(["--max-usd", "5", "--rounds", "0,2"], { reply: { dream: "[]" } });
    expect([dream.code, dream.results.incomplete.failed_batches]).toEqual([5, 2]);
    expect(dream.stdout).toContain("Outputs that could not be used: 2 dream batches");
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
      [["--max-usd", "1", "--base-url", "https://example.com/v1"], "--allow-external-llm"],
      [["--max-usd", "1", "--max-usd", "2"], "more than once"],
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
  type Asked = Pick<Question, "fields" | "gold">;
  const q = (fields: Question["fields"], gold: Question["gold"] = { location: { chapter: "3", page: 9 }, order: ["A", "B", "C"], speaker: "Wren", listener: "Pell" }): Asked => ({ fields, gold });
  const wrongs = (x: Asked, wrong: unknown) => knownWrong(x, wrong, data.known);
  const hit = (x: Asked, wrong: unknown, raw: Record<string, unknown>) => x.fields.map((f) => repeats(f, wrongs(x, wrong), raw, data));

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
    expect([wrongs(q(["location"]), "chapter 3"), wrongs(q(["location"]), { chapter: 3 }), wrongs(q(["order"]), "B")]).toEqual([{}, {}, {}]);
    const r = await run(["--max-usd", "1", "--rounds", "0"]);
    expect(r.results.inputs.known_errors).toEqual({ listed: 2, unreadable: 0 });
    expect(r.text).toContain("Known wrong answers: 2 listed, 0 of them not readable");
  }, TIMEOUT);

  it("only the field that was wrong counts, and only when it is wrong again", async () => {
    const who = q(["speaker", "listener"]);
    expect(wrongs(who, { speaker: "Wren", listener: "Osk" })).toEqual({ listener: "Osk" });
    // The listed error is about the listener, which is not scored here: it can never be repeated.
    expect(wrongs(q(["speaker"]), { speaker: "Wren", listener: "Osk" })).toEqual({});
    // q01 of the sample: Pell to Osk. The error seen before had the right speaker and the wrong listener.
    const dir = fresh();
    mkdirSync(dir);
    const q01 = JSON.parse(readFileSync(join(SAMPLE, "questions.jsonl"), "utf8").split("\n")[0] as string) as Record<string, unknown>;
    writeFileSync(join(dir, "r.jsonl"), JSON.stringify({ ...q01, id: "r01", drifted_answer: [{ speaker: "Pell", listener: "Wren" }] }));
    const files = ["--corpus", join(dir, "c.jsonl"), "--questions", join(dir, "q.jsonl"), "--regression", join(dir, "r.jsonl"), "--rounds", "0", "--max-usd", "1"];
    copyFileSync(join(SAMPLE, "corpus.jsonl"), join(dir, "c.jsonl"));
    copyFileSync(join(SAMPLE, "questions.jsonl"), join(dir, "q.jsonl"));
    const rows = async (listener: string) => (await run(files, { reply: { answerer: JSON.stringify({ speaker: "Pell", listener }) } }, { sample: false })).results.rows.filter((x) => x.id === "r01" && x.arm === "only").map((x) => [x.field, x.label, x.known_error === true]);
    expect(await rows("Osk")).toEqual([["speaker", "correct", false], ["listener", "correct", false]]);
    expect(await rows("Wren")).toEqual([["speaker", "correct", false], ["listener", "drifted", true]]);
  }, TIMEOUT);

  it("a listed location without a chapter means the right chapter, not the question's unit", () => {
    // The unit is a range of chapters, so it is no chapter to compare with.
    const at = { ...q(["location"], { location: { chapter: "7", page: 5 } }), unit: "1-10" };
    expect(hit(at, { img: "p04" }, { chapter: 7, page: 4 })).toEqual([true]);
    expect(hit(at, { img: "p04" }, { chapter: 8, page: 4 })).toEqual([false]);
    expect(hit(at, { chapter: 8, img: "p04" }, { chapter: 8, page: 4 })).toEqual([true]);
  });

  it("the answerer is asked for the page as an integer only", () => {
    expect(fieldsAsked({ ...(data.questions[0] as Question), fields: ["location"] }, []).page).toMatch(/one integer and nothing else/);
  });
});
