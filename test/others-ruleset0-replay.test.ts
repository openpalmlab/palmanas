// spec v1 section 11.1 (AC-17 regression for slice S2): a v0 log, effective
// ruleset 0 and no subjects, replays under the S2 code exactly as on main
// before S2. The expected digest was computed on main at 6617905 over random
// but reproducible host-written logs (self and habit seeds through route A and
// route B, switches, rollbacks, retracts, config changes). It covers the
// canonical export (the projection hash), every recomputed verdict and every
// anomaly. All data is synthetic.
import { describe, expect, it } from "vitest";
import { replayLog } from "../src/alaya/index.js";
import { canonicalize, sha256Hex } from "../src/jcs.js";
import type { Json } from "../src/jcs.js";
import { generate } from "./fixtures/alaya/generate.js";

const SEEDS = Array.from({ length: 12 }, (_, i) => i + 101);
const OPS = 120;
/** sha256 of the JCS of [{seed, export_hash, verdicts, anomalies}] on main at 6617905. */
const MAIN_DIGEST = "27da6ada4fb18a60a375ff520279b2c5ef34148f46673c73edb524414af96b33";

describe("ruleset 0 logs replay as before S2 (spec 11.1, AC-17)", () => {
  it("export hash, verdicts and anomalies equal those of main before S2", () => {
    const rows = SEEDS.map((seed) => {
      const a = replayLog(generate({ seed, ops: OPS }).entries);
      return { seed, export_hash: a.exportHash(), verdicts: a.verdicts(), anomalies: a.anomalies };
    });
    expect(sha256Hex(canonicalize(rows as unknown as Json))).toBe(MAIN_DIGEST);
  });
});
