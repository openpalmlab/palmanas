// Host-side verifiers for promotion route A (spec/README.md section 5,
// "校验器"). A verifier is a model call of its own, separate from
// the dream: the relevance verifier judges a proposal against the user
// messages it quotes, the contradiction verifier judges a user seed's current
// content against the user messages said to contradict it. Neither ever sees
// raw untrusted text: the only log text it is given is typed user messages,
// and the proposal (written by a dream that read untrusted text) is passed as
// data. Its verdict is written as a `check` record and never re-run on replay.
//
// No verifier here calls a model: FakeVerifier is the deterministic stand-in
// tests use. The model verifiers are in backends/verifier.ts.
import type { Json } from "../jcs.js";
import type { LogEntry } from "../log/index.js";

export type RelevanceLabel = "relevant" | "not_relevant" | "unclear";
export type ContradictionLabel = "contradicts" | "consistent" | "unclear";
export const RELEVANCE_LABELS: readonly RelevanceLabel[] = ["relevant", "not_relevant", "unclear"];
export const CONTRADICTION_LABELS: readonly ContradictionLabel[] = ["contradicts", "consistent", "unclear"];

/** A typed user message as a verifier sees it: its seq and its content, nothing else. */
export interface VerifierMessage {
  seq: number;
  content: string;
}

/**
 * Host data for an `other` item (spec/README.md 11.15): the subject id its content names and the names the
 * `config.subjects` in effect registers for it. `id` is null and `names` empty when the content does not parse as a
 * JSON object with a string `subject`, or that id is neither registered nor `user`: an id the host does not know
 * came from the dream, so it is never passed on as host data. `user` has names only when the config lists it.
 */
export interface SubjectNames {
  id: string | null;
  names: string[];
}

/** Relevance: the proposal (as data: the dream wrote it) and the user messages it quotes; `subject` for an `other` proposal only. */
export interface RelevanceInput {
  proposal: Json;
  quotes: VerifierMessage[];
  subject?: SubjectNames;
}

/**
 * Contradiction: the target seed's current content and the user messages said to contradict it; never the dream's
 * new content. `subject` when the target is an `other` seed (user decision of 2026-11-30: the same host data as
 * relevance gets).
 */
export interface ContradictionInput {
  target_content: string;
  contradicts: VerifierMessage[];
  subject?: SubjectNames;
}

/** The subject host data for an `other` item's content, given the `config.subjects` in effect (see SubjectNames). */
export function subjectNames(content: string, subjects: readonly { id: string; names: readonly string[] }[]): SubjectNames {
  let id: unknown;
  try {
    const v = JSON.parse(content) as unknown;
    id = typeof v === "object" && v !== null && !Array.isArray(v) ? (v as { subject?: unknown }).subject : undefined;
  } catch {
    id = undefined;
  }
  if (typeof id !== "string") return { id: null, names: [] };
  const s = subjects.find((x) => x.id === id);
  if (s !== undefined) return { id, names: [...s.names] };
  return id === "user" ? { id, names: [] } : { id: null, names: [] };
}

export interface VerifierBackend {
  /** Verifier id with version (`name@n`), written as the check record's `verifier`. Must be in the config's `verifiers` and differ from the dream's model. */
  readonly id: string;
  /** Raw output; only a label (a string from RELEVANCE_LABELS, or `{ label }`) is read. */
  relevance(input: RelevanceInput): Promise<unknown>;
  /** Raw output; only a label (a string from CONTRADICTION_LABELS, or `{ label }`) is read. */
  contradiction(input: ContradictionInput): Promise<unknown>;
}

/** The label of a verifier's output, or undefined when it is not one of the allowed labels. */
export function readLabel<L extends string>(raw: unknown, allowed: readonly L[]): L | undefined {
  let v: unknown = raw;
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    // Read the one field as data; a getter that throws counts as no label.
    try {
      v = (raw as { label?: unknown }).label;
    } catch {
      return undefined;
    }
  }
  return typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as L) : undefined;
}

/**
 * The typed user messages for these seqs, or undefined when any of them is
 * not a live, unretracted observation on the user channel with input_mode
 * `typed`. This is what keeps untrusted text out of a verifier's input:
 * it is decided here, on the log, independently of the rules' verdict.
 */
export function typedUserMessages(entries: readonly LogEntry[], seqs: readonly number[]): VerifierMessage[] | undefined {
  const retracted = new Set<number>();
  for (const e of entries) if (e.kind === "live" && e.type === "retract") retracted.add(e.payload.target);
  const out: VerifierMessage[] = [];
  for (const s of seqs) {
    const e = Number.isInteger(s) ? entries[s] : undefined;
    if (e === undefined || e.kind !== "live" || e.type !== "observation" || retracted.has(s)) return undefined;
    const p = e.payload;
    if (p.channel !== "user" || p.input_mode !== "typed") return undefined;
    out.push({ seq: s, content: p.content });
  }
  return out;
}

/**
 * Deterministic verifier for tests: each script returns whatever the test
 * wants (a label, garbage, or throws to simulate a failed call). Every input it
 * was given is kept, so tests can assert what reached it. A script may act on
 * the host while it "thinks" (append a record, purge), to test interleavings.
 */
export class FakeVerifier implements VerifierBackend {
  readonly relevanceCalls: RelevanceInput[] = [];
  readonly contradictionCalls: ContradictionInput[] = [];

  constructor(
    readonly id: string,
    private readonly scripts: {
      relevance?: (input: RelevanceInput, call: number) => unknown;
      contradiction?: (input: ContradictionInput, call: number) => unknown;
    } = {},
  ) {}

  async relevance(input: RelevanceInput): Promise<unknown> {
    this.relevanceCalls.push(input);
    return this.scripts.relevance ? this.scripts.relevance(input, this.relevanceCalls.length) : "relevant";
  }

  async contradiction(input: ContradictionInput): Promise<unknown> {
    this.contradictionCalls.push(input);
    return this.scripts.contradiction ? this.scripts.contradiction(input, this.contradictionCalls.length) : "contradicts";
  }
}
