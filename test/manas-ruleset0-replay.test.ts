// spec v1 section 11.1 (AC-17 regression for slice S1): a v0 log, effective
// ruleset 0, replays under the S1 code exactly as it did before S1. The
// expected digest was computed on main at da7cab2 (before S1) over random but
// reproducible host-written logs that include self seeds through route A and
// route B, switches, rollbacks, retracts and config changes. It covers the
// canonical export (the projection hash), every recomputed verdict and every
// anomaly. All data is synthetic.
import { describe, expect, it } from "vitest";
import { replayLog } from "../src/alaya/index.js";
import { canonicalize, sha256Hex } from "../src/jcs.js";
import type { Json } from "../src/jcs.js";
import { generate } from "./fixtures/alaya/generate.js";

const SEEDS = Array.from({ length: 12 }, (_, i) => i + 1);
const OPS = 90;
/** sha256 of the JCS of [{seed, export_hash, verdicts, anomalies}] on main at da7cab2. */
const MAIN_DIGEST = "0960af4e0ef9ec77fc66b778b8ce2c7a30731ec7980089edff205ea928a21359";

describe("ruleset 0 logs replay as before S1 (spec 11.1, AC-17)", () => {
  it("export hash, verdicts and anomalies equal those of main before S1", () => {
    let selfSeeds = 0;
    const rows = SEEDS.map((seed) => {
      const a = replayLog(generate({ seed, ops: OPS }).entries);
      selfSeeds += a.seeds().filter((s) => s.kind === "self").length;
      // No v1 self belief can come out of a ruleset-0 log.
      expect(a.selfBeliefs()).toEqual([]);
      return { seed, export_hash: a.exportHash(), verdicts: a.verdicts(), anomalies: a.anomalies };
    });
    // The logs do exercise the self rules that the ruleset gate keeps at v0.
    expect(selfSeeds).toBeGreaterThan(0);
    expect(sha256Hex(canonicalize(rows as unknown as Json))).toBe(MAIN_DIGEST);
  });
});
