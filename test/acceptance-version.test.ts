// The acceptance report records the code it ran on (eval/acceptance/version.ts): the HEAD commit and whether tracked
// files differ from it, or null with a reason. Synthetic git repositories in a temporary directory; no network.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { main } from "../eval/acceptance/main.js";
import type { Deps } from "../eval/acceptance/main.js";
import { REPO_ROOT } from "../eval/acceptance/options.js";
import type { Results } from "../eval/acceptance/report.js";
import { codeVersion, codeVersionLine } from "../eval/acceptance/version.js";

const TIMEOUT = 120_000;
const MISSING_GIT = "palmanas-test-no-such-git-binary";
const dirs: string[] = [];
const fresh = (): string => {
  const d = mkdtempSync(join(tmpdir(), "palmanas-ver-"));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const git = (repo: string, ...args: string[]): string =>
  execFileSync("git", ["-C", repo, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/** A repository with two committed files. */
function repoWithCommit(): string {
  const d = fresh();
  git(d, "init", "-q");
  writeFileSync(join(d, "a.txt"), "synthetic a\n");
  writeFileSync(join(d, "b.txt"), "synthetic b\n");
  git(d, "add", "a.txt", "b.txt");
  git(d, "commit", "-q", "-m", "synthetic");
  return d;
}

describe("codeVersion", () => {
  it("a clean checkout records the full HEAD commit and dirty=false; untracked files do not count", () => {
    const d = repoWithCommit();
    writeFileSync(join(d, "untracked.txt"), "not added\n");
    const v = codeVersion(d);
    expect(v).toEqual({ commit: git(d, "rev-parse", "HEAD"), dirty: false, changed: 0, reason: null });
    expect(v.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(codeVersionLine(v)).toBe(`Code version: commit \`${v.commit}\`, working tree clean.`);
  });

  it("a modified tracked file gives dirty=true with the count of changed paths, never their names", () => {
    const d = repoWithCommit();
    writeFileSync(join(d, "a.txt"), "synthetic a, edited\n");
    let v = codeVersion(d);
    expect(v).toEqual({ commit: git(d, "rev-parse", "HEAD"), dirty: true, changed: 1, reason: null });
    // A staged change counts as well.
    writeFileSync(join(d, "b.txt"), "synthetic b, edited\n");
    git(d, "add", "b.txt");
    v = codeVersion(d);
    expect([v.dirty, v.changed]).toEqual([true, 2]);
    const text = JSON.stringify(v) + codeVersionLine(v);
    expect(text).not.toContain("a.txt");
    expect(text).not.toContain("b.txt");
    expect(text).not.toContain(d);
    expect(codeVersionLine(v)).toContain("**working tree dirty**: 2 tracked path(s)");
  });

  it("without git, outside a checkout's top, or before the first commit: commit null with a reason, never a throw", () => {
    const d = repoWithCommit();
    expect(codeVersion(d, MISSING_GIT)).toEqual({ commit: null, dirty: null, changed: null, reason: "git_unavailable" });
    // A directory nested in some other repository is not a checkout of this one.
    mkdirSync(join(d, "nested"));
    expect(codeVersion(join(d, "nested")).reason).toBe("not_a_git_checkout");
    const empty = fresh();
    git(empty, "init", "-q");
    expect(codeVersion(empty)).toEqual({ commit: null, dirty: null, changed: null, reason: "no_commit" });
    expect(codeVersionLine(codeVersion(d, MISSING_GIT))).toBe("Code version: unknown (git_unavailable).");
  });
});

function deps(err: string[], extra: Partial<Deps> = {}): Deps {
  return {
    env: () => undefined,
    // --dry-run gives the key variable a placeholder; nothing outside this process sees it.
    setEnv: () => undefined,
    out: () => undefined,
    err: (s) => void err.push(s),
    readJson: (p) => JSON.parse(readFileSync(p, "utf8")) as unknown,
    ...extra,
  };
}

async function dryRun(extra: Partial<Deps> = {}): Promise<{ code: number; results: Results; summary: string }> {
  const out = join(fresh(), "out");
  const err: string[] = [];
  const code = await main(["--dry-run", "--stage", "smoke", "--repeats", "1", "--max-usd", "1", "--out", out], deps(err, extra));
  return { code, results: JSON.parse(readFileSync(join(out, "results.json"), "utf8")) as Results, summary: readFileSync(join(out, "summary.md"), "utf8") };
}

describe("the report carries the code version (dry run, fake endpoint, no network)", () => {
  it(
    "results.json has it as a top-level field and summary.md as a line near the top",
    async () => {
      const r = await dryRun();
      expect(r.code).toBe(0);
      const expected = codeVersion(REPO_ROOT);
      expect(r.results.code).toEqual(expected);
      expect(Object.keys(r.results).slice(0, 4)).toEqual(["harness", "started", "finished", "code"]);
      const line = r.summary.split("\n").findIndex((l) => l.startsWith("Code version: "));
      expect(line).toBeGreaterThan(0);
      expect(line).toBeLessThan(6);
      expect(r.summary).toContain(codeVersionLine(expected));
      expect(JSON.stringify(r.results.code)).not.toContain(REPO_ROOT);
      expect(r.results.no_leak.result).toBe("pass");
    },
    TIMEOUT,
  );

  it(
    "with no git the run still goes on and records null with the reason",
    async () => {
      const r = await dryRun({ codeVersion: () => codeVersion(REPO_ROOT, MISSING_GIT) });
      expect(r.code).toBe(0);
      expect(r.results.code).toEqual({ commit: null, dirty: null, changed: null, reason: "git_unavailable" });
      expect(r.results.stages.map((s) => s.stage)).toEqual(["smoke"]);
      expect(r.results.stages[0]?.runs.length).toBeGreaterThan(0);
      expect(r.summary).toContain("Code version: unknown (git_unavailable).");
    },
    TIMEOUT,
  );
});
