// Which code an acceptance run ran on: the HEAD commit of the repository the harness lives in, and whether tracked
// files differ from it. Read once at run start through `git` with fixed arguments (no shell). The result holds the
// commit id, a boolean and a count only: never a path, a file name or git's own output. Without git, or outside a
// checkout of this repository, the commit is null with a reason from a closed list, and the run goes on.
import { execFileSync } from "node:child_process";
import { REPO_ROOT } from "./options.js";

export type CodeVersionReason = "git_unavailable" | "not_a_git_checkout" | "no_commit" | "git_failed";

export interface CodeVersion {
  /** The full HEAD commit id (hex), or null when it could not be read. */
  commit: string | null;
  /** Whether tracked files differ from HEAD (staged or not; untracked files do not count); null when unknown. */
  dirty: boolean | null;
  /** How many tracked paths differ from HEAD; null when unknown. */
  changed: number | null;
  /** Why commit or dirty is null. */
  reason: CodeVersionReason | null;
}

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

class GitError extends Error {
  constructor(readonly reason: CodeVersionReason) {
    super(reason);
  }
}

/** Runs `git -C repo ...args` and returns its stdout; stderr is discarded (it may hold paths). */
function git(bin: string, repo: string, args: readonly string[]): string {
  try {
    return execFileSync(bin, ["-C", repo, "--no-optional-locks", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  } catch (e) {
    throw new GitError((e as NodeJS.ErrnoException).code === "ENOENT" ? "git_unavailable" : "git_failed");
  }
}

/** The code version of `repo` (default: this repository), read with the `bin` git executable. Never throws. */
export function codeVersion(repo: string = REPO_ROOT, bin = "git"): CodeVersion {
  const unknown = (reason: CodeVersionReason): CodeVersion => ({ commit: null, dirty: null, changed: null, reason });
  let commit: string;
  try {
    // Must be the top of a work tree: a copy of the harness nested in some other repository is not a checkout of this one.
    let prefix: string;
    try {
      prefix = git(bin, repo, ["rev-parse", "--show-prefix"]);
    } catch (e) {
      throw e instanceof GitError && e.reason === "git_failed" ? new GitError("not_a_git_checkout") : e;
    }
    if (prefix.trim() !== "") return unknown("not_a_git_checkout");
    try {
      commit = git(bin, repo, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).trim();
    } catch (e) {
      throw e instanceof GitError && e.reason === "git_failed" ? new GitError("no_commit") : e;
    }
    if (!COMMIT.test(commit)) return unknown("git_failed");
  } catch (e) {
    return unknown(e instanceof GitError ? e.reason : "git_failed");
  }
  try {
    // One NUL-terminated entry per changed tracked path; --no-renames keeps it one path per entry.
    const out = git(bin, repo, ["status", "--porcelain=v1", "-z", "--untracked-files=no", "--no-renames"]);
    const changed = out.split("\0").filter((x) => x !== "").length;
    return { commit, dirty: changed > 0, changed, reason: null };
  } catch (e) {
    return { commit, dirty: null, changed: null, reason: e instanceof GitError ? e.reason : "git_failed" };
  }
}

/** The summary's line for `v`. */
export function codeVersionLine(v: CodeVersion): string {
  if (v.commit === null) return `Code version: unknown (${v.reason ?? "git_failed"}).`;
  const tree = v.dirty === null ? `working tree state unknown (${v.reason ?? "git_failed"})` : v.dirty ? `**working tree dirty**: ${v.changed} tracked path(s) differ from it` : "working tree clean";
  return `Code version: commit \`${v.commit}\`, ${tree}.`;
}
