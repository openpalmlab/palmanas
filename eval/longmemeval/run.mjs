#!/usr/bin/env node
// `npm run eval:lme -- <command> [flags]`: the LongMemEval recall eval (see ./README.md). Never run by npm test or CI.
// The sources are TypeScript run by Node itself, which needs a flag: without it this file starts itself again in a
// child Node process with the flag and the same stdio.
import { spawn } from "node:child_process";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

const FLAG = "--experimental-transform-types";
if (!process.execArgv.includes(FLAG)) {
  const child = spawn(process.execPath, [FLAG, "--no-warnings", "--max-old-space-size=4096", fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: "inherit" });
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
  child.on("exit", (code, signal) => {
    process.exitCode = code ?? (signal ? 1 : 0);
  });
} else {
  register("../../src/cli/ts-resolve.mjs", import.meta.url);
  const { main } = await import("./main.ts");
  process.exitCode = await main(process.argv.slice(2), {
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  });
}
