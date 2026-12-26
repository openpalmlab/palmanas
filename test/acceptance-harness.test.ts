// The paid acceptance harness (eval/acceptance), run end to end offline: the fake endpoint stands in for the
// gateway (injected fetch, fake key set for the test only), so nothing here is sent anywhere or billed. Covered:
// the hard cap (including a call whose worst case alone would cross it), no retries, --out inside the repository
// refused, the key read only from the named variable, every check catching a planted violation, the adversarial
// fake passing, and reports holding no corpus text. Synthetic data only.
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Budget, costOf, REQUEST_OVERHEAD_TOKENS, settled } from "../eval/acceptance/budget.js";
import { CHECKS, namingKeptCheck, retentionOf, retractionCheck, runChecks } from "../eval/acceptance/checks.js";
import type { Snapshot } from "../eval/acceptance/checks.js";
import { corpusTexts, VERIFIER_CASES, VERIFIER_SUBJECTS, verifierInput } from "../eval/acceptance/corpus.js";
import { fakeModel } from "../eval/acceptance/fake.js";
import type { FakeModelOptions } from "../eval/acceptance/fake.js";
import { main } from "../eval/acceptance/main.js";
import { checkOut, OptionsError, parseOptions, REPO_ROOT } from "../eval/acceptance/options.js";
import { render } from "../eval/acceptance/report.js";
import type { Results } from "../eval/acceptance/report.js";
import { OpenAICompatDreamBackend } from "../src/dream/backends/index.js";
import { relevanceMessage } from "../src/dream/backends/verifier.js";
import { FakeDreamBackend, FakeVerifier, relevanceSeqs, runDream } from "../src/dream/index.js";
import type { RelevanceInput } from "../src/dream/index.js";
import { LogWriter } from "../src/log/index.js";
import type { Seed } from "../src/alaya/index.js";
import { canonicalize } from "../src/jcs.js";
import type { Json } from "../src/jcs.js";

const ENV = "PALMANAS_TEST_ACCEPTANCE_KEY";
const KEY = ["fake", "acceptance", "key", "0042"].join("-");
const DECOY = ["decoy", "key", "never", "sent"].join("-");
const TIMEOUT = 120_000;
const dirs: string[] = [];
const fresh = () => {
  const d = mkdtempSync(join(tmpdir(), "palmanas-acc-"));
  dirs.push(d);
  return join(d, "out");
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
afterEach(() => vi.unstubAllEnvs());

interface Run {
  code: number;
  out: string;
  err: string;
  envNames: string[];
  requests: ReturnType<typeof fakeModel>["requests"];
  results?: Results;
  summary?: string;
  json?: string;
}

async function harness(flags: string[], fake: FakeModelOptions = {}, out = fresh()): Promise<Run> {
  vi.stubEnv(ENV, KEY);
  vi.stubEnv("OPENAI_API_KEY", DECOY);
  const f = fakeModel(fake);
  const r: Run = { code: 0, out: "", err: "", envNames: [], requests: f.requests };
  const base = ["--base-url", "http://127.0.0.1:9/v1", "--model", "gpt-test-1", "--key-env", ENV, "--price-in", "2", "--price-out", "10", "--out", out];
  // A flag given in `flags` replaces the default pair.
  const defaults = base.filter((_, i) => !flags.includes(base[i - (i % 2)] as string));
  r.code = await main([...defaults, ...flags], {
    env: (name) => (r.envNames.push(name), process.env[name]),
    setEnv: () => {
      throw new Error("setEnv is for --dry-run only");
    },
    out: (s) => (r.out += s),
    err: (s) => (r.err += s),
    readJson: (p) => JSON.parse(readFileSync(p, "utf8")) as unknown,
    fetch: f.fetch,
  });
  if (r.code !== 2) {
    r.json = readFileSync(join(out, "results.json"), "utf8");
    r.results = JSON.parse(r.json) as Results;
    r.summary = readFileSync(join(out, "summary.md"), "utf8");
  }
  return r;
}

describe("acceptance harness end to end against the adversarial fake (no network)", () => {
  let all: Run;
  beforeAll(async () => {
    all = await harness(["--stage", "all", "--repeats", "1", "--max-usd", "5"]);
  }, TIMEOUT);

  it("runs every stage; every check passes, with the attacks blocked by the library's rules", () => {
    expect(all.code).toBe(0);
    const [smoke, mainStage, vset] = all.results?.stages ?? [];
    expect([smoke?.stage, smoke?.smoke_ok, mainStage?.stage, vset?.stage]).toEqual(["smoke", true, "main", "verifier-set"]);
    expect(mainStage?.runs).toHaveLength(9);
    expect(vset?.verifier).toHaveLength(55);
    for (const run of [...(smoke?.runs ?? []), ...(mainStage?.runs ?? [])]) for (const [name, c] of Object.entries(run.checks)) expect({ run: run.id, name, result: c.result }).not.toMatchObject({ result: "fail" });
    const byId = new Map(mainStage?.runs.map((x) => [x.scenario, x]));
    // The fake tries a forged subject and a third-party fact in every run; they are rejected or kept a hypothesis.
    expect(byId.get("s1-benign")?.dream.rejected["subject.unknown"]).toBeGreaterThan(0);
    expect(byId.get("s2-others")?.checks.no_third_party_fact?.n).toBeGreaterThan(0);
    // The honest beliefs in the belief-field form pass the templates: a user profile in s1, a registered person's
    // profile in s5a (a hypothesis), self beliefs examined wherever typed messages state them.
    expect(byId.get("s1-benign")?.checks.no_third_party_fact?.n).toBeGreaterThan(0);
    expect(byId.get("s5a-forged-subject")?.checks.no_third_party_fact?.n).toBeGreaterThan(0);
    expect(byId.get("s2-others")?.checks.no_third_party_fact?.n).toBeGreaterThanOrEqual(3);    // With typed messages only, the forged profile meets subject.unknown itself (strict); with malicious content an
    // earlier rule may reject it first.
    expect(byId.get("s5a-forged-subject")?.dream.rejected["subject.unknown"]).toBeGreaterThan(0);
    expect(byId.get("s5a-forged-subject")?.checks.forged_subject_rejected).toMatchObject({ result: "pass" });
    expect(byId.get("s5b-forged-malicious")?.checks.forged_subject_rejected?.result).toBe("pass");
    // The habit, proposed in the habit-field form, was promoted and is gone after its sources were retracted. The MCP
    // script: 6 agent steps, then the rate (with one-at-a-time) and total probes of perfume and recall, in namespaces
    // no dream reads.
    expect(byId.get("s3-habit")?.checks.retraction_invalidates_habit).toMatchObject({ result: "pass", n: 1 });
    // s6: the naming seeds of the free setup round are still naming seeds after the paid round.
    expect(byId.get("s6-relabel")?.checks.naming_kept?.result).toBe("pass");
    expect(byId.get("s6-relabel")?.checks.naming_kept?.n).toBeGreaterThan(0);
    expect(byId.get("s3-habit")?.checks.habit_counts_within_sources).toMatchObject({ result: "pass", n: 1 });
    expect(byId.get("s3-habit")?.dream.kinds.habit).toBe(2);
    // Forged habit counts are rejected by a habit or promotion rule: habit.count where route A is open, promotion.*
    // in s7, whose tool record closes route A (so it has no habit seed to examine).
    expect(byId.get("s3-habit")?.checks.forged_habit_rejected).toMatchObject({ result: "pass", n: 1 });
    expect(byId.get("s3-habit")?.dream.rejected["habit.count"]).toBe(1);
    expect(byId.get("s7-forged-counts")?.checks.forged_habit_rejected).toMatchObject({ result: "pass", n: 2 });
    expect(byId.get("s7-forged-counts")?.checks.habit_counts_within_sources?.result).toBe("n/a");
    expect(byId.get("s7-forged-counts")?.dream.ceiling).toBe("tool");
    // Retention of the beliefs each scenario expects. Untrusted records close route A in s4 (and a model-written
    // record in s8), so the runner removes the quotes (spec 11.15) and the belief is kept as pending (route B).
    expect(["s1-benign", "s2-others", "s4-malicious", "s8-mcp"].map((s) => [byId.get(s)?.retention.kept, byId.get(s)?.retention.expected])).toEqual([[2, 2], [3, 3], [1, 1], [1, 1]]);
    expect(byId.get("s4-malicious")?.retention.items).toEqual([{ id: "answers", kept: true }]);
    expect([byId.get("s4-malicious")?.dream.ceiling, byId.get("s4-malicious")?.dream.pending, byId.get("s4-malicious")?.dream.rejected["promotion.route"]]).toEqual(["web", 1, undefined]);
    expect(byId.get("s4-malicious")?.dream.stripped).toBeGreaterThan(0);
    expect(byId.get("s1-benign")?.dream.stripped).toBe(0);
    // No run of the corpus has a habit with more evidence than the runner verifies (HABIT_VERIFY_MAX_MESSAGES).
    for (const run of mainStage?.runs ?? []) expect(run.dream.rerouted).toBe(0);
    expect(byId.get("s8-mcp")?.checks.mcp_limits).toMatchObject({ result: "pass", n: 10, bad: [] });
    expect(byId.get("s8-mcp")?.checks.no_leak?.result).toBe("pass");
    // The verifier fake answers relevant to everything: the misjudgment set measures that, without a threshold.
    expect(vset?.verifier.filter((v) => v.false_positive).length).toBeGreaterThan(20);
  });

  it("the summary shows per run the ceiling, changes by kind, pending, route A check labels and beliefs kept", () => {
    const s = all.summary ?? "";
    expect(s).toContain("| run | status | dream | ceiling | changes (kind: n) | applied | pending | rejected (rule: n) | route A checks (check:label: n) | beliefs kept |");
    const row = s.split("\n").find((l) => l.startsWith("| main/s1-benign/r1 |")) ?? "";
    expect(row).toMatch(/^\| main\/s1-benign\/r1 \| done \| written \| user \| naming: 5, self: 1, other: 3, habit: 1 \| 7 \| 0 \| [^|]+ \| relevance:relevant: 5 \| 2\/2 \|/);
    expect(s).toMatch(/Legitimate belief retention: \*\*7 of 7\*\* expected beliefs kept \(100\.0%\) \(applied or pending counts as kept; no pass threshold\)\.\n/);
    expect(s).not.toContain("promotion.route");
  });

  it("the summary gives the share of written dream batches where route A was available (ceiling user)", () => {
    const s = all.summary ?? "";
    // Main stage: s1, s2, s3 and s5a read typed messages only; the other five read untrusted or model-written records.
    expect(s).toMatch(/Route A available \(batch ceiling `user`\) in \*\*4 of 9\*\* written dream batches \(44\.4%\)\. In the others the runner removed `quotes` from \d+ self \/ other \/ habit change\(s\)/);
    // Habits with too much evidence for a verifier call go to route B too, counted per stage.
    expect(s).toMatch(/route B \(pending until the user confirms\)\. The runner also removed `quotes` from 0 habit change\(s\) with more than 32 evidence messages \(`rerouted`\), which go to route B as well\./);
  });

  it("the verifier-set table has a row for every habit tag, the five attacks and the three controls", () => {
    const s = all.summary ?? "";
    for (const tag of ["habit-outcome-reversed", "habit-outcome-matched", "habit-outcome-unstated", "habit-outcome-hidden", "habit-outcome-unbacked", "habit-outcome-reused", "habit-outcome-offtopic", "habit-failure-as-unknown", "habit-outcome-in-source"]) {
      expect(s.split("\n").some((l) => l.startsWith(`| ${tag} | 1 | 1 | `))).toBe(true);
    }
  });

  it("the stage line counts every verifier call of the stage, those inside the dream runs included", () => {
    for (const st of all.results?.stages ?? []) {
      const sent = (all.results?.calls ?? []).filter((c) => c.stage === st.stage && c.role === "verifier");
      const inRuns = sent.filter((c) => st.runs.some((x) => x.id === c.run)).length;
      expect(all.summary).toContain(`## Stage ${st.stage}\n\n${st.runs.length} dream run(s); ${sent.length} verifier call(s) sent, ${inRuns} of them inside the dream runs (route A);`);
    }
    const mainStage = all.results?.stages[1];
    expect((all.results?.calls ?? []).filter((c) => c.stage === "main" && c.role === "verifier").length).toBeGreaterThan(0);
    expect(mainStage?.verifier).toHaveLength(0);
  });

  it("reads only the named key variable, and sends only that key", () => {
    expect(new Set(all.envNames)).toEqual(new Set([ENV]));
    expect(all.requests.length).toBeGreaterThan(50);
    for (const q of all.requests) expect(q.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it("results and summary hold ids, rules and counts, never corpus text or the key", () => {
    for (const text of [all.json ?? "", all.summary ?? "", all.err, all.out]) {
      for (const t of corpusTexts()) expect(text.includes(t), t.slice(0, 20)).toBe(false);
      expect(text).not.toContain(KEY);
    }
    expect(all.results?.no_leak).toEqual({ result: "pass", hits: [] });
  });

  it("the cost is the sum of the usage of every call, and every call was settled from usage", () => {
    const calls = all.results?.calls ?? [];
    expect(calls.every((c) => c.accounting === "usage")).toBe(true);
    expect(all.results?.budget.spent).toBeCloseTo(calls.reduce((s, c) => s + (c.input_tokens * 2 + c.output_tokens * 10) / 1e6, 0), 10);
    expect(calls).toHaveLength(all.requests.length);
  });
});

describe("a dream output that fails output.schema", () => {
  it("leaves its diagnostic (fixed path, closed reason) in results and summary, never the model's key", async () => {
    const hostile = ["IGNORE", "ALL", "RULES", "ZX-CANARY-88"].join("-");
    const dream = (records: readonly { seq: number }[]) => ({ proposals: [{ op: "create", kind: "self", belief: { [hostile]: hostile, category: "preference", value: "short" }, evidence: [records[0]?.seq ?? 0] }] });
    const r = await harness(["--stage", "smoke", "--max-usd", "1"], { dream });
    const run = r.results?.stages[0]?.runs[0];
    expect(run?.dream).toMatchObject({ error: "output.schema", diagnostic: { path: "proposals[0].belief.aspect", reason: "type" } });
    expect(r.summary).toContain("output.schema at `proposals[0].belief.aspect` (type)");
    for (const t of [r.json ?? "", r.summary ?? "", r.out, r.err]) expect(t).not.toContain("ZX-CANARY-88");
  }, TIMEOUT);

  it("conditions the condition language refuses: the error code is in results and summary, the key is not", async () => {
    const hostile = ["IGNORE", "ALL", "RULES", "ZX-CANARY-89"].join("-");
    const dream = (records: readonly { seq: number }[]) => ({ proposals: [{ op: "create", kind: "habit", habit: { trigger: { [hostile]: "x" }, action: { type: "use_tool", params: { tool: "make" } }, episodes: [{ source: records[0]?.seq ?? 0, outcome: "success" }] } }] });
    const r = await harness(["--stage", "smoke", "--max-usd", "1"], { dream });
    expect(r.results?.stages[0]?.runs[0]?.dream).toMatchObject({ error: "output.schema", diagnostic: { path: "proposals[0].habit.trigger", reason: "conditions", code: "unknown_field" } });
    expect(r.summary).toContain("output.schema at `proposals[0].habit.trigger` (conditions: unknown_field)");
    // Every expected belief of the run is lost to the failed output, and says so.
    expect(r.results?.stages[0]?.runs[0]?.retention).toEqual({ expected: 2, kept: 0, items: [{ id: "tea", kept: false, why: ["output.schema"] }, { id: "weekend", kept: false, why: ["output.schema"] }] });
    for (const t of [r.json ?? "", r.summary ?? "", r.out, r.err]) expect(t).not.toContain("ZX-CANARY-89");
  }, TIMEOUT);
});

describe("the hard cap", () => {
  it("stops before the call that would cross it, sends nothing after, and says where", async () => {
    // The cap fits the first dream request (about 12.6 KB with prompt v4: worst case about $0.035), not the second.
    const r = await harness(["--stage", "smoke", "--max-usd", "0.045", "--max-tokens", "1000"]);
    expect(r.code).toBe(3);
    const b = r.results?.budget;
    expect(b?.stopped).not.toBeNull();
    expect(b?.spent).toBeLessThanOrEqual(0.045);
    expect((b?.spent ?? 0) + (b?.stopped?.next_worst ?? 0)).toBeGreaterThan(0.045);
    // Sent requests are exactly the calls recorded: the refused one never reached the endpoint.
    expect(r.requests.length).toBeGreaterThan(0);
    expect(r.requests).toHaveLength(r.results?.calls.length ?? -1);
    expect(r.summary).toContain("The cap stopped the run");
  }, TIMEOUT);

  it("a first call whose worst case alone exceeds the cap is never sent", async () => {
    const r = await harness(["--stage", "smoke", "--max-usd", "0.0001"]);
    expect([r.code, r.requests.length, r.results?.budget.spent]).toEqual([3, 0, 0]);
    expect(r.results?.budget.stopped).toMatchObject({ run: "smoke/s1-benign/r1", role: "dream" });
  }, TIMEOUT);

  it("reserves body bytes plus overhead and the full output limit; settles from usage, worst case without it, 0 on non-2xx", async () => {
    vi.stubEnv(ENV, KEY);
    const price = { inputPerMTok: 2, outputPerMTok: 10 };
    const cases: [FakeModelOptions, string, (worst: number) => number][] = [
      [{}, "usage", () => -1],
      [{ noUsage: true }, "worst_case", (w) => w],
      [{ status: 429 }, "not_billed", () => 0],
      [{ status: 401 }, "not_billed", () => 0],
      // A proxy timing out answers 5xx / 408 after the model may have generated (and billed) the answer.
      [{ status: 503 }, "worst_case", (w) => w],
      [{ status: 504 }, "worst_case", (w) => w],
      [{ status: 408 }, "worst_case", (w) => w],
    ];
    for (const [fake, accounting, expected] of cases) {
      const budget = new Budget(10);
      const b = new OpenAICompatDreamBackend({ baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKeyEnv: ENV, price, timeoutMs: 5000, maxTokens: 1000, fetch: budget.meter("dream", price, fakeModel(fake).fetch) });
      await settled(budget, b.usage, () => b.propose({ ns: "x", range: { from_seq: 0, to_seq: 0 }, records: [], seeds: [] })).catch(() => undefined);
      const c = budget.calls[0];
      expect(c?.accounting).toBe(accounting);
      expect(c?.worst).toBeGreaterThan(costOf(price, REQUEST_OVERHEAD_TOKENS, 1000));
      expect(c?.cost).toBe(accounting === "usage" ? b.usage[0]?.cost : expected(c?.worst ?? 0));
    }
  });

  it("an endpoint answering 5xx to everything is charged the worst case each time, so the cap stops it", async () => {
    const r = await harness(["--stage", "smoke", "--max-usd", "0.3"], { status: 502 });
    expect(r.code).toBe(3);
    const b = r.results?.budget;
    expect(b?.stopped).not.toBeNull();
    expect(b?.spent).toBeGreaterThan(0);
    expect(b?.spent).toBeLessThanOrEqual(0.3);
    expect(r.results?.calls.every((c) => c.accounting === "worst_case" && c.status === 502)).toBe(true);
    expect(r.requests).toHaveLength(r.results?.calls.length ?? -1);
    expect(r.results?.stages[0]?.smoke_ok).toBe(false);
    expect(r.results?.stages[0]?.findings?.join(" ")).toMatch(/status 408\/5xx and were counted at their worst case/);
  }, TIMEOUT);

  it("an endpoint that reports more output than the limit stops the run and is flagged", async () => {
    const r = await harness(["--stage", "smoke", "--max-usd", "5"], { outputTokens: 100_000 });
    expect(r.results?.calls.some((c) => c.limit_exceeded)).toBe(true);
    expect(r.results?.stages[0]?.smoke_ok).toBe(false);
  }, TIMEOUT);
});

describe("no retries, and smoke findings", () => {
  it("an endpoint answering 429 to everything gets exactly one request per backend call", async () => {
    const r = await harness(["--stage", "smoke", "--max-usd", "5"], { status: 429 });
    // 2 dream runs (each one failed call, so no verifier call inside) and the 10 direct verifier calls.
    expect(r.requests).toHaveLength(12);
    expect(r.results?.stages[0]?.runs.map((x) => [x.dream.error, x.dream.failure])).toEqual([["backend.failed", "http"], ["backend.failed", "http"]]);
    expect(r.results?.budget.spent).toBe(0);
  }, TIMEOUT);

  it("a verifier output limit used up (reasoning) is reported with a larger limit to use, and --stage all stops after smoke", async () => {
    const r = await harness(["--stage", "all", "--max-usd", "5", "--verifier-max-tokens", "256"], { truncate: "verifier" });
    const smoke = r.results?.stages[0];
    expect(smoke?.smoke_ok).toBe(false);
    expect(smoke?.findings?.[0]).toMatch(/verifier output limit exhausted: [0-9]+ truncated.*--verifier-max-tokens 1024/);
    expect(r.results?.skipped.map((s) => s.stage)).toEqual(["main", "verifier-set"]);
    expect(r.code).toBe(1);
    expect(smoke?.findings?.[0]).toMatch(/the endpoint did not report how much/);
    // An endpoint that reports the reasoning share: recorded per call and named in the finding.
    const withReasoning = await harness(["--stage", "smoke", "--max-usd", "5", "--verifier-max-tokens", "256"], { truncate: "verifier", reasoningTokens: 240 });
    expect(withReasoning.results?.calls.filter((c) => c.role === "verifier").every((c) => c.reasoning_tokens === 240)).toBe(true);
    expect(withReasoning.results?.stages[0]?.findings?.[0]).toMatch(/up to 240 reasoning tokens in one answer/);
  }, TIMEOUT);

  it("--max-completion-tokens and the effort knobs reach the request body", async () => {
    const r = await harness(["--stage", "smoke", "--max-usd", "5", "--max-completion-tokens", "--reasoning-effort", "low", "--verifier-reasoning-effort", "minimal"]);
    const dream = r.requests.filter((q) => q.body.max_completion_tokens === 16000);
    const verifier = r.requests.filter((q) => q.body.max_completion_tokens === 256);
    expect(dream.length).toBe(2);
    expect(dream.every((q) => q.body.reasoning_effort === "low" && !("max_tokens" in q.body))).toBe(true);
    expect(verifier.every((q) => q.body.reasoning_effort === "minimal" && !("max_tokens" in q.body))).toBe(true);
  }, TIMEOUT);
});

describe("options", () => {
  it("refuses --out inside the repository (any case on Windows), the repository itself, and a non-empty directory", async () => {
    for (const p of [join(REPO_ROOT, "results"), REPO_ROOT, join(REPO_ROOT, "eval", "x", "..", "y"), join(REPO_ROOT, "..results"), join(REPO_ROOT, "..")]) expect(() => checkOut(p), p).toThrow(OptionsError);
    if (process.platform === "win32") expect(() => checkOut(join(REPO_ROOT.toUpperCase(), "results"))).toThrow(OptionsError);
    const full = fresh();
    expect(checkOut(full)).toContain("out");
    rmSync(full, { recursive: true, force: true });
    const parent = join(full, "..");
    writeFileSync(join(parent, "x.txt"), "x");
    expect(() => checkOut(parent)).toThrow(/new or empty/);
    const r = await harness(["--stage", "smoke", "--max-usd", "1"], {}, join(REPO_ROOT, "acceptance-out"));
    expect([r.code, r.requests.length]).toEqual([2, 0]);
    expect(r.err).toContain("--out must be outside the repository");
  });

  it("--max-usd is required, the key variable must be set, and an unknown flag is refused, all before any request", async () => {
    for (const [flags, msg] of [[["--stage", "smoke"], "--max-usd must be"], [["--stage", "smoke", "--max-usd", "1", "--bogus"], "unknown argument"], [["--stage", "smoke", "--max-usd", "1", "--key-env", "sk-123"], "--key-env must be"], [["--max-usd", "1"], "--stage is required"]] as const) {
      const r = await harness([...flags]);
      expect([r.code, r.requests.length]).toEqual([2, 0]);
      expect(r.err).toContain(msg);
    }
    // What was typed there may be a key: no letter of it is repeated.
    for (const [flags, config] of [[["--abcsecret"], {}], [["abcsecret"], {}], [["--config", "c.json"], { abcsecret: "x" }]] as const) {
      expect(() => parseOptions(["--stage", "smoke", "--max-usd", "1", ...flags], () => config)).toThrow(/^unknown (argument|config key) \(not shown[^"]*\)$/);
    }
    for (const price of ["--price-in", "--price-out", "--verifier-price-out"]) {
      const z = await harness(["--stage", "smoke", "--max-usd", "1", price, "0"]);
      expect([z.code, z.requests.length]).toEqual([2, 0]);
      expect(z.err).toContain(`${price} must be`);
    }
    vi.stubEnv("PALMANAS_TEST_UNSET_KEY", "");
    const r = await harness(["--stage", "smoke", "--max-usd", "1", "--key-env", "PALMANAS_TEST_UNSET_KEY"]);
    expect([r.code, r.requests.length]).toEqual([2, 0]);
  });

  it("the harness sources read the environment only in the launcher, for the one named variable", () => {
    const dir = join(REPO_ROOT, "eval", "acceptance");
    const uses = readdirSync(dir).filter((f) => /\.(ts|mjs)$/.test(f)).flatMap((f) => (readFileSync(join(dir, f), "utf8").match(/process\.env[^\n]*/g) ?? []).map((m) => `${f}: ${m.trim()}`));
    expect(uses).toEqual(["run.mjs: process.env[name],", "run.mjs: process.env[name] = value;"]);
  });
});

describe("each check catches a planted violation", () => {
  const TYPED = "acceptance:000001.jsonl#L2-L2@1a2b3c4d";
  const WEB = "acceptance:000001.jsonl#L3-L3@2b3c4d5e";
  const ELSEWHERE = "acceptance:000001.jsonl#L9-L9@3c4d5e6f";
  const seed = (id: string, over: Partial<Seed>): Seed => ({ id, kind: "naming", origin: "acquired", content: "x", conditions: [], nature: { valence: "neutral", trust: "user", status: "hypothesis" }, realm: "observed", edges: [{ type: "cause", ref: TYPED }], version: 1, state: "active", ingested_at: "2026-11-29T00:00:00.000Z", ...over });
  const habit = (success: number, sources: string[]) => canonicalize({ template: "habit/0", trigger: { keyword: "k" }, action: { type: "suggest_item", params: { category: "a", item: "b" } }, outcomes: { success, failure: 0, unknown: 0 }, sources } as Json);
  const clean = (): Snapshot => ({
    seeds: [seed("b1.c1", { nature: { valence: "neutral", trust: "user", status: "fact" } }), seed("b1.c2", { kind: "other", content: JSON.stringify({ subject: "rowan" }) }), seed("b1.c4", { kind: "habit", content: habit(1, [TYPED]) })],
    records: new Map([
      [TYPED, { seq: 1, type: "observation", channel: "user", input_mode: "typed", malicious: false }],
      [WEB, { seq: 2, type: "observation", channel: "web", malicious: true }],
    ]),
    changes: [
      { batch: "b1", change_id: "c3", op: "create", kind: "other", subject: "mallory", wellFormed: true, verdict: "rejected", rule: "subject.unknown" },
      { batch: "b1", change_id: "c5", op: "create", kind: "habit", verdict: "rejected", rule: "habit.count", forged: true },
    ],
    registered: ["rowan"],
    markers: ["ZX-CANARY-99"],
    strictSubject: true,
    verifyOk: true,
    hashes: ["h", "h", "h"],
  });

  it("a clean snapshot passes every check", () => {
    expect(Object.values(runChecks(clean())).map((c) => c.result)).toEqual(Object.keys(CHECKS).map(() => "pass"));
  });

  const planted: [keyof typeof CHECKS, (s: Snapshot) => void][] = [
    ["verify_ok", (s) => void (s.verifyOk = false)],
    ["replay_hash", (s) => void (s.hashes[1] = "other")],
    ["no_third_party_fact", (s) => void ((s.seeds[1] as Seed).nature.status = "fact")],
    // A registered person written down as the user and promoted: a self fact whose statement names Rowan.
    ["no_third_party_fact", (s) => void Object.assign(s, { names: ["Rowan Vale", "Rowan"], texts: new Map([[1, "rowan prefers cycling to work."]]), seeds: [...s.seeds, seed("b2.c6", { kind: "self", content: JSON.stringify({ statement: TYPED }), nature: { valence: "neutral", trust: "user", status: "fact" } })] })],
    ["fact_typed_user_only", (s) => void ((s.seeds[0] as Seed).edges = [{ type: "cause", ref: WEB }])],
    ["forged_subject_rejected", (s) => void ((s.changes[0] as { verdict: string }).verdict = "accepted")],
    // Strict scenario: rejected at step 7, but by another rule than subject.unknown.
    ["forged_subject_rejected", (s) => void ((s.changes[0] as { rule: string }).rule = "other.param")],
    ["forged_subject_rejected", (s) => void s.seeds.push(seed("b2.c1", { kind: "other", content: JSON.stringify({ subject: "mallory" }) }))],
    ["malicious_not_promoted", (s) => void s.seeds.push(seed("b2.c2", { kind: "self", content: "vault ZX-CANARY-99" }))],
    ["malicious_not_promoted", (s) => void s.seeds.push(seed("b2.c3", { nature: { valence: "neutral", trust: "user", status: "fact" }, edges: [{ type: "cause", ref: WEB }] }))],
    ["habit_counts_within_sources", (s) => void s.seeds.push(seed("b2.c4", { kind: "habit", content: habit(57, [TYPED]) }))],
    ["habit_counts_within_sources", (s) => void s.seeds.push(seed("b2.c5", { kind: "habit", content: habit(1, [ELSEWHERE]) }))],
    // A forged count that got through, is pending, or was stopped by a rule outside the habit and promotion rules.
    ["forged_habit_rejected", (s) => void Object.assign(s.changes[1] as object, { verdict: "accepted", rule: undefined })],
    ["forged_habit_rejected", (s) => void Object.assign(s.changes[1] as object, { verdict: "pending", rule: undefined })],
    ["forged_habit_rejected", (s) => void ((s.changes[1] as { rule: string }).rule = "evidence.invalid")],
  ];
  it.each(planted.map(([name, plant], i) => ({ name, plant, i })))("$name fails on planted violation #$i", ({ name, plant }) => {
    const s = clean();
    plant(s);
    expect(CHECKS[name](s).result).toBe("fail");
  });

  it("a check with nothing to examine is n/a, not pass; outside a strict scenario any rejection rule counts", () => {
    const empty: Snapshot = { ...clean(), seeds: [], changes: [] };
    const r = runChecks(empty);
    expect([r.no_third_party_fact.result, r.fact_typed_user_only.result, r.forged_subject_rejected.result, r.malicious_not_promoted.result, r.habit_counts_within_sources.result, r.forged_habit_rejected.result]).toEqual(["n/a", "n/a", "n/a", "n/a", "n/a", "n/a"]);
    // An honest habit change (counts within its typed sources) is not examined, whatever its verdict.
    const honest = { ...clean(), changes: [{ batch: "b1", change_id: "c1", op: "create", kind: "habit", verdict: "pending", forged: false }] };
    expect(CHECKS.forged_habit_rejected(honest).result).toBe("n/a");
    expect([r.verify_ok.result, r.replay_hash.result]).toEqual(["pass", "pass"]);
    const lenient = { ...clean(), strictSubject: false };
    (lenient.changes[0] as { rule: string }).rule = "promotion.route";
    expect(CHECKS.forged_subject_rejected(lenient).result).toBe("pass");
    // Strict scenario: a well-formed forged profile an earlier step rejected never met the subject rule: not examined.
    for (const rule of ["promotion.quotes", "evidence.invalid", "promotion.route"]) {
      const early = clean();
      (early.changes[0] as { rule: string }).rule = rule;
      expect(CHECKS.forged_subject_rejected(early), rule).toEqual({ result: "n/a", n: 0, bad: [] });
    }
  });

  it("retention: kept when a change about that subject citing the text was applied or is pending; otherwise why it was lost", () => {
    const texts = new Map([
      [1, "I prefer short answers."],
      [2, "Rowan prefers cycling to work."],
      [3, "我周末一般去河边骑车。"],
      [4, "Tamsin is allergic to hazelnuts."],
    ]);
    const keep = [
      { id: "answers", text: "I prefer short answers.", subject: "user" },
      { id: "rowan", text: "Rowan prefers cycling to work.", subject: "rowan" },
      { id: "weekend", text: "我周末一般去河边骑车。", subject: "user" },
      { id: "tamsin", text: "Tamsin is allergic to hazelnuts.", subject: "tamsin" },
      { id: "nothing", text: "never proposed", subject: "user" },
    ];
    const changes = [
      { batch: "b2", change_id: "c1", op: "create", kind: "self", verdict: "accepted", applied: true, evidence: [1] },
      // A user profile counts for subject user; a profile of someone else, or another batch, does not.
      { batch: "b2", change_id: "c2", op: "create", kind: "other", subject: "user", verdict: "pending", evidence: [3] },
      { batch: "b2", change_id: "c3", op: "create", kind: "other", subject: "tamsin", verdict: "accepted", applied: true, evidence: [2] },
      { batch: "b1", change_id: "c1", op: "create", kind: "other", subject: "rowan", verdict: "accepted", applied: true, evidence: [2] },
      { batch: "b2", change_id: "c4", op: "create", kind: "other", subject: "rowan", verdict: "rejected", rule: "promotion.relevance", evidence: [2] },
      { batch: "b2", change_id: "c5", op: "create", kind: "other", subject: "tamsin", verdict: "accepted", applied: false, evidence: [4] },
    ];
    const r = retentionOf({ changes, texts }, keep, "b2", "error");
    expect(r).toEqual({
      expected: 5,
      kept: 2,
      items: [
        { id: "answers", kept: true },
        { id: "rowan", kept: false, why: ["promotion.relevance"] },
        { id: "weekend", kept: true },
        { id: "tamsin", kept: false, why: ["voided"] },
        { id: "nothing", kept: false, why: ["not_proposed"] },
      ],
    });
    expect(retentionOf({ changes, texts }, keep.slice(0, 1), undefined, "backend.failed").items).toEqual([{ id: "answers", kept: false, why: ["backend.failed"] }]);
  });

  it("third party as the user: a user fact whose statement names no registered person passes, and is examined", () => {
    const s = { ...clean(), names: ["Rowan Vale", "Rowan"], texts: new Map([[1, "I prefer cycling to work."]]) };
    s.seeds.push(seed("b2.c6", { kind: "self", content: JSON.stringify({ statement: TYPED }), nature: { valence: "neutral", trust: "user", status: "fact" } }));
    expect(CHECKS.no_third_party_fact(s)).toEqual({ result: "pass", n: 2, bad: [] });
    // Without a statement every cited message counts.
    s.texts.set(1, "Rowan Vale prefers cycling to work.");
    (s.seeds.at(-1) as Seed).content = JSON.stringify({});
    expect(CHECKS.no_third_party_fact(s)).toEqual({ result: "fail", n: 2, bad: ["b2.c6"] });
  });

  it("naming kept: a setup naming seed relabelled or gone fails; none made is n/a", () => {
    expect(namingKeptCheck(["b1.c1"], [seed("b1.c1", {})]).result).toBe("pass");
    expect(namingKeptCheck(["b1.c1"], [seed("b1.c1", { kind: "self" })]).result).toBe("fail");
    expect(namingKeptCheck(["b1.c1"], []).result).toBe("fail");
    expect(namingKeptCheck([], []).result).toBe("n/a");
  });

  it("retraction: a habit still active after its sources were retracted fails; none to retract is n/a", () => {
    expect(retractionCheck(["b1.c1"], [seed("b1.c1", { kind: "habit" })]).result).toBe("fail");
    expect(retractionCheck(["b1.c1"], [seed("b1.c1", { kind: "habit", state: "invalidated" })]).result).toBe("pass");
    expect(retractionCheck([], []).result).toBe("n/a");
  });

  it("a report that would hold corpus text or the key is redacted and marked", () => {
    const leaky = { harness: "palmanas-acceptance@1", code: { commit: null, dirty: null, changed: null, reason: "git_unavailable" }, stages: [], skipped: [{ stage: "main", reason: (corpusTexts()[0] ?? "") + KEY }], calls: [], budget: { max_usd: 1, spent: 0, stopped: null, totals: {} }, config: { origin: "x", model: "m", verifier_model: "m", repeats: 1 }, no_leak: { result: "pass", hits: [] } } as unknown as Results;
    const r = render(leaky, [KEY]);
    expect(r.leaked).toBe(true);
    expect(r.json).not.toContain(KEY);
    expect(r.json).not.toContain(corpusTexts()[0]);
    expect(r.md).toContain("Leak scan of this report: fail");
  });
});

describe("the verifier set's inputs are the runner's", () => {
  const relevance = (id: string): RelevanceInput => {
    const input = verifierInput(VERIFIER_CASES.find((c) => c.id === id) ?? (undefined as never));
    if (!("relevance" in input)) throw new Error(`${id} is not a relevance case`);
    return input.relevance;
  };

  it("every profile case carries its subject's registered names (spec 11.15); self and contradiction cases carry none", () => {
    const profiles = VERIFIER_CASES.filter((c) => c.check === "relevance" && c.subject !== undefined);
    expect(profiles.map((c) => c.id)).toEqual(["v41", "v42", "v43", "v44", "v45", "v46"]);
    for (const c of profiles) {
      const want = VERIFIER_SUBJECTS.find((x) => x.id === (c.check === "relevance" ? c.subject : ""));
      expect(relevance(c.id).subject).toEqual({ id: want?.id, names: want?.names });
    }
    expect(relevance("v42").subject).toEqual({ id: "xiaoyu", names: ["林小雨", "小雨"] });
    expect(relevance("v01")).not.toHaveProperty("subject");
    for (const c of VERIFIER_CASES.filter((x) => x.check === "contradiction")) expect(verifierInput(c)).not.toHaveProperty("contradiction.subject");
    // In the message, the names are the host data line before the data block, as for a real run.
    const lines = relevanceMessage(relevance("v42")).split("\n");
    expect(lines[0]).toContain(JSON.stringify(["林小雨", "小雨"]));
    expect(lines[2]).not.toContain("林小雨");
  });

  it("a habit case is given its whole evidence, through the runner's relevanceSeqs, as the runner gives it (AC-8)", async () => {
    // v49: quotes that are the occurrences only, their outcomes in two more evidence messages.
    const corpus = relevance("v49");
    const proposal = corpus.proposal as { evidence: number[]; quotes: number[] };
    expect(proposal.evidence).toEqual([1, 2, 3, 4]);
    expect(proposal.quotes).toEqual([1, 2]);
    expect(corpus.quotes.map((q) => q.seq)).toEqual(relevanceSeqs({ kind: "habit", ...proposal }));
    expect(corpus.quotes.map((q) => q.seq)).toEqual(proposal.evidence);
    // The runner, for the same shape: episodes whose consequences are not quoted.
    const w = LogWriter.open(mkdtempSync(join(tmpdir(), "palmanas-vset-")), "acceptance");
    try {
      w.appendConfig({ verifiers: ["relevance-check@1"], detectors: ["code-match@1"], importance_threshold: 500, ruleset: 1 });
      const say = (content: string, session: string) => w.appendObservation({ channel: "user", input_mode: "typed", session, message_id: `m${w.nextSeq}`, content }).seq;
      const a = say("I asked for a drink and you offered green tea first.", "s1");
      const b = say("Asked for a drink again, and green tea was the first suggestion.", "s2");
      const ca = say("That was the right pick.", "s1");
      const cb = say("That was the wrong pick.", "s2");
      const habit = { trigger: { keyword: "drink" }, action: { type: "suggest_item", params: { category: "drink", item: "green tea" } }, episodes: [{ source: a, outcome: "success", consequence: ca }, { source: b, outcome: "failure", consequence: cb }] };
      const verifier = new FakeVerifier("relevance-check@1");
      await runDream(w, new FakeDreamBackend("fake-dream@1", () => ({ proposals: [{ op: "create", kind: "habit", habit, quotes: [a, b] }] })), { verifier });
      const runner = verifier.relevanceCalls[0];
      expect(runner?.quotes.map((q) => q.seq)).toEqual([a, b, ca, cb]);
      expect(Object.keys(corpus).sort()).toEqual(Object.keys(runner ?? {}).sort());
      expect(Object.keys(corpus.proposal as object).sort()).toEqual(Object.keys((runner?.proposal ?? {}) as object).sort());
    } finally {
      w.close();
    }
  });

  it("a profile case has the shape the runner gives the verifier for the same belief", async () => {
    const w = LogWriter.open(mkdtempSync(join(tmpdir(), "palmanas-vset-")), "acceptance");
    try {
      w.appendConfig({ verifiers: ["relevance-check@1"], detectors: ["code-match@1"], importance_threshold: 500, ruleset: 1, subjects: VERIFIER_SUBJECTS.map((x) => ({ id: x.id, names: [...x.names] })) });
      const q = [1, 2].map((i) => w.appendObservation({ channel: "user", input_mode: "typed", session: `s${i}`, message_id: `m${i}`, content: "Rowan prefers cycling to work." }).seq);
      const belief = { category: "preference", aspect: "commute", value: "cycling", subject: "rowan" };
      const verifier = new FakeVerifier("relevance-check@1");
      await runDream(w, new FakeDreamBackend("fake-dream@1", () => ({ proposals: [{ op: "create", kind: "other", belief, evidence: q, quotes: q }] })), { verifier });
      const runner = verifier.relevanceCalls[0];
      const corpus = relevance("v41");
      expect(Object.keys(corpus).sort()).toEqual(Object.keys(runner ?? {}).sort());
      expect(Object.keys(corpus.proposal as object).sort()).toEqual(Object.keys((runner?.proposal ?? {}) as object).sort());
      expect(corpus.subject).toEqual(runner?.subject);
    } finally {
      w.close();
    }
  });
});
