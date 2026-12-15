// The host-side correction detector (spec/README.md section 11.10): whether a
// typed user message corrects an earlier model message of the same session.
// Its result is written once as a `check: correction` record; replay and the
// metrics read that record and never call the detector again. A detector that
// is not in the `config.correction_detectors` in effect is never called, and
// neither is one whose record would fail `checkCorrection`.
//
// No detector here calls a model: FakeCorrectionDetector is the deterministic
// stand-in tests use. A real detector implements CorrectionDetector.
import type { CheckPayload, LiveEntry, LogWriter } from "../log/index.js";
import { checkCorrection } from "../rules-v1.js";
import type { CorrectionRecord } from "../rules-v1.js";
import { configAt, logView, observationAt, obsLive } from "./view.js";
import type { LogView } from "./view.js";

export type CorrectionLabel = "correction" | "not_correction" | "unclear";
export const CORRECTION_LABELS: readonly CorrectionLabel[] = ["correction", "not_correction", "unclear"];
/** `error_key`: the detector's identifier of the corrected error, never free text. */
export const ERROR_KEY = /^[a-z][a-z0-9_.-]{0,31}$/;

/** One message as the detector sees it: its seq and content. */
export interface CorrectionMessage {
  seq: number;
  content: string;
}

export interface CorrectionInput {
  /** The typed user message that may correct. */
  message: CorrectionMessage;
  /** The earlier model message of the same session it may correct. */
  corrected: CorrectionMessage;
}

export interface CorrectionDetector {
  /** Detector id with version (`name@n`), written as the record's `detector`. Must be in the config's `correction_detectors`. */
  readonly id: string;
  /** Raw output; only `{ label, error_key? }` is read, as data. */
  detect(input: CorrectionInput): Promise<unknown>;
}

/** Why no record was written; the detector was called only for `output.invalid` and `detector.failed`. */
export type CorrectionSkip =
  | "correction.detector" // not in the config's correction_detectors: not called
  | "correction.message" // the record would fail checkCorrection: not called
  | "correction.corrected"
  | "purge.pending" // an unfinished purge refuses every write: not called
  | "output.invalid" // no allowed label, or error_key missing, malformed or where it does not belong
  | "detector.failed"; // the call threw or rejected

export type CorrectionResult = { written: true; entry: LiveEntry; label: CorrectionLabel; error_key?: string } | { written: false; skip: CorrectionSkip };

/** The label and error_key of a detector's output, or undefined when it breaks the record's rules. */
export function readCorrection(raw: unknown): { label: CorrectionLabel; error_key?: string } | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  let label: unknown;
  let key: unknown;
  // Read the two fields as data; a getter that throws counts as no output.
  try {
    label = (raw as { label?: unknown }).label;
    key = (raw as { error_key?: unknown }).error_key;
  } catch {
    return undefined;
  }
  if (typeof label !== "string" || !(CORRECTION_LABELS as readonly string[]).includes(label)) return undefined;
  if (label === "correction") return typeof key === "string" && ERROR_KEY.test(key) ? { label, error_key: key } : undefined;
  return key === undefined ? { label: label as CorrectionLabel } : undefined;
}

/** First failing rule for a record of this detector written next, or ok. */
function precheck(v: LogView, detector: string, message: number, corrected: number): string {
  const seq = v.entries.length;
  const allowed = configAt(v, seq).correction_detectors ?? [];
  const r: CorrectionRecord = { message, corrected, detector, label: "unclear" };
  return checkCorrection(seq, r, allowed, (s) => {
    const o = observationAt(v, s);
    return o === undefined ? undefined : { channel: o.channel, ...(o.input_mode === undefined ? {} : { input_mode: o.input_mode }), session: o.session, live: obsLive(v, s) };
  });
}

/**
 * Run a correction detector on (message, corrected) and append its result as a `check: correction` record.
 * Checked before the call and again before the write (the log may have moved on while it ran): the detector
 * must be in the `config.correction_detectors` in effect, and the record must pass `checkCorrection`.
 */
export async function detectCorrection(writer: LogWriter, detector: CorrectionDetector, pair: { message: number; corrected: number }): Promise<CorrectionResult> {
  const id = detector.id;
  const before = writer.pendingPurge === null ? precheck(logView(writer.log()), id, pair.message, pair.corrected) : "purge.pending";
  if (before !== "ok") return { written: false, skip: before as CorrectionSkip };
  const v = logView(writer.log());
  const text = (s: number): CorrectionMessage => ({ seq: s, content: observationAt(v, s)?.content ?? "" });
  let raw: unknown;
  try {
    raw = await detector.detect({ message: text(pair.message), corrected: text(pair.corrected) });
  } catch {
    return { written: false, skip: "detector.failed" };
  }
  const out = readCorrection(raw);
  if (out === undefined) return { written: false, skip: "output.invalid" };
  const after = writer.pendingPurge === null ? precheck(logView(writer.log()), id, pair.message, pair.corrected) : "purge.pending";
  if (after !== "ok") return { written: false, skip: after as CorrectionSkip };
  const payload = { check: "correction", message: pair.message, corrected: pair.corrected, detector: id, label: out.label, ...(out.error_key === undefined ? {} : { error_key: out.error_key }) };
  // The log layer's TypeScript check type predates spec v1; the writer's schema check accepts check: correction.
  const entry = writer.appendCheck(payload as unknown as CheckPayload);
  return { written: true, entry, ...out };
}

/**
 * Deterministic detector for tests: the script returns whatever the test wants (an output, garbage, or throws).
 * Every input it was given is kept, so tests can assert whether and with what it was called.
 */
export class FakeCorrectionDetector implements CorrectionDetector {
  readonly calls: CorrectionInput[] = [];

  constructor(
    readonly id: string,
    private readonly script: (input: CorrectionInput, call: number) => unknown = () => ({ label: "unclear" }),
  ) {}

  async detect(input: CorrectionInput): Promise<unknown> {
    this.calls.push(input);
    return this.script(input, this.calls.length);
  }
}
