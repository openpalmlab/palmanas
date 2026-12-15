// TEST ONLY. Nothing under src/ except writer.ts may import this module, and it
// is not exported from src/log/index.ts, src/index.ts or package.json (guarded
// by test/log-fsync-hook.test.ts).
//
// A per-process switch that lets a test file skip the fsync after a successful
// append (LogWriter.appendBytes). Bytes still reach the OS cache, so reads in
// the same process see them; only durability across a crash or power loss is
// given up. Rollback, lock file and tombstone fsyncs are not affected. The
// switch is on by default and has no environment variable or option: production
// code has no way to turn it off.

/** Calls not yet restored, oldest first. The switch is the newest one's value, else on. */
const active: { enabled: boolean }[] = [];

/**
 * Turn the append fsync on or off. Returns a function that withdraws this call:
 * the switch then follows the newest call not yet withdrawn, or is on if there is
 * none. Restores may run in any order; calling a restore again does nothing.
 */
export function setAppendFsyncForTests(enabled: boolean): () => void {
  const entry = { enabled };
  active.push(entry);
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    active.splice(active.indexOf(entry), 1);
  };
}

/** Whether appends fsync. Read by writer.ts only. */
export function appendFsyncEnabled(): boolean {
  return active.at(-1)?.enabled ?? true;
}
