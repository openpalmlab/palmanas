// The injectable dream backend. A backend sees a read range of
// the log and the base seeds, and returns raw proposals. Its output is
// untrusted: the runner keeps only the proposal fields it knows, assigns every
// id itself and judges every change with the projection's rules. No backend
// here calls a model; FakeDreamBackend is the deterministic stand-in tests use.
import type { Seed } from "../alaya/index.js";
import type { Subject } from "../belief/index.js";
import type { Json } from "../jcs.js";
import type { RecordType } from "../log/index.js";

/** One record of the read range as the backend sees it. A tombstone has no payload. */
export interface DreamInputRecord {
  seq: number;
  type: RecordType;
  ts: string;
  /** The record's citation (spec section 2): what a habit/0 proposal lists in `sources`, one per occurrence. */
  ref: string;
  purged: boolean;
  payload?: Json;
}

/** Everything a backend is given: nothing else the host holds reaches it. */
export interface DreamInput {
  ns: string;
  range: { from_seq: number; to_seq: number };
  records: DreamInputRecord[];
  seeds: Seed[];
  /**
   * The registered subjects (`config.subjects`, spec section 11.2) in effect for the dream record: the ids an other
   * proposal may use besides `user`. The runner always sets it; an input built elsewhere may leave it out.
   */
  subjects?: Subject[];
}

export interface DreamBackend {
  /** Model id with version (`name@n`), logged as the dream record's `model`. */
  readonly model: string;
  /** Raw output; the runner reads only `{ proposals: [...] }` from it (see proposal.ts). */
  propose(input: DreamInput): Promise<unknown>;
}

/**
 * Deterministic backend for tests: `script` returns whatever the test wants,
 * malicious output included, or throws to simulate a failed model call. Every
 * input it was given is kept in `calls`; a script may also act on the host
 * while it "thinks" (for example append an online record, to test optimistic concurrency).
 */
export class FakeDreamBackend implements DreamBackend {
  readonly calls: DreamInput[] = [];

  constructor(
    readonly model: string,
    private readonly script: (input: DreamInput, call: number) => unknown,
  ) {}

  async propose(input: DreamInput): Promise<unknown> {
    this.calls.push(input);
    return this.script(input, this.calls.length);
  }
}
