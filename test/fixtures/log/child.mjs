// A separate OS process that uses the log layer, for cross-process lock and
// concurrent-reader tests. Usage: node <flags> child.mjs <mode> <root> <ns> [arg]
// Prints one JSON line with the outcome.
import { register } from "node:module";

register("./ts-resolve.mjs", import.meta.url);
const { LogWriter, readLog } = await import("../../../src/log/index.ts");

const [mode, root, ns, arg] = process.argv.slice(2);
const out = (v) => process.stdout.write(`${JSON.stringify(v)}\n`);

if (mode === "try-open") {
  // Open the namespace for writing and close it again, or report why not.
  try {
    LogWriter.open(root, ns).close();
    out({ ok: true });
  } catch (e) {
    out({ ok: false, code: e.code ?? String(e) });
  }
} else if (mode === "append-and-crash") {
  // Take the lock, commit one record, then die without releasing the lock.
  const w = LogWriter.open(root, ns);
  w.appendObservation({ channel: "tool", session: "s1", content: "written by a process that then crashed" });
  out({ pid: process.pid });
  process.kill(process.pid, "SIGKILL");
} else if (mode === "read-loop") {
  // Lock-free reader: re-read the namespace until the stop file appears.
  let reads = 0;
  const errors = [];
  const { existsSync } = await import("node:fs");
  out({ ready: true });
  while (!existsSync(arg)) {
    try {
      readLog(root, ns);
      reads++;
    } catch (e) {
      errors.push(String(e));
    }
  }
  out({ reads, errors: errors.slice(0, 5), errorCount: errors.length });
} else {
  out({ error: `unknown mode ${mode}` });
  process.exitCode = 2;
}
