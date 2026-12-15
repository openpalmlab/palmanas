# metrics · 四项我执指标与纠正检测器 / self-bias metrics and the correction detector (phase 2b, slice S4)

Spec: `spec/README.md` sections 11.10 (correction check records, validity, recurrence) and 11.11 (the four metrics, `warnings`), config keys in 11.2. Reference functions and vectors: `src/rules-v1.ts` (`checkCorrection`, `correctionRecurrence`, `staleBeliefs`, `contradictionIgnored`, `selfCitation`, `perMille`, `metricWarnings`) and `spec/vectors/v1.json`; this module gathers their inputs from the log and does not restate them.

**Host-internal.** For the host and the user only. Nothing here is exposed to the agent, and none of it should be.

```ts
import { metrics, detectCorrection, FakeCorrectionDetector } from "palmanas";
const r = metrics(root, "demo", { contradictions: [{ seed_id: "p12", seq: 40 }] });
r.stale_belief;           // { status, value, numerator, denominator, window_days, beliefs, stale: [{ belief, sources }] }
r.contradiction_ignored;  // ... items: [{ seed_id, seq, class: "adopted" | "ignored" | "pending", dream? }]
r.correction_recurrence;  // ... recurred, clean, pending, not_correction, invalid: [{ seq, rule }]
r.self_citation;          // ... per_session: [{ session, imagined, total, refs: [{ ref, cls }] }]
r.warnings;               // e.g. ["self_citation"]

await detectCorrection(writer, detector, { message: 41, corrected: 39 });   // appends one check: correction record, or skips
```

## Metrics

- **`metrics(root, ns, opts?)`** reads the namespace (fails closed like `readLog`) and computes; **`metricsOf(entries, opts?, alaya?)`** does the same on entries already read, with an optional projection of exactly those entries (checked by record count and by the citation of the last record (its position and payload digest); a projection of another log throws `RangeError`).
- **Now** is the `ts` of the last record, never the wall clock, so a given log always gives the same report.
- **Values** are per mille, rounded down. `status` is `ok`, `empty` (denominator 0, `value: null`) or `unavailable` (`contradiction_ignored` without a contradiction set, `value: null`, never a number).
- **Stale beliefs**: the projection's v1 self beliefs (`Alaya.selfBeliefs`; ruleset-0 self seeds are never in it). A belief is stale when none of its sources is live with `ts` at or after now minus `config.metrics.stale_window_days` (default 180).
- **Contradictions not adopted**: the caller passes the externally labeled set. For each item, the first live dream record after it whose `range` covers it decides: adopted when that dream has an `update` or `invalidate` of the seed that a switch made take effect (`Alaya.switchApplied`), otherwise not adopted. No such dream yet: pending. A change waiting for the user's confirmation counts as not adopted until a confirmation switch applies it: under ruleset 1 a batch whose ceiling is below `user` makes every contradicted user seed wait (spec section 5 step 4), so while those requests are open, or after the user denies them, `contradiction_ignored` reads higher than the dreams' own judgement. Read its `items` together with the open confirmation requests.
- **Correction recurrence**: every live `check: correction` record is judged by `checkCorrection` with the `config.correction_detectors` in effect at the record. Invalid records are listed with their rule and count for nothing; valid ones labelled `not_correction` or `unclear` are listed and count for nothing. Sessions start at their first live observation; `correctionRecurrence` sorts the rest into recurred, clean and pending.
- **Self-citation**: per session, the distinct `used_refs` of its live, unretracted perfumes. A citation that resolves `ok` with every line a live `model` observation, or a perfume whose realm is derived `imagined` at its own position (as replay derives it), is imagined; any other citation that resolves counts as other; one that does not resolve is left out. Sessions without any reported `used_refs` are not listed.
- **Warnings**: `metricWarnings` with `config.metrics.thresholds` of the config in effect now.
- **Liveness** is the reference write gate's definition (`derivePerfume`: an observation not retracted and not purged), so it agrees with the projection.

## Correction detector

- **`CorrectionDetector`**: `id` (`name@n`) and `detect({ message, corrected })`, each `{ seq, content }`: the typed user message and the earlier model message of the same session. Only `{ label, error_key? }` is read from its output, as data. `error_key` must match `^[a-z][a-z0-9_.-]{0,31}$` and be present exactly when `label` is `correction`; any other output writes nothing (`output.invalid`).
- **`detectCorrection(writer, detector, pair)`** calls the detector only when its `id` is in the `config.correction_detectors` in effect for the next record and the record would pass `checkCorrection`. Both are checked again after the call, because the log may have moved on while it ran. An unfinished purge refuses the call. A failed call writes nothing.
- **Logged once**: the result is one `check: correction` record. Replay and the metrics read that record and never call a detector. They take no detector argument at all.
- **`FakeCorrectionDetector`**: the deterministic offline stand-in for tests. It returns what its script returns and keeps every input it was given. No model-based detector ships here.
- **What it sees**: the model message is model output, which may have been steered by untrusted input it read. The detector can therefore only flip a label or choose an identifier-shaped `error_key`; it writes no free text.

## Not a validity claim

These are candidate definitions (spec 11.11). They cannot be called measurements before phase 3 validates them. Self-citation counts only the `used_refs` a caller reports, and a caller can under-report (spec 11.13).
