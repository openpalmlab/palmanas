// The git side of the leak gate (`node scripts/gitleaks.mjs gate`), which needs
// no gitleaks binary. `npm run secrets:selftest` repeats these cases with the
// full scan in CI.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../scripts/gitleaks.mjs", import.meta.url));
const dirs: string[] = [];

// Machine-independent git: no system attributes (Git for Windows ships some),
// no global attributes file.
const GIT_ENV = { ...process.env, GIT_ATTR_NOSYSTEM: "1" };

function git(repo: string, args: string[], input?: string): string {
  const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env: GIT_ENV, input });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

function makeRepo(files: Record<string, string | Buffer>): string {
  const work = mkdtempSync(join(tmpdir(), "palmanas-gate-test-"));
  dirs.push(work);
  const repo = join(work, "repo");
  mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  const config: [string, string][] = [["user.name", "t"], ["user.email", "t@example.invalid"],
    ["core.autocrlf", "false"], ["core.attributesFile", join(work, "no-attributes")], ["commit.gpgsign", "false"]];
  for (const [k, v] of config) {
    git(repo, ["config", k, v]);
  }
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "--allow-empty", "-F", "-"], "test: synthetic\n");
  return repo;
}

function gate(repo: string, extraEnv: Record<string, string> = {}): { status: number | null; output: string } {
  const r = spawnSync(process.execPath, [SCRIPT, "gate", repo], { encoding: "utf8", env: { ...process.env, ...extraEnv } });
  return { status: r.status, output: r.stdout + r.stderr };
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const TEXT_PREFIX = "%PDF-1.7\n" + "% uncompressed metadata line\n".repeat(400); // > 8000 bytes, no NUL
const LFS_POINTER = "version https://git-lfs.github.com/spec/v1\noid sha256:" + "ab".repeat(32) + "\nsize 12345\n";

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

describe("binary gate (git side of scripts/gitleaks.mjs)", { timeout: 30_000 }, () => {
  it("passes a repo of plain UTF-8 text", () => {
    const r = gate(makeRepo({ "notes/a.md": "# 标题\nplain text\n", "data.json": "{}\n" }));
    expect(r.output).toContain("no binary blobs");
    expect(r.status).toBe(0);
  });

  it("fails a repo that contains only one binary file and no leaks", () => {
    const r = gate(makeRepo({ "docs/image.png": PNG }));
    expect(r.output).toContain("docs/image.png");
    expect(r.status).toBe(1);
  });

  it("ignores committed .gitattributes that declare a binary file to be text", () => {
    const r = gate(makeRepo({
      ".gitattributes": "*.docx diff text\n* diff\n",
      "fixtures/report.docx": Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.from([0, 0, 0x08, 0]), Buffer.from("word/document.xml")]),
    }));
    expect(r.output).toContain("fixtures/report.docx");
    expect(r.status).toBe(1);
  });

  it("checks the whole blob, not only the first 8000 bytes", () => {
    // Text first, then bytes that are not text but contain no NUL (as in a
    // compressed PDF stream). git's own heuristic calls this text.
    const pdf = Buffer.concat([Buffer.from(TEXT_PREFIX), Buffer.from("stream\n"), Buffer.from([0xff, 0xfe, 0x9c, 0x78, 0xda]), Buffer.from("\nendstream\n")]);
    const r = gate(makeRepo({ "fixtures/paper.pdf": pdf }));
    expect(r.output).toContain("fixtures/paper.pdf");
    expect(r.status).toBe(1);
  });

  it("rejects Git LFS pointers and filter attributes", () => {
    const r = gate(makeRepo({
      ".gitattributes": "*.docx filter=lfs diff=lfs merge=lfs -text\n",
      "fixtures/report.docx": LFS_POINTER,
    }));
    expect(r.output).toContain("fixtures/report.docx");
    expect(r.output).toContain(".gitattributes");
    expect(r.status).toBe(1);
  });

  it("rejects every LFS pointer alias git-lfs accepts (git-media, hawser, git-lfs)", () => {
    const r = gate(makeRepo({
      "fixtures/a.docx": "version http://git-media.io/v/2\noid sha256:" + "cd".repeat(32) + "\nsize 1\n",
      "fixtures/b.docx": "version https://hawser.github.com/spec/v1\noid sha256:" + "ef".repeat(32) + "\nsize 1\n",
    }));
    expect(r.output).toContain("fixtures/a.docx");
    expect(r.output).toContain("fixtures/b.docx");
    expect(r.status).toBe(1);
  });

  it("rejects LFS pointers git-lfs still parses: leading whitespace, extension lines first", () => {
    // git-lfs v3.7.1 lfs/pointer.go: DecodeFrom trims surrounding whitespace,
    // decodeKVData skips empty lines and accepts ext-N-name lines before version.
    const body = "version https://git-lfs.github.com/spec/v1\noid sha256:" + "12".repeat(32) + "\nsize 12\n";
    const r = gate(makeRepo({
      "fixtures/newline.docx": "\n" + body,
      "fixtures/spaces.docx": "  " + body,
      "fixtures/ext.docx": "ext-0-foo sha256:" + "34".repeat(32) + "\n" + body,
    }));
    for (const f of ["fixtures/newline.docx", "fixtures/spaces.docx", "fixtures/ext.docx"]) expect(r.output).toContain(f);
    expect(r.status).toBe(1);
  });

  it("rejects any blob carrying an LFS pointer signature, whatever precedes it", () => {
    const body = "version https://git-lfs.github.com/spec/v1\noid sha256:" + "56".repeat(32) + "\nsize 12\n";
    const r = gate(makeRepo({
      "fixtures/nel.docx": "\u0085" + body, // U+0085 (NEL): Go's TrimSpace strips it, JS \s does not match it
      "notes/embedded.md": "# Notes\n\nsome prose first.\n\n" + body + "\nmore prose after.\n",
      "notes/oid-only.md": "see oid sha256:" + "78".repeat(32) + " in the log\n",
      "notes/version-only.md": "\ufeff\u0085 \tversion https://git-lfs.github.com/spec/v1\n", // no oid line
    }));
    for (const f of ["fixtures/nel.docx", "notes/embedded.md", "notes/oid-only.md", "notes/version-only.md"]) {
      expect(r.output).toContain(f);
    }
    expect(r.status).toBe(1);
  });

  it("passes text that only mentions git-lfs, with no oid line and no version line naming it", () => {
    // Chosen to pass: neither signature is present, and nothing here is a
    // pointer git-lfs would upload. Rejecting every mention of git-lfs would
    // also reject this repo's README.
    const r = gate(makeRepo({
      "notes/tools.md": "Install git-lfs before cloning; hawser and git-media were its earlier names.\nversion 2 of this note.\n" +
        "The pointer spec says: version https://git-lfs.github.com/spec/v1\n",
    }));
    expect(r.output).toContain("no binary blobs");
    expect(r.status).toBe(0);
  });

  it("passes lightweight, annotated and nested annotated tags on commits", () => {
    const repo = makeRepo({ "a.md": "text\n" });
    git(repo, ["tag", "light"]);
    git(repo, ["tag", "-a", "-m", "annotated", "annotated"]);
    git(repo, ["tag", "-a", "-m", "nested", "nested", "annotated"]);
    const r = gate(repo);
    expect(r.output).toContain("no binary blobs");
    expect(r.status).toBe(0);
  });

  it("finds .gitattributes under paths git quotes, in any letter case", () => {
    const repo = makeRepo({ "a.md": "text\n" });
    git(repo, ["config", "core.protectNTFS", "false"]); // lets this test build the path on Windows too
    const blob = git(repo, ["hash-object", "-w", "--stdin"], "*.docx filter=lfs diff=lfs merge=lfs -text\n").trim();
    git(repo, ["update-index", "--add", "--cacheinfo", `100644,${blob},d"q\tt/.GITATTRIBUTES`]);
    git(repo, ["commit", "-q", "-F", "-"], "test: quoted path\n");
    const r = gate(repo);
    expect(r.output).toContain(".GITATTRIBUTES");
    expect(r.output).toContain("filter");
    expect(r.status).toBe(1);
  });

  it("rejects a .gitleaksignore anywhere in history or in the scanned directory", () => {
    const committed = gate(makeRepo({ "sub/.GitLeaksIgnore": "0000000:a.md:github-pat:1\n" }));
    expect(committed.output).toContain("sub/.GitLeaksIgnore");
    expect(committed.status).toBe(1);

    const repo = makeRepo({ "a.md": "text\n" });
    writeFileSync(join(repo, ".gitleaksignore"), "x\n"); // untracked: gitleaks would still read it
    const onDisk = gate(repo);
    expect(onDisk.output).toContain(".gitleaksignore");
    expect(onDisk.status).toBe(1);
  });

  it("rejects refs whose target is not a commit (tags on blobs or trees)", () => {
    const repo = makeRepo({ "a.md": "text\n" });
    const blob = git(repo, ["hash-object", "-w", "--stdin"], "not reachable from any commit\n").trim();
    git(repo, ["tag", "blob-tag", blob]);
    git(repo, ["tag", "-a", "-m", "tree", "tree-tag", "HEAD^{tree}"]);
    const r = gate(repo);
    expect(r.output).toContain("refs/tags/blob-tag");
    expect(r.output).toContain("refs/tags/tree-tag");
    expect(r.status).toBe(1);
  });

  it("rejects submodules (gitlinks point at history that is not scanned)", () => {
    const repo = makeRepo({ "a.md": "text\n" });
    git(repo, ["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendor/sub`]);
    git(repo, ["commit", "-q", "-F", "-"], "test: gitlink\n");
    const r = gate(repo);
    expect(r.output).toContain("vendor/sub");
    expect(r.status).toBe(1);
  });

  it("does not let committed -diff attributes hide text from the scan", () => {
    // Under the scan's neutral attributes, git shows this file as text, so
    // gitleaks reads it; the gate must not flag it.
    const r = gate(makeRepo({ ".gitattributes": "* -diff\n*.md binary\n", "notes/a.md": "plain text\n" }));
    expect(r.output).toContain("no binary blobs");
    expect(r.status).toBe(0);
  });

  it("fails closed when a repository-local info/attributes file is active", () => {
    const repo = makeRepo({ "notes/a.md": "plain text\n" });
    const infoAttributes = join(repo, git(repo, ["rev-parse", "--git-path", "info/attributes"]).trim());
    mkdirSync(dirname(infoAttributes), { recursive: true });
    writeFileSync(infoAttributes, "*.md -diff\n");
    const r = gate(repo);
    expect(r.output).toContain("info/attributes");
    expect(r.status).toBe(1);
  });
});

// History rewritten in place: replace refs and shallow clones change what
// `git log` shows without changing what a clone of the repository serves.
describe("history-view checks (replace refs, shallow clones)", { timeout: 30_000 }, () => {
  it("rejects replace refs and still sees the replaced commit's binary file", () => {
    const repo = makeRepo({ "a.md": "text\n" });
    writeFileSync(join(repo, "leak.png"), PNG);
    git(repo, ["add", "leak.png"]);
    git(repo, ["commit", "-q", "-F", "-"], "test: add\n");
    const withLeak = git(repo, ["rev-parse", "HEAD"]).trim();
    git(repo, ["rm", "-q", "leak.png"]);
    git(repo, ["commit", "-q", "-F", "-"], "test: remove\n");
    git(repo, ["replace", withLeak, git(repo, ["rev-parse", "HEAD~2"]).trim()]);
    const r = gate(repo);
    expect(r.output).toContain(`refs/replace/${withLeak}`);
    expect(r.output).toContain("leak.png");
    expect(r.status).toBe(1);
  });

  it("is not fooled by a replace ref that turns a tagged blob into a commit", () => {
    const repo = makeRepo({ "a.md": "text\n" });
    const blob = git(repo, ["hash-object", "-w", "--stdin"], "not in any commit\n").trim();
    git(repo, ["tag", "blob-tag", blob]);
    git(repo, ["update-ref", `refs/replace/${blob}`, "HEAD"]);
    const r = gate(repo);
    expect(r.output).toMatch(/refs\/tags\/blob-tag.*not a commit/);
    expect(r.status).toBe(1);
  });

  it("rejects a shallow repository (its history is cut off)", () => {
    const origin = makeRepo({ "a.md": "one\n" });
    writeFileSync(join(origin, "a.md"), "two\n");
    git(origin, ["commit", "-q", "-am", "test: second"]);
    const shallow = join(dirname(origin), "shallow");
    const r0 = spawnSync("git", ["clone", "-q", "--depth", "1", pathToFileURL(origin).href, shallow], { encoding: "utf8", env: GIT_ENV });
    expect(r0.status).toBe(0);
    const r = gate(shallow);
    expect(r.output).toContain("shallow repository: history is incomplete");
    expect(r.status).toBe(1);
  });

  it("rejects an info/grafts file and GIT_GRAFT_FILE (grafts rewrite parents locally)", () => {
    const repo = makeRepo({ "a.md": "text\n" });
    const a = git(repo, ["rev-parse", "HEAD"]).trim();
    writeFileSync(join(repo, "leak.png"), PNG);
    git(repo, ["add", "leak.png"]);
    git(repo, ["commit", "-q", "-F", "-"], "test: add\n");
    git(repo, ["rm", "-q", "leak.png"]);
    git(repo, ["commit", "-q", "-F", "-"], "test: remove\n");
    const c = git(repo, ["rev-parse", "HEAD"]).trim();
    const grafts = join(repo, git(repo, ["rev-parse", "--git-path", "info/grafts"]).trim());
    mkdirSync(dirname(grafts), { recursive: true });
    writeFileSync(grafts, `${c} ${a}\n`); // hides the commit that adds leak.png
    const r = gate(repo);
    expect(r.output).toContain("grafts file");
    expect(r.status).toBe(1);

    rmSync(grafts);
    const env = gate(repo, { GIT_GRAFT_FILE: join(dirname(repo), "grafts") });
    expect(env.output).toContain("GIT_GRAFT_FILE");
    expect(env.status).toBe(1);
  });
});

// gitleaks 8.30.1 stdin mode sniffs the first chunk of its input for file
// types (h2non/filetype) and silently skips the whole input as binary when a
// magic number matches, including mid-chunk ones: "DICM" at 128, "ustar" at
// 257, "CD001" at 32769. The metadata stream must therefore start with
// script-controlled text that covers all of those offsets.
describe("metadata stream: first bytes are script-controlled", { timeout: 30_000 }, () => {
  const COVERED = 32774; // "CD001" at 32769 ends here
  const FUTURE = { GIT_COMMITTER_DATE: "2099-01-01T00:00:00Z", GIT_AUTHOR_DATE: "2099-01-01T00:00:00Z" };
  const OLD_HEADER = 51; // "== commit <40 hex>\n" before each raw object, as fed until now

  function commitAt(repo: string, args: string[]): void {
    const r = spawnSync("git", ["-C", repo, "commit", "-q", "--allow-empty", ...args], { encoding: "utf8", env: { ...GIT_ENV, ...FUTURE } });
    if (r.status !== 0) throw new Error(r.stderr);
  }

  function metadata(repo: string): Buffer {
    const r = spawnSync(process.execPath, [SCRIPT, "metadata", repo], { env: process.env });
    expect(r.status).toBe(0);
    return r.stdout;
  }

  function expectCovered(out: Buffer, magic: string): void {
    const head = out.subarray(0, COVERED).toString("latin1");
    expect(head).not.toContain(magic);
    expect(head).not.toContain("== commit");
    expect(out.toString("latin1")).toContain(magic); // still scanned, just later
  }

  it("keeps an author name with 'ustar' at byte 257 out of the sniffed region", () => {
    const repo = makeRepo({ "a.md": "text\n" });
    commitAt(repo, ["-m", "test: newest", "--author", "A <a@example.invalid>"]);
    const raw = git(repo, ["cat-file", "commit", "HEAD"]);
    const pad = 257 - OLD_HEADER - (raw.indexOf("author ") + "author ".length);
    commitAt(repo, ["--amend", "-m", "test: newest", "--author", `${"x".repeat(pad)}ustar <a@example.invalid>`]);
    expectCovered(metadata(repo), "ustar");
  });

  it("keeps 'CD001' at byte 32769 of a commit message out of the sniffed region", () => {
    const repo = makeRepo({ "a.md": "text\n" });
    commitAt(repo, ["-m", "placeholder"]);
    const raw = git(repo, ["cat-file", "commit", "HEAD"]);
    const pad = 32769 - OLD_HEADER - (raw.indexOf("\n\n") + 2);
    commitAt(repo, ["--amend", "-m", `${"x".repeat(pad)}CD001`]);
    expectCovered(metadata(repo), "CD001");
  });
});

// What gitleaks' stdin pass reads besides patches (`node scripts/gitleaks.mjs
// metadata`): raw commit objects (author, committer, all headers, message)
// and every annotated tag object reachable from a ref, nested tags included.
describe("metadata stream fed to gitleaks", { timeout: 30_000 }, () => {
  it("contains author and committer identities and annotated tag messages", () => {
    const repo = makeRepo({ "a.md": "text\n" });
    const r1 = spawnSync("git", ["-C", repo, "commit", "-q", "--allow-empty", "-m", "test: identities",
      "--author", "Author MARK-AUTHOR <mark-author-email@example.invalid>"], {
      encoding: "utf8", env: { ...GIT_ENV, GIT_COMMITTER_NAME: "Committer MARK-COMMITTER", GIT_COMMITTER_EMAIL: "mark-committer-email@example.invalid" },
    });
    expect(r1.status).toBe(0);
    git(repo, ["tag", "-a", "-m", "inner MARK-INNER-TAG", "inner"]);
    git(repo, ["tag", "-a", "-m", "outer MARK-OUTER-TAG", "outer", "inner"]);
    git(repo, ["tag", "-d", "inner"]); // the inner tag is now reachable only through the outer one
    const r = spawnSync(process.execPath, [SCRIPT, "metadata", repo], { encoding: "utf8" });
    expect(r.status).toBe(0);
    for (const mark of ["MARK-AUTHOR", "mark-author-email@example.invalid", "MARK-COMMITTER",
      "mark-committer-email@example.invalid", "MARK-INNER-TAG", "MARK-OUTER-TAG", "test: identities"]) {
      expect(r.stdout).toContain(mark);
    }
  });
});

// The pointer-style version line rule must run in linear time (the regex it
// replaces backtracked quadratically on long runs of blank lines) and accept
// exactly what that regex accepted.
describe("LFS version-line rule: linear time, same answers as the old regex", { timeout: 60_000 }, () => {
  const OLD_RULE = /^[\p{White_Space}\p{Cf}]*version[^\n]*(?:git-lfs|hawser|git-media)/imu;

  function check(inputs: string[]): { results: boolean[]; ms: number } {
    const r = spawnSync(process.execPath, [SCRIPT, "lfs-version-line"], { input: JSON.stringify(inputs), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`lfs-version-line failed (${r.status}): ${r.stderr}`);
    return JSON.parse(r.stdout) as { results: boolean[]; ms: number };
  }

  const body = "version https://git-lfs.github.com/spec/v1\noid sha256:" + "12".repeat(32) + "\nsize 12\n";
  const CORPUS = [
    body, "\n" + body, "  " + body, "\u0085" + body, "\uFEFF\u0085 \tversion https://git-lfs.github.com/spec/v1\n",
    "ext-0-foo sha256:" + "34".repeat(32) + "\n" + body, "version http://git-media.io/v/2\n", "version https://hawser.github.com/spec/v1\n",
    "# Notes\n\nprose first.\n\n" + body, "pinned: version https://git-lfs.github.com/spec/v1\n",
    "Install git-lfs first.\nversion 2 of this note.\n", "The pointer spec says: version https://git-lfs.github.com/spec/v1\n",
    "VERSION GIT-LFS", "ver\u017Fion git-lfs", "version\ngit-lfs", "version\rgit-lfs", "x\u2028version git-lfs", "x\u2029 version hawser",
    "\r\nversion git-media", "a version git-lfs", "\u200Bversion git-lfs", "\u00A0\u00A0version git-lfs", "", "version", "git-lfs version",
  ];

  it("agrees with the old regex on the LFS variant corpus", () => {
    expect(check(CORPUS).results).toEqual(CORPUS.map((s) => OLD_RULE.test(s)));
  });

  it("agrees with the old regex on 5,000 random strings built from the tricky pieces", () => {
    const pieces = ["version", "VERSION", "ver\u017Fion", "Version ", "git-lfs", "GIT-LFS", "hawser", "git-media", "gi\u017F",
      "\n", "\r", "\r\n", "\u2028", "\u2029", "\u0085", "\u00A0", "\uFEFF", "\u200B", " ", "\t", "x", ":", "#", "\u{E0001}", "\u{1F600}"];
    let seed = 20261120;
    const rand = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const inputs = Array.from({ length: 5000 }, () => Array.from({ length: 1 + rand(12) }, () => pieces[rand(pieces.length)]).join(""));
    const expected = inputs.map((s) => OLD_RULE.test(s));
    expect(expected.filter(Boolean).length).toBeGreaterThan(200); // the fuzz really exercises both answers
    expect(check(inputs).results).toEqual(expected);
  });

  it("checks 1 MB inputs that made the old regex backtrack in well under a second each", () => {
    const MB = 1024 * 1024;
    const inputs = [
      "\n \t\r\n\u0085".repeat(MB / 5), // blank lines only
      "\n".repeat(MB) + "version", // then a version line with no alias
      ("\n".repeat(1000) + "x").repeat(Math.floor(MB / 1001)), // long blank runs ending in text
      "version ".repeat(MB / 8), // many version words on one line, no alias
      "\n".repeat(MB) + body, // a real pointer after the blank run
      "\n".repeat(MB / 2) + "x git-lfs", // an alias, but no version word
      "version\r".repeat(MB / 8) + "\nx git-lfs", // many \r-separated version lines; the alias is past the \n
      " \n".repeat(MB / 4) + "version git-lfs".repeat(10), // blank run, then a match
    ];
    const r = check(inputs);
    expect(r.results).toEqual([false, false, false, false, true, false, false, true]);
    expect(r.ms).toBeLessThan(1000);
  });
});
