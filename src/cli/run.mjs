// Entry point the launcher runs under --experimental-transform-types: registers the .js -> .ts resolve hook,
// then runs the CLI. stdout carries only the command's output (for `mcp`, only the protocol).
import { readFileSync } from "node:fs";
import { register } from "node:module";

register("./ts-resolve.mjs", import.meta.url);
const { main } = await import("./main.ts");
process.exitCode = await main(process.argv.slice(2), {
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  stdin: () => readFileSync(0, "utf8"),
  // The only read of the environment: `mcp --http` calls this once, with the name --token-env gives.
  env: (name) => process.env[name],
});
