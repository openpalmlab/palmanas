#!/usr/bin/env node
// The `palmanas` command (package.json "bin"). The sources are TypeScript run by Node itself, which needs a flag,
// so this launcher starts ./run.mjs in a child Node process with that flag and the same stdio, and exits with
// its exit code. A signal sent to the launcher is passed on to the child.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const run = fileURLToPath(new URL("./run.mjs", import.meta.url));
const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", run, ...process.argv.slice(2)], { stdio: "inherit" });
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
child.on("exit", (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});
