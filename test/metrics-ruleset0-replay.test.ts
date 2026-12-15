// spec v1 section 11.1 (AC-17 regression for slice S4): a v0 log, effective
// ruleset 0, no correction records and none of the v1 config keys, replays
// under the S4 code exactly as on main before S4. The expected digest was
// computed on main at 1e1aa24 over random but reproducible host-written logs
// (self and habit seeds through route A and route B, switches, rollbacks,
// retracts, config changes). It covers the canonical export (the projection
// hash), every recomputed verdict and every anomaly. All data is synthetic.
import { describe, expect, it } from "vitest";
import { replayLog } from "../src/alaya/index.js";
import { canonicalize, sha256Hex } from "../src/jcs.js";
import type { Json } from "../src/jcs.js";
import { metricsOf } from "../src/index.js";
import { generate } from "./fixtures/alaya/generate.js";

const SEEDS = Array.from({ length: 12 }, (_, i) => i + 201);
const OPS = 120;
/** sha256 of the JCS of [{seed, export_hash, verdicts, anomalies}] on main at 1e1aa24. */
const MAIN_DIGEST = "00dc6c4f3b63dfd364e70b9c004f1ce9649624829c2ab8c5c2f784a3f23186e6";

describe("ruleset 0 logs replay as before S4 (spec 11.1, AC-17)", () => {
  it("export hash, verdicts and anomalies equal those of main before S4; the metrics read such logs without changing them", () => {
    const rows = SEEDS.map((seed) => {
      const { entries } = generate({ seed, ops: OPS });
      const a = replayLog(entries);
      const before = a.exportHash();
      const m = metricsOf(entries, {}, a);
      // A v0 log has no v1 self belief and no correction record.
      expect(m.stale_belief).toMatchObject({ status: "empty", beliefs: [] });
      expect(m.correction_recurrence).toMatchObject({ status: "empty", invalid: [], pending: [] });
      expect(m.contradiction_ignored.status).toBe("unavailable");
      expect(a.exportHash()).toBe(before);
      return { seed, export_hash: before, verdicts: a.verdicts(), anomalies: a.anomalies };
    });
    expect(sha256Hex(canonicalize(rows as unknown as Json))).toBe(MAIN_DIGEST);
  });
});
