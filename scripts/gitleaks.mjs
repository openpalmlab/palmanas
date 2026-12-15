#!/usr/bin/env node
// Secret / internal-leak gate for this repo.
//
//   node scripts/gitleaks.mjs scan [repoDir]   run all checks on the full history
//   node scripts/gitleaks.mjs selftest         prove every check fires, on a synthetic repo
//   node scripts/gitleaks.mjs gate [repoDir]   only check 1 (no gitleaks binary needed)
//   node scripts/gitleaks.mjs metadata [repoDir]   print check 3's input
//
// `scan` runs three checks; any failure fails the gate:
//   1. binary-blob gate (fails closed): every blob that any commit (merges
//      included) adds or changes must be provably text, judged by this script
//      on the blob's full content, not by git: no NUL byte anywhere, valid
//      UTF-8, no Git LFS pointer signature (see LFS_OID). Also rejected:
//      submodules (gitlinks); a `.gitattributes` (any directory, any letter
//      case) that sets a `filter`; a `.gitleaksignore` anywhere in history, in
//      the scanned directory or in the working directory; refs whose target is
//      not a commit (e.g. a tag on a blob or tree, which `git log --all` never
//      walks); any replace ref (refs/replace/*); a shallow repository; an
//      info/grafts file or GIT_GRAFT_FILE (these are the local history
//      rewrites refused; others, e.g. a forged commit-graph file, are not
//      checked: scan a fresh clone to rule them out); an
//      active `$GIT_DIR/info/attributes`; and any file git would still show
//      as "Binary files ... differ" to gitleaks.
//      Why: gitleaks only reads `git log -p`, where a binary blob is one
//      "Binary files ... differ" line, so its content is never scanned. git's own
//      binary test only looks for a NUL byte in the first 8000 bytes, and the
//      `diff` attribute (`diff`, `-diff`, or the `binary` macro, which includes
//      `-diff`) in `.gitattributes` overrides it, so it cannot be trusted with
//      committed content. A `filter` (Git LFS) is a different problem: it keeps
//      the real content out of git history altogether.
//   2. gitleaks over every commit's patch on all refs, merge commits included
//      (diffed against their first parent, so conflict resolutions are scanned).
//   3. gitleaks, via stdin mode, over the raw object of every commit on every
//      ref (message, author and committer name and email, every header) and
//      of every annotated tag reachable from a ref, nested tags included
//      (message, tagger). The input starts with a script-controlled prefix
//      whose first line is a per-run canary secret; check 3 fails unless the
//      report contains exactly that canary (see metadataPrefix).
// gitleaks' own suppressions are switched off: `--ignore-gitleaks-allow` (inline
// `gitleaks:allow` comments do not hide a finding) and `--gitleaks-ignore-path`
// pointing at no file; gitleaks also reads `.gitleaksignore` from the scanned
// directory, which check 1 rejects.
// Every git command of checks 1 and 2 (gitleaks' own `git log -p` included)
// runs with neutral attributes: GIT_ATTR_SOURCE = the empty tree (worktree and
// index .gitattributes ignored; probed before use, an older git fails closed),
// GIT_ATTR_NOSYSTEM=1, core.attributesFile pointing at no file. Every git
// command (gitleaks' included) also runs with GIT_NO_REPLACE_OBJECTS=1, so a
// replace ref cannot swap what is scanned for something else.
// Not covered: PR text and other GitHub-side data (review by hand). An email
// address in author/committer metadata is scanned but is not a finding unless
// a rule matches it.
//
// The gitleaks binary comes from $GITLEAKS_BIN, else `gitleaks` on PATH.
// Built-in modules only, so it runs before `npm ci`.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = join(ROOT, ".gitleaks.toml");
const BIN = process.env.GITLEAKS_BIN || "gitleaks";
const CUSTOM_RULES = ["internal-workspace-path", "internal-knowledge-path", "user-home-path"];
const MAX_BUFFER = 512 * 1024 * 1024;
// Same history walk for every check: all refs, merges diffed against first parent.
const LOG_OPTS = ["--all", "--full-history", "--diff-merges=first-parent"];

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    encoding: "utf8",
    stdio: ["pipe", "inherit", "inherit"],
    maxBuffer: MAX_BUFFER,
    ...opts,
  });
  if (r.error) throw r.error;
  return r.status;
}

// Replace refs (refs/replace/*) make git show substitute objects locally while a
// clone of the repository serves the originals, so no git command here may
// honour them. Every git call goes through git(), readObjects() or neutralEnv().
const NO_REPLACE = { GIT_NO_REPLACE_OBJECTS: "1" };

function git(repo, args, opts = {}) {
  const r = spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8", maxBuffer: MAX_BUFFER, ...opts, env: { ...(opts.env ?? process.env), ...NO_REPLACE },
  });
  if (r.error) throw r.error;
  if (r.status !== 0 && !opts.allowFailure) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

// Git LFS pointers: a broad, fail-closed rule, deliberately not a copy of
// git-lfs's parser (narrower copies were bypassed by its whitespace trimming,
// empty-line skipping and extension lines). A blob fails if it contains:
//   1. an oid signature anywhere, whatever precedes it: "oid", optional
//      whitespace, "sha256:", optional whitespace, 64 hex digits (any case).
//      git-lfs v3.7.1 (lfs/pointer.go decodeKV/parseOid) only decodes a
//      non-empty pointer that has an `oid sha256:<64 hex>` line, so this rule
//      alone matches every pointer git-lfs would upload; or
//   2. a pointer-style version line: a line that starts with "version"
//      after nothing but Unicode whitespace or format characters (a superset
//      of what Go's TrimSpace strips, so NEL and NBSP, plus BOM and other Cf
//      characters), and names git-lfs, hawser or git-media later on that line
//      (any case). Prose, comments or code that merely quote such a line are
//      left to rule 1: this repo's own tests and history quote it, and history
//      cannot be rewritten.
// False positives (a note quoting a real oid line) are accepted.
// Text that mentions git-lfs with neither signature passes.
const LFS_OID = /oid\s*sha256:\s*[0-9a-f]{64}/i;
const isLfsPointer = (text) => LFS_OID.test(text) || hasLfsVersionLine(text);

// Rule 2 in linear time. It accepts exactly what this regex accepts:
//   /^[\p{White_Space}\p{Cf}]*version[^\n]*(?:git-lfs|hawser|git-media)/imu
// but that regex backtracks quadratically on long runs of blank lines (every
// line start retries the whole run). Same semantics, one pass each:
//   - "version" and the aliases are matched with the same flags (i + u, so
//     case folding such as U+017F for "s" behaves the same);
//   - "only whitespace/format characters since a line start" is tracked while
//     scanning forward: a line start is the text start or the position after
//     any JS line terminator (\n, \r, U+2028, U+2029), as `^` with /m;
//   - the alias must start at or after the end of "version" and before the
//     next "\n" ([^\n]* does not stop at \r, U+2028 or U+2029).
const VERSION_WORD = /version/giu;
const LFS_ALIAS = /git-lfs|hawser|git-media/giu;
const LINE_TERMINATORS = new Set([0x0a, 0x0d, 0x2028, 0x2029]);
const SPACE_OR_FORMAT = /^[\p{White_Space}\p{Cf}]$/u;
const spaceOrFormatCache = new Map();
function isSpaceOrFormat(codePoint) {
  let v = spaceOrFormatCache.get(codePoint);
  if (v === undefined) spaceOrFormatCache.set(codePoint, (v = SPACE_OR_FORMAT.test(String.fromCodePoint(codePoint))));
  return v;
}

function hasLfsVersionLine(text) {
  // Alias matches never overlap one another, so matchAll finds every start.
  const aliasStarts = Array.from(text.matchAll(LFS_ALIAS), (m) => m.index);
  if (aliasStarts.length === 0) return false;
  let pos = 0;
  let sinceLineStart = true; // text[p, pos) is all whitespace/format for some line start p
  let next = 0; // first alias start not yet ruled out
  let newline = -2; // next "\n" at or after the current match end (-1: none); found once per line
  for (const m of text.matchAll(VERSION_WORD)) {
    while (pos < m.index) {
      const cp = text.codePointAt(pos);
      sinceLineStart = LINE_TERMINATORS.has(cp) || (sinceLineStart && isSpaceOrFormat(cp));
      pos += cp > 0xffff ? 2 : 1;
    }
    if (!sinceLineStart) continue;
    const end = m.index + m[0].length;
    if (newline === -2 || (newline !== -1 && newline < end)) newline = text.indexOf("\n", end);
    while (next < aliasStarts.length && aliasStarts[next] < end) next++;
    if (next < aliasStarts.length && (newline === -1 || aliasStarts[next] < newline)) return true;
  }
  return false;
}
const baseName = (path) => path.slice(path.lastIndexOf("/") + 1).toLowerCase();
const UTF8 = new TextDecoder("utf-8", { fatal: true });

/**
 * Environment for every git command that reads history for checks 1 and 2,
 * gitleaks' own `git log -p` included (it inherits the environment): no
 * attributes from the worktree, the index, the system or the user, so nothing
 * committed can change how a blob is diffed.
 */
function neutralEnv(repo) {
  const emptyTree = git(repo, ["hash-object", "-t", "tree", "--stdin"], { input: "" }).trim();
  const gitDir = git(repo, ["rev-parse", "--absolute-git-dir"]).trim();
  const noFile = join(gitDir, "palmanas-gate-no-attributes");
  if (existsSync(noFile)) throw new Error(`${noFile} must not exist`);
  return {
    ...process.env,
    GIT_ATTR_SOURCE: emptyTree,
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.attributesFile",
    GIT_CONFIG_VALUE_0: noFile,
    ...NO_REPLACE,
  };
}

/** Throws unless this git honours GIT_ATTR_SOURCE (older versions ignore it silently). */
function probeNeutralAttributes() {
  const work = mkdtempSync(join(tmpdir(), "palmanas-attr-probe-"));
  try {
    git(work, ["init", "-q"]);
    writeFileSync(join(work, ".gitattributes"), "probe -diff\n");
    const out = git(work, ["check-attr", "diff", "--", "probe"], { env: neutralEnv(work) }).trim();
    if (out !== "probe: diff: unspecified") {
      throw new Error(`git does not honour GIT_ATTR_SOURCE (check-attr said "${out}"); upgrade git`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Why `content` (one blob at `path`) is not provably text, or "" when it is. */
function notTextReason(path, content) {
  if (baseName(path) === ".gitleaksignore") return "gitleaks ignore file: it would hide findings";
  const nul = content.indexOf(0);
  if (nul !== -1) return `binary: NUL byte at offset ${nul}`;
  let text;
  try {
    text = UTF8.decode(content);
  } catch {
    return "binary: not valid UTF-8";
  }
  if (isLfsPointer(text)) return "Git LFS pointer: the real content is outside git history";
  if (baseName(path) === ".gitattributes") {
    for (const line of text.split("\n")) {
      if (!line.trim().startsWith("#") && /(?:^|\s)filter(?:=|\s|$)/.test(line)) {
        return `sets a filter attribute: ${line.trim()}`;
      }
    }
  }
  return "";
}

/**
 * Reads objects of one `type` by sha with one `git cat-file --batch`;
 * returns Map<sha, Buffer>. Throws on any other type.
 */
function readObjects(repo, shas, env, type = "blob") {
  const blobs = new Map();
  if (shas.length === 0) return blobs;
  const r = spawnSync("git", ["-C", repo, "cat-file", "--batch"], {
    input: shas.join("\n") + "\n", maxBuffer: MAX_BUFFER, env: { ...env, ...NO_REPLACE },
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git cat-file --batch failed: ${r.stderr}`);
  const buf = r.stdout;
  let pos = 0;
  for (const sha of shas) {
    const eol = buf.indexOf(0x0a, pos);
    const header = buf.subarray(pos, eol).toString("utf8").split(" ");
    if (eol === -1 || header.length !== 3 || header[0] !== sha || header[1] !== type) {
      throw new Error(`git cat-file: unexpected header for ${sha}: ${header.join(" ")}`);
    }
    const size = Number(header[2]);
    if (eol + 1 + size > buf.length) throw new Error(`git cat-file: truncated ${type} ${sha}`);
    blobs.set(sha, buf.subarray(eol + 1, eol + 1 + size));
    pos = eol + 1 + size + 1;
  }
  return blobs;
}

/**
 * Check 1. Every problem as { commit, path, reason }; empty means every blob
 * added or changed anywhere in history is provably text.
 */
function binaryGate(repo, env) {
  const problems = [];
  const infoAttributes = resolve(repo, git(repo, ["rev-parse", "--git-path", "info/attributes"]).trim());
  if (existsSync(infoAttributes) &&
      readFileSync(infoAttributes, "utf8").split("\n").some((l) => l.trim() !== "" && !l.trim().startsWith("#"))) {
    problems.push({ commit: "-", path: infoAttributes, reason: "active info/attributes file (cannot be neutralised); empty it" });
  }

  for (const dir of new Set([resolve(repo), process.cwd()])) {
    if (existsSync(join(dir, ".gitleaksignore"))) {
      problems.push({ commit: "-", path: join(dir, ".gitleaksignore"), reason: "gitleaks ignore file in a directory gitleaks reads it from" });
    }
  }

  // A shallow clone's history is cut off: the commits beyond it are not scanned.
  if (git(repo, ["rev-parse", "--is-shallow-repository"], { env }).trim() !== "false") {
    problems.push({ commit: "-", path: repo, reason: "shallow repository: history is incomplete; fetch it in full (--unshallow)" });
  }
  // Grafts rewrite parents locally (GIT_NO_REPLACE_OBJECTS does not cover them).
  const grafts = resolve(repo, git(repo, ["rev-parse", "--git-path", "info/grafts"], { env }).trim());
  if (existsSync(grafts)) {
    problems.push({ commit: "-", path: grafts, reason: "grafts file: rewrites parents locally, hiding commits; delete it" });
  }
  if (process.env.GIT_GRAFT_FILE !== undefined || env.GIT_GRAFT_FILE !== undefined) {
    problems.push({ commit: "-", path: "GIT_GRAFT_FILE", reason: "GIT_GRAFT_FILE is set: grafts rewrite parents locally; unset it" });
  }

  // `git log --all` only walks commits; a ref on a blob or tree is never scanned.
  // Replace refs are refused outright (and ignored everywhere, see NO_REPLACE).
  const refs = git(repo, ["for-each-ref", "--format=%(objectname) %(refname)"], { env })
    .split("\n").filter((l) => l !== "").map((l) => ({ sha: l.slice(0, l.indexOf(" ")), ref: l.slice(l.indexOf(" ") + 1) }));
  for (const r of refs.filter((r) => r.ref.startsWith("refs/replace/"))) {
    problems.push({ commit: "-", path: r.ref, reason: "replace ref: makes local history differ from what a clone serves; delete it" });
  }
  if (refs.length > 0) {
    const types = git(repo, ["cat-file", "--batch-check=%(objecttype)"], {
      env, input: refs.map((r) => `${r.sha}^{}`).join("\n") + "\n",
    }).split("\n");
    refs.forEach((r, i) => {
      if (types[i] !== "commit") problems.push({ commit: "-", path: r.ref, reason: `ref target is a ${types[i]}, not a commit: never scanned` });
    });
  }

  // Our own content check, on every blob that history adds or changes.
  // -z: paths come verbatim, NUL-terminated, never C-quoted.
  const raw = git(repo, [
    "log", ...LOG_OPTS, "--raw", "-z", "--no-abbrev", "--no-renames", "--format=commit %H",
  ], { env });
  const changes = [];
  let commit = "";
  const fields = raw.split("\0");
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i].replace(/^\n/, "");
    if (field === "") continue;
    if (field.startsWith("commit ")) {
      commit = field.slice(7);
      continue;
    }
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z]\d*)$/.exec(field);
    const path = fields[++i];
    if (!m || path === undefined || path === "") throw new Error(`git log --raw -z: cannot parse ${JSON.stringify(field)}`);
    const [, , mode, , sha] = m;
    if (/^0+$/.test(sha)) continue; // deletion
    if (mode === "160000") problems.push({ commit, path, reason: "submodule (gitlink): its history is not scanned" });
    else changes.push({ commit, path, sha });
  }
  const blobs = readObjects(repo, [...new Set(changes.map((c) => c.sha))], env);
  for (const c of changes) {
    const reason = notTextReason(c.path, blobs.get(c.sha));
    if (reason) problems.push({ commit: c.commit, path: c.path, reason });
  }

  // Belt and braces: under the environment gitleaks runs with, git must show
  // every change as text, or gitleaks would see one "Binary files" line.
  const numstat = git(repo, [
    "-c", "core.quotepath=off",
    "log", ...LOG_OPTS, "--numstat", "--no-renames", "--no-textconv", "--format=commit %H",
  ], { env });
  for (const line of numstat.split("\n")) {
    if (line.startsWith("commit ")) commit = line.slice(7);
    else if (line.startsWith("-\t-\t")) {
      problems.push({ commit, path: line.slice(4), reason: "git shows it as binary, so gitleaks cannot read it" });
    }
  }
  return problems;
}

/**
 * Check 3's input. gitleaks `git` mode only reads patches, so everything else
 * a clone serves goes to `stdin` mode with the same config: the raw object of
 * every commit on every ref (author, committer, every header, message) and of
 * every annotated tag reachable from a ref, nested tags included (tagger,
 * message). Returns one Buffer: metadataPrefix(canary), then each object
 * preceded by "== <type> <sha>".
 */
function metadataObjects(repo, env, canary, canaryCopies = 1) {
  const commits = git(repo, ["log", "--all", "--format=%H"], { env }).split("\n").filter((l) => l !== "");
  const parts = [metadataPrefix(canary, canaryCopies)];
  for (const [sha, raw] of readObjects(repo, commits, env, "commit")) {
    parts.push(Buffer.from(`== commit ${sha}\n`), raw, Buffer.from("\n"));
  }
  const tagRefs = git(repo, ["for-each-ref", "--format=%(objecttype) %(objectname)"], { env })
    .split("\n").filter((l) => l.startsWith("tag ")).map((l) => l.slice(4));
  const seen = new Set();
  let todo = [...new Set(tagRefs)];
  while (todo.length > 0) {
    const next = [];
    for (const [sha, raw] of readObjects(repo, todo, env, "tag")) {
      seen.add(sha);
      parts.push(Buffer.from(`== tag ${sha}\n`), raw, Buffer.from("\n"));
      const m = /^object ([0-9a-f]+)\ntype tag\n/.exec(raw.toString("utf8"));
      if (m && !seen.has(m[1])) next.push(m[1]);
    }
    todo = [...new Set(next)];
  }
  return Buffer.concat(parts);
}

// gitleaks 8.30.1 stdin mode sniffs the first chunk of its input for a file
// type (h2non/filetype) and, if one matches, skips the whole input as binary:
// no finding, exit 0. Some magic numbers sit mid-chunk ("DICM" at 128, "ustar"
// at 257, "CD001" at 32769, ending at 32774), where commit metadata could put
// them. So the input starts with this script-controlled text, which covers
// every such offset, and whose first line is a canary secret that gitleaks
// must report: if it does not, the input was not scanned (check 3 fails).
const PREFIX_BYTES = 40960;
const ALNUM = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
/** A fresh random GitHub-PAT-shaped string, matched by the github-pat rule. */
const newToken = () => "ghp_" + Array.from(randomBytes(36), (b) => ALNUM[b % ALNUM.length]).join("");

// `canaryCopies` is always 1 in a scan; the selftest passes 0 and 2 to prove
// that a missing or duplicated canary fails check 3.
function metadataPrefix(canary, canaryCopies = 1) {
  const first = `palmanas leak gate canary (must be reported): token = "${canary}"\n`.repeat(canaryCopies);
  const filler = "palmanas leak gate: plain text so that file-type sniffing sees only this\n";
  let text = first;
  while (text.length < PREFIX_BYTES) text += filler;
  return Buffer.from(text, "ascii");
}

/**
 * Check 3: gitleaks stdin over metadataObjects(), with the canary control.
 * Returns 0 when the canary, and nothing else, was reported. The report is
 * written unredacted to a private temp file (to compare the canary exactly),
 * then deleted; `reportPath`, if given, gets the other findings, redacted.
 */
function scanMetadata(repo, env, reportPath, { canaryCopies = 1 } = {}) {
  const canary = newToken();
  const tmp = mkdtempSync(join(tmpdir(), "palmanas-gitleaks-stdin-"));
  try {
    const raw = join(tmp, "report.json");
    const status = run(BIN, gitleaksArgs("stdin", raw, { redact: false }), {
      input: metadataObjects(repo, env, canary, canaryCopies), env,
    });
    if (!existsSync(raw)) throw new Error("gitleaks stdin wrote no report (did it fail to start?)");
    const all = JSON.parse(readFileSync(raw, "utf8"));
    const canaries = all.filter((f) => f.Secret === canary);
    const rest = all.filter((f) => f.Secret !== canary)
      .map((f) => ({ ...f, Secret: "REDACTED", Match: "REDACTED" }));
    if (reportPath) writeFileSync(reportPath, JSON.stringify(rest, null, 2));
    const canaryOk = canaries.length === 1 && canaries[0].RuleID === "github-pat";
    console.log(canaryOk
      ? "canary reported: the input was scanned"
      : `canary NOT reported as expected (${canaries.length} hits, exit ${status}): gitleaks skipped or mangled the input`);
    for (const f of rest) console.log(`finding: ${f.RuleID} at line ${f.StartLine}`);
    console.log(rest.length === 0 ? "no leaks found besides the canary" : `leaks found besides the canary: ${rest.length}`);
    return canaryOk && status === 1 && rest.length === 0 ? 0 : 1;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function gitleaksArgs(mode, reportPath, { redact = true } = {}) {
  const noIgnoreFile = join(tmpdir(), `palmanas-no-gitleaksignore-${process.pid}`);
  if (existsSync(noIgnoreFile)) throw new Error(`${noIgnoreFile} must not exist`);
  const args = [mode, "--config", CONFIG, ...(redact ? ["--redact"] : []), "--no-banner", "--exit-code", "1",
    "--ignore-gitleaks-allow", "--gitleaks-ignore-path", noIgnoreFile];
  if (reportPath) args.push("--report-format", "json", "--report-path", reportPath);
  else args.push("--verbose");
  return args;
}

/** Check 1 with its report lines; returns the problems. */
function runGate(repo, env) {
  console.log(`== binary-blob gate: full git history of ${repo}`);
  const problems = binaryGate(repo, env);
  for (const p of problems) console.log(`not allowed: ${p.path} (commit ${p.commit}): ${p.reason}`);
  console.log(problems.length === 0 ? "no binary blobs" : `binary-blob gate problems: ${problems.length}`);
  return problems;
}

/** Runs all three checks; returns each one's result. */
function checks(repo, reports) {
  probeNeutralAttributes();
  const env = neutralEnv(repo);
  const gate = runGate(repo, env);

  console.log("== gitleaks: full git history (merge commits diffed against first parent)");
  const historyStatus = run(BIN, [
    ...gitleaksArgs("git", reports?.history),
    `--log-opts=${LOG_OPTS.join(" ")}`,
    repo,
  ], { env });
  console.log("== gitleaks: commit and annotated tag objects (messages, authors, committers, taggers)");
  const messageStatus = scanMetadata(repo, env, reports?.messages);
  return { gate, historyStatus, messageStatus };
}

/** 0 when every check passed. */
function exitStatus(r) {
  return r.gate.length === 0 && r.historyStatus === 0 && r.messageStatus === 0 ? 0 : 1;
}

/** Returns 0 when every check passes. */
function scan(repo, reports) {
  return exitStatus(checks(repo, reports));
}

function selftest() {
  const work = mkdtempSync(join(tmpdir(), "palmanas-gitleaks-selftest-"));
  try {
    const newRepo = (name) => {
      const dir = join(work, name);
      mkdirSync(dir);
      git(dir, ["init", "-q", "-b", "main"]);
      // Neutral, local-only git settings so the result does not depend on the
      // machine's git config (e.g. system-wide textconv on Git for Windows).
      for (const [k, v] of [["user.name", "selftest"], ["user.email", "selftest@example.invalid"],
        ["core.autocrlf", "false"], ["core.attributesFile", join(work, "no-attributes")], ["commit.gpgsign", "false"]]) {
        git(dir, ["config", k, v]);
      }
      return {
        dir,
        commit: (message) => git(dir, ["commit", "-q", "-F", "-"], { input: message }),
        write: (path, content) => {
          mkdirSync(dirname(join(dir, path)), { recursive: true });
          writeFileSync(join(dir, path), content);
        },
      };
    };
    const { dir: repo, commit, write } = newRepo("repo");

    // Synthetic leaks, assembled at runtime so this script never contains them.
    const token = newToken();
    const sep = "/";
    const bs = "\\";
    const users = "Us" + "ers";
    const home = "ho" + "me";
    const workspacePath = ["D:", "W" + "SL", "ws", "notes.md"].join(sep);
    const knowledgePath = ["h" + "q", "know" + "ledge", "x.md"].join(sep);
    // Every user-home form the rule must catch, and the same forms as placeholders.
    const homeForms = (name) => [
      ["C:", users, name, "proj"].join(bs), // Windows
      ["C:", users, name, "proj"].join(sep), // Windows, forward slashes
      sep + ["c", users, name, "proj"].join(sep), // Git Bash
      sep + ["mnt", "c", users, name, "proj"].join(sep), // WSL view of the Windows drive
      sep + [home, name, "proj"].join(sep), // Linux
      sep + [users, name, "proj"].join(sep), // macOS
      bs + bs + ["wsl.localhost", "Ubuntu", home, name, "proj"].join(bs), // Windows view of WSL
    ];
    const HOME_FORMS = homeForms("x").length;
    const leaky = [
      `token = "${token}"`,
      `workspace: ${workspacePath}`,
      `kb: ${knowledgePath}`,
      ...homeForms("jdoe").map((p) => `home: ${p}`),
      "",
    ].join("\n");
    // Documentation placeholders must not be reported.
    const placeholders = [
      ...homeForms("<name>").map((p) => `home: ${p}`),
      ...homeForms("%USERNAME%").map((p) => `home: ${p}`),
      `home: ${bs}${bs}${["wsl.localhost", "<distro>", home, "<name>"].join(bs)}`,
      "",
    ].join("\n");

    // Text file types and names the upstream default config would have skipped.
    const leakyFiles = ["docs/x.svg", "fixtures/a.gitleaks.toml.bak", "package-lock.json", "notes/plain.md"];
    for (const f of leakyFiles) write(f, leaky);
    write("docs/placeholders.md", placeholders);
    // Exempt from the custom rules only; default secret rules must still fire,
    // including the vendored bedrock rule whose regex was rewritten so it
    // does not match its own definition.
    write(".gitleaks.toml", leaky + `key = "${"bedrock-api-key-" + "YmVkcm9jay5hbWF6b25hd3MuY29t"}"\n`);
    // Binary blobs (NUL byte): gitleaks cannot see inside, so the gate must reject them.
    const binaryFiles = ["fixtures/has-zero-byte.md", "docs/image.png"];
    write("fixtures/has-zero-byte.md", Buffer.concat([Buffer.from(leaky), Buffer.from([0]), Buffer.from(leaky)]));
    const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    write("docs/image.png", Buffer.concat([PNG_HEADER, Buffer.from(leaky)]));
    // Committed attributes that would make git show every file as binary. The
    // scan neutralises attributes, so gitleaks must still read every text file
    // above (the leakyFiles assertions fail otherwise).
    write(".gitattributes", "* -diff\n*.md binary\n");
    // Inline allow comments must not hide a finding (--ignore-gitleaks-allow).
    write("notes/allowed.md", `token = "${newToken()}" # gitleaks:allow\n`);
    // Mentions git-lfs with neither pointer signature: must not be rejected.
    write("notes/mentions-lfs.md", "Install git-lfs first; hawser and git-media were earlier names.\nversion 2 of this note.\n" +
      "The pointer spec says: version https://git-lfs.github.com/spec/v1\n");
    write("conflict.txt", "base\n");
    git(repo, ["add", "-A"]);
    commit(`test: synthetic commit\n\nsee ${workspacePath} and ${knowledgePath}\n${newToken()} gitleaks:allow\n`);

    // Evil merge: a token that exists only in a conflict resolution.
    git(repo, ["checkout", "-q", "-b", "side"]);
    write("conflict.txt", "side\n");
    git(repo, ["commit", "-q", "-am", "side change"]);
    git(repo, ["checkout", "-q", "main"]);
    write("conflict.txt", "main\n");
    git(repo, ["commit", "-q", "-am", "main change"]);
    git(repo, ["merge", "-q", "side"], { allowFailure: true });
    write("conflict.txt", `resolved = "${newToken()}"\n`);
    git(repo, ["add", "conflict.txt"]);
    commit("merge side");
    const mergeCommit = git(repo, ["rev-parse", "HEAD"]).trim();
    if (git(repo, ["rev-list", "--parents", "-n", "1", "HEAD"]).trim().split(" ").length !== 3) {
      throw new Error("selftest setup: HEAD is not a merge commit");
    }

    // Tokens outside any patch or commit message: in the author name, in the
    // committer name, and in the message of an annotated tag that is reachable
    // only through another annotated tag. With the token in the commit message
    // above, check 3 must report exactly 4 github-pat findings.
    // This commit is also the newest (dated 2099), so it comes first in the
    // stdin input; its author name puts "ustar" (tar magic) at byte 257 of the
    // input as it was fed before the prefix existed ("== commit <sha>\n", 51
    // bytes, then the raw object), which made gitleaks skip the whole input.
    const identityEnv = {
      env: {
        ...process.env, GIT_COMMITTER_NAME: `Committer ${newToken()}`, GIT_COMMITTER_EMAIL: "c@example.invalid",
        GIT_COMMITTER_DATE: "2099-01-01T00:00:00Z", GIT_AUTHOR_DATE: "2099-01-01T00:00:00Z",
      },
    };
    git(repo, ["commit", "-q", "--allow-empty", "-m", "test: identities", "--author", "A <a@example.invalid>"], identityEnv);
    const identityRaw = git(repo, ["cat-file", "commit", "HEAD"]);
    const tarPad = 257 - 51 - (identityRaw.indexOf("author ") + "author ".length);
    git(repo, ["commit", "-q", "--amend", "--allow-empty", "-m", "test: identities",
      "--author", `${"x".repeat(tarPad)}ustar ${newToken()} <a@example.invalid>`], identityEnv);
    git(repo, ["tag", "-a", "-m", `inner ${newToken()}`, "inner"]);
    git(repo, ["tag", "-a", "-m", "outer", "outer", "inner"]);
    git(repo, ["tag", "-d", "inner"]);
    const METADATA_TOKENS = 4;

    const reports = { history: join(work, "history.json"), messages: join(work, "messages.json") };
    const result = checks(repo, reports);
    const status = exitStatus(result);

    const findings = (p) => {
      if (!existsSync(p)) throw new Error(`gitleaks wrote no report at ${p} (did it fail to start?)`);
      return JSON.parse(readFileSync(p, "utf8"));
    };
    const history = findings(reports.history);
    const messages = findings(reports.messages);
    const binaries = result.gate;
    const failures = [];
    const has = (file, rule) => history.some((f) => f.File === file && f.RuleID === rule);

    if (status === 0) failures.push("scan: expected a failing exit status");
    for (const file of leakyFiles) {
      for (const rule of ["github-pat", ...CUSTOM_RULES]) {
        if (!has(file, rule)) failures.push(`${file}: expected a ${rule} finding`);
      }
      const homeHits = history.filter((f) => f.File === file && f.RuleID === "user-home-path").length;
      if (homeHits !== HOME_FORMS) failures.push(`${file}: expected ${HOME_FORMS} user-home-path findings, got ${homeHits}`);
    }
    for (const rule of ["github-pat", "aws-amazon-bedrock-api-key-short-lived"]) {
      if (!has(".gitleaks.toml", rule)) failures.push(`.gitleaks.toml: default rule ${rule} must still scan it`);
    }
    for (const f of history.filter((f) => f.File === ".gitleaks.toml" && CUSTOM_RULES.includes(f.RuleID))) {
      failures.push(`.gitleaks.toml: unexpected ${f.RuleID} finding (should be exempt from custom rules)`);
    }
    for (const f of history.filter((f) => f.File === "docs/placeholders.md")) {
      failures.push(`docs/placeholders.md: placeholder reported by ${f.RuleID}: ${f.Match}`);
    }
    if (!history.some((f) => f.File === "conflict.txt" && f.RuleID === "github-pat" && f.Commit === mergeCommit)) {
      failures.push("merge commit: token written in a conflict resolution was not reported");
    }
    for (const file of binaryFiles) {
      if (!binaries.some((b) => b.path === file)) failures.push(`${file}: binary blob not rejected by the gate`);
    }
    for (const b of binaries.filter((b) => !binaryFiles.includes(b.path))) {
      failures.push(`${b.path}: unexpectedly rejected by the binary-blob gate: ${b.reason}`);
    }

    // Repos whose only problem is for the binary-blob gate: gitleaks finds
    // nothing in them, so `scan` must fail because of the gate alone.
    const textPrefix = "%PDF-1.7\n" + "% uncompressed metadata line\n".repeat(400); // > 8000 bytes, no NUL
    const gateCases = [
      { name: "binary-only", files: { "docs/image.png": PNG_HEADER }, expect: ["docs/image.png"] },
      {
        name: "attributes-declare-text",
        files: {
          ".gitattributes": "*.docx diff text\n* diff\n",
          "fixtures/report.docx": Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.from([0, 0, 8, 0]), Buffer.from("word/document.xml")]),
        },
        expect: ["fixtures/report.docx"],
      },
      {
        // git's own binary test only looks at the first 8000 bytes.
        name: "binary-after-8000-bytes",
        files: { "fixtures/paper.pdf": Buffer.concat([Buffer.from(textPrefix + "stream\n"), Buffer.from([0xff, 0xfe, 0x9c, 0x78, 0xda]), Buffer.from("\nendstream\n")]) },
        expect: ["fixtures/paper.pdf"],
      },
      {
        name: "git-lfs",
        files: {
          ".gitattributes": "*.docx filter=lfs diff=lfs merge=lfs -text\n",
          "fixtures/report.docx": "version https://git-lfs.github.com/spec/v1\noid sha256:" + "ab".repeat(32) + "\nsize 12345\n",
        },
        expect: [".gitattributes", "fixtures/report.docx"],
      },
      {
        name: "submodule",
        files: { "a.md": "text\n" },
        setup: (dir) => git(dir, ["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendor/sub`]),
        expect: ["vendor/sub"],
      },
      {
        // git-lfs accepts this alias too, with no filter attribute needed.
        name: "git-lfs-git-media-alias",
        files: { "fixtures/report.docx": "version http://git-media.io/v/2\noid sha256:" + "cd".repeat(32) + "\nsize 1\n" },
        expect: ["fixtures/report.docx"],
      },
      {
        // git-lfs trims surrounding whitespace and accepts extension lines first.
        name: "git-lfs-pointer-variants",
        files: Object.fromEntries([
          ["fixtures/newline.docx", "\n"],
          ["fixtures/spaces.docx", "  "],
          ["fixtures/ext.docx", "ext-0-foo sha256:" + "34".repeat(32) + "\n"],
        ].map(([path, prefix]) => [path, prefix + "version https://git-lfs.github.com/spec/v1\noid sha256:" + "12".repeat(32) + "\nsize 12\n"])),
        expect: ["fixtures/newline.docx", "fixtures/spaces.docx", "fixtures/ext.docx"],
      },
      {
        // Broad rule: a pointer signature anywhere fails, whatever precedes it.
        name: "git-lfs-signatures",
        files: {
          "fixtures/nel.docx": "\u0085version https://git-lfs.github.com/spec/v1\noid sha256:" + "56".repeat(32) + "\nsize 12\n",
          "notes/embedded.md": "# Notes\n\nprose first.\n\nversion https://git-lfs.github.com/spec/v1\noid sha256:" + "56".repeat(32) + "\nsize 12\n\nprose after.\n",
          "notes/oid-only.md": "see oid sha256:" + "78".repeat(32) + " in the log\n",
          "notes/version-only.md": "\uFEFF\u0085 \tversion https://git-lfs.github.com/spec/v1\n",
        },
        expect: ["fixtures/nel.docx", "notes/embedded.md", "notes/oid-only.md", "notes/version-only.md"],
      },
      {
        // A path git C-quotes without -z, in another letter case.
        name: "quoted-path-gitattributes",
        files: { "a.md": "text\n" },
        setup: (dir) => {
          git(dir, ["config", "core.protectNTFS", "false"]);
          const blob = git(dir, ["hash-object", "-w", "--stdin"], { input: "*.docx filter=lfs diff=lfs merge=lfs -text\n" }).trim();
          git(dir, ["update-index", "--add", "--cacheinfo", `100644,${blob},d"q\tt/.GITATTRIBUTES`]);
        },
        expect: ['d"q\tt/.GITATTRIBUTES'],
      },
      {
        name: "gitleaksignore",
        files: { ".gitleaksignore": "0000000000000000000000000000000000000000:a.md:github-pat:1\n" },
        after: (dir) => rmSync(join(dir, ".gitleaksignore")), // only the committed copy is under test here
        expect: [".gitleaksignore"],
      },
      {
        name: "ref-not-commit",
        files: { "a.md": "text\n" },
        after: (dir) => {
          git(dir, ["tag", "blob-tag", git(dir, ["hash-object", "-w", "--stdin"], { input: "not in any commit\n" }).trim()]);
          git(dir, ["tag", "-a", "-m", "tree", "tree-tag", "HEAD^{tree}"]);
        },
        expect: ["refs/tags/blob-tag", "refs/tags/tree-tag"],
      },
      {
        // A replace ref hides a commit that adds a binary file (it is removed
        // again later, so only that commit carries it).
        name: "replace-ref-hides-commit",
        files: { "a.md": "text\n" },
        after: (dir) => {
          writeFileSync(join(dir, "leak.png"), PNG_HEADER);
          git(dir, ["add", "leak.png"]);
          git(dir, ["commit", "-q", "-m", "test: add"]);
          const withLeak = git(dir, ["rev-parse", "HEAD"]).trim();
          git(dir, ["rm", "-q", "leak.png"]);
          git(dir, ["commit", "-q", "-m", "test: remove"]);
          git(dir, ["replace", withLeak, git(dir, ["rev-parse", "HEAD~2"]).trim()]);
          return { expect: [`refs/replace/${withLeak}`, "leak.png"] };
        },
        expect: [],
      },
      {
        // A replace ref turns a tagged blob into a commit for the ref check.
        name: "replace-ref-on-tagged-blob",
        files: { "a.md": "text\n" },
        after: (dir) => {
          const blob = git(dir, ["hash-object", "-w", "--stdin"], { input: "not in any commit\n" }).trim();
          git(dir, ["tag", "blob-tag", blob]);
          git(dir, ["update-ref", `refs/replace/${blob}`, "HEAD"]);
          return { expect: [`refs/replace/${blob}`] };
        },
        expect: ["refs/tags/blob-tag"],
      },
      {
        name: "shallow-clone",
        files: { "a.md": "one\n" },
        after: (dir) => {
          writeFileSync(join(dir, "a.md"), "two\n");
          git(dir, ["commit", "-q", "-am", "test: second"]);
          const shallow = join(work, "shallow-clone-depth-1");
          git(work, ["clone", "-q", "--depth", "1", pathToFileURL(dir).href, shallow]);
          return { dir: shallow, expect: [shallow] };
        },
        expect: [],
      },
      {
        // Grafts hide the commit that adds a binary file (A -> B -> C becomes A -> C).
        name: "grafts-file",
        files: { "a.md": "text\n" },
        after: (dir) => {
          const a = git(dir, ["rev-parse", "HEAD"]).trim();
          writeFileSync(join(dir, "leak.png"), PNG_HEADER);
          git(dir, ["add", "leak.png"]);
          git(dir, ["commit", "-q", "-m", "test: add"]);
          git(dir, ["rm", "-q", "leak.png"]);
          git(dir, ["commit", "-q", "-m", "test: remove"]);
          const grafts = resolve(dir, git(dir, ["rev-parse", "--git-path", "info/grafts"]).trim());
          mkdirSync(dirname(grafts), { recursive: true });
          writeFileSync(grafts, `${git(dir, ["rev-parse", "HEAD"]).trim()} ${a}\n`);
          return { expect: [grafts] };
        },
        expect: [],
      },
    ];
    for (const c of gateCases) {
      const r = newRepo(c.name);
      for (const [path, content] of Object.entries(c.files)) r.write(path, content);
      git(r.dir, ["add", "-A"]);
      c.setup?.(r.dir);
      r.commit("test: synthetic commit\n");
      // `after` may name another directory to scan and paths known only now.
      const extra = c.after?.(r.dir) ?? {};
      const dir = extra.dir ?? r.dir;
      const expect = [...c.expect, ...(extra.expect ?? [])];
      console.log(`== selftest case ${c.name}: expect the binary-blob gate alone to fail the scan`);
      const cr = checks(dir, { history: join(work, `${c.name}-history.json`), messages: join(work, `${c.name}-messages.json`) });
      if (exitStatus(cr) === 0) failures.push(`${c.name}: scan passed, expected the binary-blob gate to fail it`);
      if (cr.historyStatus !== 0 || cr.messageStatus !== 0) {
        failures.push(`${c.name}: gitleaks reported findings; the case must fail on the gate alone`);
      }
      for (const path of expect) {
        if (!cr.gate.some((p) => p.path === path)) failures.push(`${c.name}: ${path} not rejected by the binary-blob gate`);
      }
      for (const p of cr.gate.filter((p) => !expect.includes(p.path))) {
        failures.push(`${c.name}: ${p.path} unexpectedly rejected: ${p.reason}`);
      }
    }
    // A token in a commit message whose "CD001" (ISO 9660 magic) sits at byte
    // 32769 of the input as fed before the prefix existed: check 3 must still
    // report it, and nothing fails besides check 3.
    {
      const r = newRepo("iso-magic-in-message");
      r.write("a.md", "text\n");
      git(r.dir, ["add", "-A"]);
      r.commit("placeholder\n");
      const raw = git(r.dir, ["cat-file", "commit", "HEAD"]);
      const isoPad = 32769 - 51 - (raw.indexOf("\n\n") + 2);
      git(r.dir, ["commit", "-q", "--amend", "-F", "-"], { input: `${"x".repeat(isoPad)}CD001\ntoken ${newToken()}\n` });
      console.log("== selftest case iso-magic-in-message: expect check 3 to report the token");
      const cr = checks(r.dir, { history: join(work, "iso-history.json"), messages: join(work, "iso-messages.json") });
      const hits = findings(join(work, "iso-messages.json")).filter((f) => f.RuleID === "github-pat").length;
      if (cr.messageStatus === 0 || hits !== 1) {
        failures.push(`iso-magic-in-message: expected check 3 to fail with 1 github-pat finding, got status ${cr.messageStatus}, ${hits} findings`);
      }
      if (cr.gate.length !== 0 || cr.historyStatus !== 0) failures.push("iso-magic-in-message: only check 3 should fail");
    }
    // The canary control itself, on a repo with nothing to report: check 3
    // passes with one canary, and must fail when the canary is missing (what a
    // skipped input looks like: no findings, exit 0) or reported twice.
    {
      const r = newRepo("canary-control");
      r.write("a.md", "text\n");
      git(r.dir, ["add", "-A"]);
      r.commit("test: synthetic commit\n");
      const env = neutralEnv(r.dir);
      for (const [copies, expectPass] of [[1, true], [0, false], [2, false]]) {
        console.log(`== selftest case canary-control: ${copies} canary line(s), expect check 3 to ${expectPass ? "pass" : "fail"}`);
        const passed = scanMetadata(r.dir, env, undefined, { canaryCopies: copies }) === 0;
        if (passed !== expectPass) {
          failures.push(`canary-control: with ${copies} canary line(s) check 3 ${passed ? "passed" : "failed"}, expected it to ${expectPass ? "pass" : "fail"}`);
        }
      }
    }
    for (const rule of ["internal-workspace-path", "internal-knowledge-path", "github-pat"]) {
      if (!messages.some((f) => f.RuleID === rule)) failures.push(`commit message: expected a ${rule} finding`);
    }
    if (!has("notes/allowed.md", "github-pat")) failures.push("notes/allowed.md: a gitleaks:allow comment hid the token");
    const metadataHits = messages.filter((f) => f.RuleID === "github-pat").length;
    if (metadataHits !== METADATA_TOKENS) {
      failures.push(`commit/tag objects: expected ${METADATA_TOKENS} github-pat findings (message, author, committer, nested tag), got ${metadataHits}`);
    }

    console.log(
      `== selftest: ${binaries.length} binary blobs, ${history.length} history findings, ` +
        `${messages.length} commit-message findings, ${gateCases.length} gate-only cases`,
    );
    if (failures.length > 0) {
      console.error("gitleaks selftest FAILED:\n  " + failures.join("\n  "));
      return 1;
    }
    console.log("gitleaks selftest passed: every planted leak was caught, placeholders were not.");
    return 0;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const [command, target] = process.argv.slice(2);
if (command === "scan") process.exit(scan(resolve(target ?? ROOT)));
else if (command === "gate") {
  const repo = resolve(target ?? ROOT);
  probeNeutralAttributes();
  process.exit(runGate(repo, neutralEnv(repo)).length === 0 ? 0 : 1);
}
else if (command === "metadata") {
  const repo = resolve(target ?? ROOT);
  process.stdout.write(metadataObjects(repo, neutralEnv(repo), newToken()));
}
else if (command === "lfs-version-line") {
  // Test hook for rule 2: stdin is a JSON array of strings; prints each answer
  // and the time spent in the rule itself.
  const inputs = JSON.parse(readFileSync(0, "utf8"));
  const start = performance.now();
  const results = inputs.map((s) => hasLfsVersionLine(s));
  process.stdout.write(JSON.stringify({ results, ms: performance.now() - start }));
}
else if (command === "selftest") process.exit(selftest());
else {
  console.error("usage: node scripts/gitleaks.mjs <scan [repoDir] | gate [repoDir] | metadata [repoDir] | lfs-version-line | selftest>");
  process.exit(2);
}
