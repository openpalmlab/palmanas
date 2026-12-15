// spec/vectors/generate.py replaces each file it writes in one step. It used to open (truncate) the Unicode display
// table first and only then scan every code point, so for about two seconds the file was empty, and any process
// importing it meanwhile (src/rules.ts, i.e. every CLI subprocess in the tests) failed with "Unexpected end of JSON
// input". This runs a copy of the generator in a temp dir while reading its table the way Node's JSON module loader
// does, and needs a Python whose unicodedata is Unicode 15.0.0 (the generator refuses any other); without one it
// is skipped.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { tempRoot } from "./fixtures/log/helpers.js";

const SPEC = fileURLToPath(new URL("../spec/", import.meta.url));
const TABLE = "unicode-display-15.0.json";

function findPython(): string | undefined {
  for (const cmd of ["python3", "python"]) {
    const r = spawnSync(cmd, ["-I", "-c", "import sys, unicodedata; sys.stdout.write(unicodedata.unidata_version)"], { encoding: "utf8", timeout: 10_000 });
    if (r.status === 0 && r.stdout === "15.0.0") return cmd;
  }
  return undefined;
}
const python = findPython();

describe("generate.py writes its files atomically", () => {
  it.skipIf(python === undefined)(
    "a reader never sees an empty or partial display table while the generator runs, and the output is unchanged",
    async () => {
      const root = tempRoot();
      mkdirSync(join(root, "spec", "vectors"), { recursive: true });
      copyFileSync(join(SPEC, "vectors", "generate.py"), join(root, "spec", "vectors", "generate.py"));
      copyFileSync(join(SPEC, TABLE), join(root, "spec", TABLE));
      const table = join(root, "spec", TABLE);

      let running = true;
      const exit = new Promise<number | null>((resolve) => {
        const g = spawn(python as string, ["-I", join(root, "spec", "vectors", "generate.py")], { cwd: root, stdio: "ignore" });
        g.on("exit", (code) => {
          running = false;
          resolve(code);
        });
      });
      let reads = 0;
      const bad: string[] = [];
      while (running) {
        reads++;
        const buf = readFileSync(table);
        try {
          JSON.parse(buf.toString("utf8"));
        } catch (e) {
          if (bad.length < 3) bad.push(`${buf.length} bytes: ${(e as Error).message}`);
        }
        await new Promise((r) => setImmediate(r));
      }

      expect(await exit).toBe(0);
      expect(bad).toEqual([]);
      expect(reads).toBeGreaterThan(100);
      expect(readFileSync(table, "utf8")).toBe(readFileSync(join(SPEC, TABLE), "utf8"));
      expect(readdirSync(join(root, "spec")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
      expect(readdirSync(join(root, "spec", "vectors")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    },
    60_000,
  );
});
