#!/usr/bin/env node
// `node eval/sanitize-limit/run.mjs`: prints the length study and the voice before / after (see ./README.md).
// Never run by npm test or CI; test/recall-sanitize-limit.test.ts covers its parts. The sources are TypeScript run
// by Node itself, which needs a flag: without it this file starts itself again in a child Node process with it.
import { spawn } from "node:child_process";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

const FLAG = "--experimental-transform-types";
if (!process.execArgv.includes(FLAG)) {
  const child = spawn(process.execPath, [FLAG, "--no-warnings", fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: "inherit" });
  child.on("exit", (code, signal) => {
    process.exitCode = code ?? (signal ? 1 : 0);
  });
} else {
  register("../../src/cli/ts-resolve.mjs", import.meta.url);
  const { report } = await import("./main.ts");
  process.stdout.write(report());
}
