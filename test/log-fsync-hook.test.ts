// The test-only switch that skips the fsync after a successful append
// (src/log/testing.ts). Counted through node:fs like log-io-bounds: with the
// switch off the append path does no fsync and writes the same bytes; rollback,
// lock and tombstone fsyncs stay; restore functions put the switch back; and no
// production module can reach the switch. Synthetic data only.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LogError, LogWriter, verifyLog } from "../src/log/index.js";
import type { ObservationPayload, WriterOptions } from "../src/log/index.js";
import { appendFsyncEnabled, setAppendFsyncForTests } from "../src/log/testing.js";
import { tempRoot } from "./fixtures/log/helpers.js";

const io = vi.hoisted(() => ({
  fsync: 0,
  rename: 0,
  ftruncate: 0,
  writes: 0,
  /** inject: fail the n-th write (1-based) with this code */
  failWrite: null as { n: number; code: string } | null,
}));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    fsyncSync: (fd: number) => {
      io.fsync++;
      return fs.fsyncSync(fd);
    },
    ftruncateSync: (fd: number, len?: number) => {
      io.ftruncate++;
      return fs.ftruncateSync(fd, len);
    },
    renameSync: (from: string, to: string) => {
      io.rename++;
      return fs.renameSync(from, to);
    },
    writeSync: (fd: number, ...rest: unknown[]) => {
      io.writes++;
      if (io.failWrite && io.writes === io.failWrite.n) throw Object.assign(new Error(`${io.failWrite.code}: injected`), { code: io.failWrite.code });
      return (fs.writeSync as (...a: unknown[]) => number)(fd, ...rest);
    },
  };
});

const reset = () => {
  io.fsync = 0;
  io.rename = 0;
  io.ftruncate = 0;
  io.writes = 0;
  io.failWrite = null;
};

const restores: (() => void)[] = [];
/** Turn the switch off for this test; afterEach restores it. */
const fsyncOff = () => restores.push(setAppendFsyncForTests(false));

beforeEach(() => {
  reset();
  expect(appendFsyncEnabled()).toBe(true);
});
afterEach(() => {
  for (const r of restores.splice(0).reverse()) r();
  reset();
  expect(appendFsyncEnabled()).toBe(true);
});

const NS = "demo";
const obs = (i: number): ObservationPayload => ({ channel: "user", input_mode: "typed", session: "s1", message_id: `m${i}`, content: `普通消息第${i}条。` });
const segments = (root: string) =>
  readdirSync(join(root, NS))
    .filter((f) => /^[0-9]{6}\.jsonl$/.test(f))
    .sort();

/** Fixed clock and counting salt, so two runs write the same bytes. */
function deterministic(): WriterOptions {
  let t = Date.parse("2026-12-01T08:00:00.000Z");
  let n = 0;
  return {
    maxLinesPerSegment: 10,
    clock: () => new Date((t += 1000)),
    salt: () => (n++).toString(16).padStart(32, "0"),
  };
}

/** 15 single appends, then a 30-record batch across segments 2..5. Returns fsyncs after open. */
function writeSample(root: string): number {
  const w = LogWriter.open(root, NS, deterministic());
  reset();
  for (let i = 0; i < 15; i++) w.appendObservation(obs(i));
  w.appendObservations(Array.from({ length: 30 }, (_, i) => obs(i + 15)));
  const n = io.fsync;
  w.close();
  return n;
}

describe("switch off: append path", () => {
  it("does no fsync after open and writes byte-identical segments", () => {
    const on = tempRoot();
    expect(writeSample(on)).toBe(15 + 4);
    const off = tempRoot();
    fsyncOff();
    expect(appendFsyncEnabled()).toBe(false);
    expect(writeSample(off)).toBe(0);
    expect(segments(on)).toEqual(["000001.jsonl", "000002.jsonl", "000003.jsonl", "000004.jsonl", "000005.jsonl"]);
    expect(segments(off)).toEqual(segments(on));
    for (const s of segments(on)) expect(readFileSync(join(off, NS, s)).equals(readFileSync(join(on, NS, s)))).toBe(true);
    expect(verifyLog(off, NS).ok).toBe(true);
    expect(verifyLog(on, NS).ok).toBe(true);
  });
});

describe("restore", () => {
  it("returns the switch to its value before the call; calling it twice changes nothing", () => {
    const restore = setAppendFsyncForTests(false);
    expect(appendFsyncEnabled()).toBe(false);
    restore();
    expect(appendFsyncEnabled()).toBe(true);
    restore();
    expect(appendFsyncEnabled()).toBe(true);
  });

  it("nested: two offs restored in reverse order end on; single appends fsync once each again", () => {
    const outer = setAppendFsyncForTests(false);
    const inner = setAppendFsyncForTests(false);
    expect(appendFsyncEnabled()).toBe(false);
    inner();
    expect(appendFsyncEnabled()).toBe(false);
    inner();
    expect(appendFsyncEnabled()).toBe(false);
    outer();
    expect(appendFsyncEnabled()).toBe(true);
    outer();
    expect(appendFsyncEnabled()).toBe(true);

    const root = tempRoot();
    const w = LogWriter.open(root, NS);
    reset();
    for (let i = 0; i < 5; i++) {
      w.appendObservation(obs(i));
      expect(io.fsync).toBe(i + 1);
    }
    w.close();
  });

  it("an on inside an off is restored to off", () => {
    const off = setAppendFsyncForTests(false);
    const on = setAppendFsyncForTests(true);
    expect(appendFsyncEnabled()).toBe(true);
    on();
    expect(appendFsyncEnabled()).toBe(false);
    off();
    expect(appendFsyncEnabled()).toBe(true);
  });

  it("out of order: restoring the outer call first still ends on", () => {
    const outer = setAppendFsyncForTests(false);
    const inner = setAppendFsyncForTests(false);
    outer();
    expect(appendFsyncEnabled()).toBe(false); // inner still holds it off
    inner();
    expect(appendFsyncEnabled()).toBe(true);
  });

  it("out of order: an on inside an off, outer restored first, then inner, ends on", () => {
    const off = setAppendFsyncForTests(false);
    const on = setAppendFsyncForTests(true);
    off();
    expect(appendFsyncEnabled()).toBe(true);
    on();
    expect(appendFsyncEnabled()).toBe(true);
  });

  it("out of order: withdrawing a middle call leaves the newest in force", () => {
    const a = setAppendFsyncForTests(false);
    const b = setAppendFsyncForTests(true);
    const c = setAppendFsyncForTests(false);
    b();
    expect(appendFsyncEnabled()).toBe(false);
    c();
    expect(appendFsyncEnabled()).toBe(false); // a
    a();
    expect(appendFsyncEnabled()).toBe(true);
  });
});

describe("switch off: other fsyncs stay", () => {
  it("rollback of a failed append still truncates and fsyncs", () => {
    fsyncOff();
    const root = tempRoot();
    const w = LogWriter.open(root, NS);
    w.appendObservation(obs(0));
    const path = join(root, NS, "000001.jsonl");
    const before = statSync(path).size;
    reset();
    io.failWrite = { n: 1, code: "EBUSY" };
    let err: unknown;
    try {
      w.appendObservation(obs(1));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(LogError);
    expect((err as LogError).code).toBe("io.failed");
    expect(io.ftruncate).toBe(1);
    expect(io.fsync).toBe(1);
    expect(statSync(path).size).toBe(before);
    w.close();
    expect(verifyLog(root, NS).ok).toBe(true);
  });

  it("opening the writer still fsyncs the lock file", () => {
    fsyncOff();
    const root = tempRoot();
    reset();
    const w = LogWriter.open(root, NS);
    expect(io.fsync).toBe(1);
    w.close();
  });

  it("purge: tombstone temp files are still fsynced, purge parts are not", () => {
    fsyncOff();
    const root = tempRoot();
    const w = LogWriter.open(root, NS, { maxLinesPerSegment: 100 });
    w.appendObservations(Array.from({ length: 600 }, (_, i) => obs(i)));
    reset();
    const chain = w.purge({ targets: [0], cascade: Array.from({ length: 599 }, (_, i) => i + 1), reason: "legal", requested_by: "host" });
    expect(chain).toHaveLength(3);
    expect(io.fsync).toBe(6); // tombstone temp files only; 3 + 6 with the switch on
    expect(io.rename).toBe(6);
    w.close();
    expect(verifyLog(root, NS).ok).toBe(true);
  });
});

describe("production code cannot reach the switch", () => {
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const src = join(repo, "src");
  const target = join(src, "log", "testing.ts");
  const writerPath = join(src, "log", "writer.ts");
  const rel = (f: string) => relative(repo, f).split("\\").join("/");

  /** Every file under dir, whatever its extension. */
  function walk(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
      const p = join(dir, d.name);
      return d.isDirectory() ? walk(p) : [p];
    });
  }
  const isCode = (f: string) => /\.(ts|mts|cts|js|mjs|cjs)$/.test(f);

  /** Module specifiers in static imports, re-exports, dynamic import() and require(). */
  function specifiers(code: string): string[] {
    const out: string[] = [];
    const patterns = [
      /\b(?:import|export)\s[^;]*?\bfrom\s*["']([^"']+)["']/g, // import x from, export {..} from, export * from
      /\bimport\s*["']([^"']+)["']/g, // side-effect import
      /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g, // dynamic import
      /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
    ];
    for (const re of patterns) for (const m of code.matchAll(re)) out.push(m[1] as string);
    return out;
  }

  /** Resolve a relative specifier to a source path, mapping .js/.mjs/.cjs back to .ts/.mts/.cts. */
  function resolves(from: string, spec: string): string[] {
    if (!spec.startsWith(".")) return [];
    const p = resolve(dirname(from), spec);
    return [p, p.replace(/\.js$/, ".ts"), p.replace(/\.mjs$/, ".mts"), p.replace(/\.cjs$/, ".cts"), `${p}.ts`, `${p}.mts`, `${p}.cts`, join(p, "index.ts")];
  }

  /**
   * Backstop for import forms the specifier scanner cannot see (template literals,
   * import attributes, createRequire, new URL, concatenation, comments, bare or
   * #-specifiers): the names and path fragments that only writer.ts and
   * testing.ts may contain. Returns the ones found.
   * Limit: this only catches accidental regressions, not access control. Code that is
   * deliberately split (e.g. a concatenated dynamic import path plus picking the setter
   * via Object.values(m)) contains none of the checked strings and is not caught.
   */
  function backstop(text: string): string[] {
    const hits = ["setAppendFsyncForTests", "appendFsyncEnabled", "log/testing", "./testing"].filter((n) => text.includes(n));
    const file = /\btesting\.[cm]?[jt]s\b/.exec(text);
    if (file) hits.push(file[0]);
    return hits;
  }

  /** How writer.ts may use testing.ts: exactly this one import line, and never the setter. */
  const WRITER_IMPORT = 'import { appendFsyncEnabled } from "./testing.js";';
  function writerProblems(code: string): string[] {
    const problems: string[] = [];
    const refs = code.split(/\r?\n/).filter((l) => l.includes("testing"));
    if (refs.length !== 1 || refs[0] !== WRITER_IMPORT) problems.push(`lines mentioning testing: ${JSON.stringify(refs)}`);
    if (code.includes("setAppendFsyncForTests")) problems.push("mentions setAppendFsyncForTests");
    return problems;
  }

  it("the specifier scanner finds every reference form", () => {
    const code = [
      'import { a } from "./testing.js";',
      'import * as b from "../log/testing.js";',
      'export { c } from "./testing.js";',
      'export * from "./testing.js";',
      'import "./testing.js";',
      'const d = await import("./testing.js");',
      'const e = require("./testing");',
      'import {\n  f,\n  g,\n} from "./testing.js";',
    ].join("\n");
    expect(specifiers(code)).toHaveLength(8);
    const from = join(src, "log", "x.ts");
    for (const s of specifiers(code)) expect(resolves(from, s)).toContain(target);
    expect(resolves(from, "./testing.mjs")).toContain(join(src, "log", "testing.mts"));
    expect(resolves(from, "./testing.cjs")).toContain(join(src, "log", "testing.cts"));
  });

  it("only src/log/writer.ts imports src/log/testing.ts", () => {
    const files = walk(src).filter(isCode);
    expect(files.length).toBeGreaterThan(50);
    const users = files.filter((f) => f !== target && specifiers(readFileSync(f, "utf8")).some((s) => resolves(f, s).includes(target)));
    expect(users.map(rel)).toEqual(["src/log/writer.ts"]);
  });

  it("the backstop catches the forms the specifier scanner misses", () => {
    const forms = [
      "const t = await import(`../log/testing.js`);", // template literal
      'const t = await import("./testing.js", { with: {} });', // second argument
      'const t = createRequire(import.meta.url)("./testing.js");',
      'const u = new URL("./testing.js", import.meta.url);\nconst t = await import(u.href);',
      'const t = await import("../log/" + "test" + "ing.js");\nt.setAppendFsyncForTests(false);', // concatenation, then a call by name
      'import { /* a; b */ setAppendFsyncForTests } from "./testing.js";', // ; in a comment inside the braces
      'import { appendFsyncEnabled } from "palmanas/src/log/testing.js";', // bare specifier
      'import { setAppendFsyncForTests as s } from "#log/testing";', // package imports specifier
      'const t = require(join(__dirname, "testing.cjs"));', // .cjs, path built with join
      'const t = await import(pathToFileURL(join(here, "testing.js")).href);',
    ];
    for (const f of forms) expect(backstop(f), f).not.toEqual([]);
    expect(backstop('import { LogWriter } from "./writer.js"; // used in testing and in production')).toEqual([]);
  });

  it("backstop: no file under src/ but writer.ts and testing.ts names the switch or its module", () => {
    const files = walk(src);
    // every file is read, not only code: .json, .md and anything a later change adds
    expect(files.some((f) => f.endsWith(".json"))).toBe(true);
    expect(files.some((f) => f.endsWith(".md"))).toBe(true);
    const hits = files
      .filter((f) => f !== target && f !== writerPath)
      .map((f) => ({ file: rel(f), hits: backstop(readFileSync(f, "utf8")) }))
      .filter((h) => h.hits.length > 0);
    expect(hits).toEqual([]);
  });

  it("writer.ts imports exactly { appendFsyncEnabled } from ./testing.js and never names the setter", () => {
    expect(writerProblems(readFileSync(writerPath, "utf8"))).toEqual([]);
    const ok = `// header\n${WRITER_IMPORT}\nif (appendFsyncEnabled()) fsyncSync(fd);`;
    expect(writerProblems(ok)).toEqual([]);
    expect(writerProblems(ok.split("\n").join("\r\n"))).toEqual([]); // CRLF checkout
    const bad = [
      'import { appendFsyncEnabled, setAppendFsyncForTests } from "./testing.js";',
      'import * as t from "./testing.js";',
      'import { appendFsyncEnabled as on } from "./testing.js";',
      'import { setAppendFsyncForTests } from "./testing.js";',
      `${WRITER_IMPORT}\nconst t = await import("./testing.js");`,
      `${WRITER_IMPORT}\nexport { setAppendFsyncForTests } from "./other.js";`,
      `${WRITER_IMPORT}\n${WRITER_IMPORT}`,
      "// no import at all",
    ];
    for (const b of bad) expect(writerProblems(b), b).not.toEqual([]);
  });

  it("no env var, no public option, no package entry point", () => {
    expect(readFileSync(target, "utf8")).not.toContain("process.env");
    const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as Record<string, unknown>;
    expect(pkg).not.toHaveProperty("exports");
    expect(pkg).not.toHaveProperty("main");
    expect(pkg.bin).toEqual({ palmanas: "src/cli/palmanas.mjs" });
    const writer = readFileSync(writerPath, "utf8");
    const body = /export interface WriterOptions \{([\s\S]*?)\n\}/.exec(writer)?.[1] ?? "";
    const fields = [...body.matchAll(/^\s{2}(\w+)\??:/gm)].map((m) => m[1]);
    expect(new Set(fields)).toEqual(new Set(["maxLinesPerSegment", "clock", "salt"]));
  });
});
