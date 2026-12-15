// Phase 2b slice S4 (spec/README.md section 11.10): the host-side correction
// detector. Its result is written once to the log as a `check: correction`
// record; replay and the metrics read the record and never call the detector
// again; a detector not in the effective `config.correction_detectors` is never
// called (AC-12). Real namespaces on disk, offline fake detector, synthetic data.
import { describe, expect, it } from "vitest";
import { replayNamespace } from "../src/alaya/index.js";
import { LogWriter, readLog } from "../src/log/index.js";
import type { CheckPayload, PayloadByType } from "../src/log/index.js";
import { detectCorrection, FakeCorrectionDetector, metrics } from "../src/index.js";
import type { CorrectionInput } from "../src/index.js";
import { readCorrection } from "../src/metrics/index.js";
import { seededSalt, prng, steppingClock, tempRoot } from "./fixtures/log/helpers.js";

const NS = "demo";
const DETECTOR = "corr-detect@1";

function open(root: string): LogWriter {
  return LogWriter.open(root, NS, { clock: steppingClock(), salt: seededSalt(prng(3)) });
}

/** A namespace with a config (the given correction_detectors; absent when undefined), a model answer and a typed correction. */
function setup(detectors: string[] | undefined) {
  const root = tempRoot();
  const w = open(root);
  const cfg = { verifiers: [], detectors: [], importance_threshold: 500, ruleset: 1, ...(detectors === undefined ? {} : { correction_detectors: detectors }) };
  // The log layer's TypeScript config type predates spec v1; the writer's schema check accepts the v1 keys.
  w.appendConfig(cfg as PayloadByType["config"]);
  const answer = w.appendObservation({ channel: "model", session: "s1", content: "7 乘 8 等于 54。" }).seq;
  const fix = w.appendObservation({ channel: "user", input_mode: "typed", session: "s1", message_id: "m2", content: "不对，是 56。" }).seq;
  return { root, w, answer, fix };
}

const checks = (root: string) => readLog(root, NS).filter((e) => e.kind === "live" && e.type === "check").map((e) => e.payload);

describe("correction detector (spec 11.10, AC-12)", () => {
  it("AC-12: the result is written as a check record; replay and metrics read it and never call the detector again", async () => {
    const { root, w, answer, fix } = setup([DETECTOR]);
    const det = new FakeCorrectionDetector(DETECTOR, () => ({ label: "correction", error_key: "arith" }));
    const r = await detectCorrection(w, det, { message: fix, corrected: answer });
    expect(r).toMatchObject({ written: true, label: "correction", error_key: "arith" });
    // The detector saw exactly the two messages, and was called once.
    expect(det.calls).toEqual([{ message: { seq: fix, content: "不对，是 56。" }, corrected: { seq: answer, content: "7 乘 8 等于 54。" } }] satisfies CorrectionInput[]);
    const seq = r.written ? r.entry.seq : -1;
    expect(checks(root)).toEqual([{ check: "correction", message: fix, corrected: answer, detector: DETECTOR, label: "correction", error_key: "arith" }]);
    w.close();

    // Replay and the metrics run from the log alone, any number of times: the detector is not called.
    const first = metrics(root, NS);
    expect(metrics(root, NS)).toEqual(first);
    replayNamespace(root, NS);
    expect(det.calls).toHaveLength(1);
    expect(first.correction_recurrence).toMatchObject({ pending: [seq], invalid: [], status: "empty" });
  });

  it("AC-12: a detector not in the effective correction_detectors is never called and nothing is written", async () => {
    for (const listed of [undefined, [], ["other-detect@1"]]) {
      const { root, w, answer, fix } = setup(listed);
      const det = new FakeCorrectionDetector(DETECTOR, () => ({ label: "correction", error_key: "arith" }));
      expect(await detectCorrection(w, det, { message: fix, corrected: answer })).toEqual({ written: false, skip: "correction.detector" });
      expect(det.calls).toEqual([]);
      w.close();
      expect(checks(root)).toEqual([]);
    }
  });

  it("AC-12: only the config in effect counts: a later config without the detector stops calls; earlier records stay valid", async () => {
    const { root, w, answer, fix } = setup([DETECTOR]);
    const det = new FakeCorrectionDetector(DETECTOR, () => ({ label: "correction", error_key: "arith" }));
    const first = await detectCorrection(w, det, { message: fix, corrected: answer });
    w.appendConfig({ verifiers: [], detectors: [], importance_threshold: 500 });
    expect(await detectCorrection(w, det, { message: fix, corrected: answer })).toEqual({ written: false, skip: "correction.detector" });
    expect(det.calls).toHaveLength(1);
    // A record forged for a detector that was never allowed is listed as invalid, not counted.
    const forged = w.appendCheck({ check: "correction", message: fix, corrected: answer, detector: "other-detect@1", label: "correction", error_key: "arith" } as unknown as CheckPayload).seq;
    w.close();
    const m = metrics(root, NS);
    expect(m.correction_recurrence.invalid).toEqual([{ seq: forged, rule: "correction.detector" }]);
    expect(m.correction_recurrence.pending).toEqual([first.written ? first.entry.seq : -1]);
  });

  it("AC-12: a pair the record rules would refuse is never sent to the detector", async () => {
    const { w, answer, fix } = setup([DETECTOR]);
    const pasted = w.appendObservation({ channel: "user", input_mode: "pasted", session: "s1", message_id: "m3", content: "（粘贴）" }).seq;
    const other = w.appendObservation({ channel: "model", session: "s2", content: "另一段回答。" }).seq;
    const det = new FakeCorrectionDetector(DETECTOR, () => ({ label: "correction", error_key: "arith" }));
    expect(await detectCorrection(w, det, { message: pasted, corrected: answer })).toEqual({ written: false, skip: "correction.message" });
    expect(await detectCorrection(w, det, { message: fix, corrected: other })).toEqual({ written: false, skip: "correction.corrected" });
    expect(await detectCorrection(w, det, { message: answer, corrected: fix })).toEqual({ written: false, skip: "correction.message" });
    w.appendRetract({ target: fix, reason: "incorrect", requested_by: "user" });
    expect(await detectCorrection(w, det, { message: fix, corrected: answer })).toEqual({ written: false, skip: "correction.message" });
    expect(det.calls).toEqual([]);
    w.close();
  });

  it("AC-12: output that breaks the record's rules, a failed call, or a config change during the call writes nothing", async () => {
    const { root, w, answer, fix } = setup([DETECTOR]);
    const pair = { message: fix, corrected: answer };
    for (const out of ["correction", { label: "correction" }, { label: "correction", error_key: "Arith Error" }, { label: "unclear", error_key: "arith" }, { label: "yes" }, null]) {
      expect(await detectCorrection(w, new FakeCorrectionDetector(DETECTOR, () => out), pair)).toEqual({ written: false, skip: "output.invalid" });
    }
    const boom = new FakeCorrectionDetector(DETECTOR, () => {
      throw new Error("backend down");
    });
    expect(await detectCorrection(w, boom, pair)).toEqual({ written: false, skip: "detector.failed" });
    // The host drops the detector from its config while the call runs: the result is not written.
    const racing = new FakeCorrectionDetector(DETECTOR, () => {
      w.appendConfig({ verifiers: [], detectors: [], importance_threshold: 500 });
      return { label: "correction", error_key: "arith" };
    });
    expect(await detectCorrection(w, racing, pair)).toEqual({ written: false, skip: "correction.detector" });
    w.close();
    expect(checks(root)).toEqual([]);
  });

  it("AC-12: labels other than correction are written without an error_key", async () => {
    const { root, w, answer, fix } = setup([DETECTOR]);
    expect(readCorrection({ label: "not_correction" })).toEqual({ label: "not_correction" });
    const r = await detectCorrection(w, new FakeCorrectionDetector(DETECTOR, () => ({ label: "not_correction" })), { message: fix, corrected: answer });
    expect(r).toMatchObject({ written: true, label: "not_correction" });
    w.close();
    expect(checks(root)).toEqual([{ check: "correction", message: fix, corrected: answer, detector: DETECTOR, label: "not_correction" }]);
    expect(metrics(root, NS).correction_recurrence).toMatchObject({ not_correction: [r.written ? r.entry.seq : -1], invalid: [] });
  });
});
