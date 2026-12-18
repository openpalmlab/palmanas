// The purge closure check as it was when every purge chain ran its own lineage replay: kept unchanged, comment and
// all, as the oracle for the differential test of src/rules.ts (test/rules-cascade-shared.test.ts). Do not edit it to
// follow later rule changes; a deliberate change to the rules must also change this file and say why.
import type { Json } from "../../../src/jcs.js";
import { deriveNature, derivePerfume, perfumeTakesEffect, PURGEABLE } from "../../../src/rules.js";
import type { Config, ConfigRecord, LogEntry, Nature, Observation, ObsSet, Trust } from "../../../src/rules.js";

type Obj = Record<string, Json>;
const nums = (v: Json | undefined): number[] => (Array.isArray(v) ? v.map(Number) : []);
const objs = (v: Json | undefined): Obj[] => (Array.isArray(v) ? (v as Obj[]) : []);

interface Lineage {
  v: number;
  content: string | undefined;
  sources: Set<number> | undefined;
  kind: string | undefined;
  nature: Nature | undefined;
  active: boolean;
  /** Set for one seed (unknown state); every seed is also opaque once it predates a switch of a purged dream. */
  opaque: boolean;
  /** Seq of the record at which this entry entered the replay. */
  entered: number;
  producers: Set<number>;
  /** Ambiguous perfumes since the seed's version was last fixed that may have reinforced it. */
  amb: Set<number>;
  /** Of those, the ones not yet named as unverifiable (each is named once, by the first record that needed it). */
  pending: number[];
  /**
   * When the seed entered the projection: its creating perfume's seq, or for a dream create the applying switch's
   * seq plus a fraction for the change's position in the dream's changes; -Infinity when unknown.
   */
  born: number;
}

/** A live perfume the replay cannot attribute: it reinforced one of `cands`, or (when `mayCreate`) created an unreferenced p<k>. */
interface Ambiguous {
  cands: Set<string>;
  mayCreate: boolean;
}

/** What the payload-free closure check finds: proven offenders, and records whose closure it cannot decide. */
export interface CascadeCheck {
  offenders: number[];
  unverifiable: number[];
}

type LineageState = Pick<Lineage, "content" | "sources" | "kind" | "nature" | "active">;

const sameNature = (a: Nature | undefined, b: Nature) => a !== undefined && a.trust === b.trust && a.realm === b.realm && a.status === b.status;

/**
 * Live records that break closure of S0 = targets ∪ stored cascade, on the log
 * as it is after the purge (records in S0 are tombstones). A payload-free
 * replay of seed lineage, in log order (spec/README.md section 6):
 * - a live perfume creates or reinforces a seed only under every condition of
 *   section 4, judged with what the log says at that point: suggested_kind
 *   naming, importance at or above the threshold of the config then in force,
 *   cites that are observations not retracted before it; reinforcement also
 *   needs an active naming seed with the same content, the same derived
 *   nature and sources that include the cites;
 * - a seed id p<k> named by a live trace, non-rejected dream change or
 *   rollback proves perfume k created a seed;
 * - a retract deactivates, from its position on, the seeds that rest on the
 *   retracted observation, and the seed a retracted perfume created;
 * - a switch applying a live dream change and a rollback record what they
 *   replaced, so a rollback of either restores it; a switch applying a purged
 *   dream record makes every seed opaque (it keeps its last known state), and
 *   a rollback of it leaves a seed no live switch or rollback changed since
 *   as it is (the host rolls back only an unchanged seed, so its state is the
 *   one before the switch); any other rollback with nothing recorded, which
 *   an honest host does not write, makes the seeds it restores opaque with
 *   unknown state (they fit any perfume). After a rollback the host's
 *   retraction rules still hold: a seed resting on a retracted observation,
 *   or created by a retracted perfume, stays inactive;
 * - a live change a switch lists as applied is void (takes no effect) when
 *   any of its evidence was retracted before the switch;
 * - a perfume that fits several seeds reinforces the one that entered the
 *   projection first (section 4). A perfume after an opaque seed, not proven
 *   to have created p<k>, is ambiguous when an opaque naming seed it could
 *   match (one whose last known state it fits, or one whose state is unknown)
 *   entered the projection before the earliest certain match, or there is no
 *   certain match. Its candidates are those opaque seeds and that certain
 *   match (with no certain match it may instead have created an unreferenced
 *   p<k>). The replay does not guess: the perfume is neither a producer nor a
 *   source of taint, and each candidate counts it as a possible version;
 * - a version used by a live trace or dream base_version is checked against
 *   the seed's certain versions v and its possible versions a: at most v is
 *   explained; above v + a only a purged record can have produced it, so the
 *   seed is tainted; in between the record is unverifiable, and so are the
 *   ambiguous perfumes counted in a. A record whose seeds in between need
 *   more versions in total than the distinct ambiguous perfumes they count
 *   (each explains one version of one seed) misses in every attribution: it
 *   is an offender, and those perfumes stay unverifiable. Its total work is
 *   capped at 8 × the log length; a record that would exceed the cap stays
 *   unverifiable;
 * - a switch applying a change at base_version b fixes the version (the host
 *   applies it only at that version): b = v proves none of the counted
 *   perfumes reinforced the seed, which leaves their candidates (an ambiguous
 *   perfume left with one candidate and no create option reinforced that
 *   one); otherwise b is checked as above. The seed is then at b + 1 with no
 *   possible versions;
 * - a seed is also tainted by host-assigned id: p<k> for a purged perfume k,
 *   b<n>.<change_id> for a change a switch applied from the purged n-th dream
 *   record.
 * Offenders are live records with a cause edge into S0, live traces and
 * non-rejected dream changes on tainted seeds, certain live producers of
 * tainted seeds, and ambiguous perfumes whose candidates are all tainted with
 * no create option. An ambiguous perfume with some tainted candidates is
 * unverifiable. Unverifiable records exclude offenders. Linear in the log
 * times the number of seeds a perfume is compared with.
 */
export function cascadeCheckBefore(log: readonly LogEntry[], targets: readonly number[], stored: readonly number[]): CascadeCheck {
  const s0 = new Set([...targets, ...stored]);
  const ordered = [...log].sort((a, b) => a.seq - b.seq);
  const bySeq = new Map(ordered.map((e) => [e.seq, e]));
  const batchOf = new Map(ordered.filter((e) => e.type === "dream").map((e, i) => [e.seq, `b${i + 1}`]));
  const live = ordered.filter((e) => !e.tombstone);
  const configs: ConfigRecord[] = live.filter((e) => e.type === "config").map((e) => ({ seq: e.seq, payload: e.payload as unknown as Config }));
  // Seed ids named by live records: p<k> named here proves perfume k created a seed.
  const named = new Set<string>();
  for (const e of live) {
    if (e.type === "trace") for (const it of objs(e.payload.items)) named.add(String(it.seed_id));
    if (e.type === "dream") for (const c of objs(e.payload.changes)) if (c.verdict !== "rejected") named.add(String(c.seed_id));
    if (e.type === "switch" && e.payload.op === "rollback") for (const x of Array.isArray(e.payload.applied) ? e.payload.applied : []) named.add(String(x));
  }
  const obs: ObsSet = {
    observations: Object.fromEntries(live.filter((e) => e.type === "observation").map((e) => [String(e.seq), e.payload as unknown as Observation])),
    retracted: new Set<number>(), // grows in log order
    purged: new Set(ordered.filter((e) => e.type === "observation" && e.tombstone).map((e) => e.seq)),
  };
  const retracted = obs.retracted as Set<number>;
  const seeds = new Map<string, Lineage>();
  const tainted = new Set<string>();
  const snapshots = new Map<string, LineageState | undefined>(); // `${switchSeq}:${seedId}` -> state before
  const newSeed = (over: Partial<Lineage>): Lineage => ({
    v: 1, content: undefined, sources: undefined, kind: undefined, nature: undefined,
    active: true, opaque: false, entered: current, producers: new Set(), amb: new Set(), pending: [], born: Number.NEGATIVE_INFINITY, ...over,
  });
  const purgedSwitches = new Set<number>(); // live switches that applied a purged dream record
  let lastPurgedSwitch = Number.NEGATIVE_INFINITY; // every seed that entered before it is opaque
  let current = Number.NEGATIVE_INFINITY; // seq of the record being replayed
  const isOpaque = (sd: Lineage) => sd.opaque || sd.entered < lastPurgedSwitch;
  const touched = new Map<string, number>(); // seed -> seq of the last live switch or rollback that changed it
  const stateOf = (sd: Lineage): LineageState => ({ content: sd.content, sources: sd.sources, kind: sd.kind, nature: sd.nature, active: sd.active });
  const ambiguous = new Map<number, Ambiguous>();
  const unverifiable = new Set<number>();
  const settle = (sd: Lineage) => {
    sd.amb = new Set();
    sd.pending = [];
  };
  const missing = new Set<number>(); // records missing from the cascade in every attribution
  let budget = 8 * log.length; // total union work the pigeonhole check may spend
  /** The seed versions record `at` uses: each explained, tainted, or open; open ones decide the record. */
  const check = (uses: readonly (readonly [string, number])[], at: number) => {
    const need = new Map<Lineage, number>(); // open seed -> versions above its certain ones
    for (const [x, version] of uses) {
      const sd = seeds.get(x);
      if (!sd || version > sd.v + sd.amb.size) tainted.add(x);
      else if (version > sd.v) need.set(sd, Math.max(need.get(sd) ?? 0, version - sd.v));
    }
    if (need.size === 0) return;
    // Pigeonhole over this record's seeds: each ambiguous perfume explains one version of one seed. Only possible
    // when the record needs more than any one seed's perfumes; the union costs the sum of their sizes, charged to
    // a budget linear in the log, so the whole check stays linear.
    const total = [...need.values()].reduce((a, b) => a + b, 0);
    let short = false;
    // A reduce, not Math.max(...): a trace or dream record may use any number of seeds.
    if (need.size > 1 && total > [...need.keys()].reduce((m, sd) => (sd.amb.size > m ? sd.amb.size : m), Number.NEGATIVE_INFINITY)) {
      const cost = [...need.keys()].reduce((a, sd) => a + sd.amb.size, 0);
      if (cost <= budget) {
        budget -= cost;
        const union = new Set<number>();
        for (const sd of need.keys()) for (const q of sd.amb) union.add(q);
        short = union.size < total;
      }
    }
    if (short) missing.add(at);
    else unverifiable.add(at);
    // The ambiguous perfumes so far could explain these versions; which of them did cannot be told.
    for (const sd of need.keys()) {
      for (const q of sd.pending) if (sd.amb.has(q)) unverifiable.add(q);
      sd.pending = [];
    }
  };
  /** b = v at a switch: none of x's ambiguous perfumes reinforced x. */
  const exclude = (x: string, sd: Lineage) => {
    for (const q of sd.amb) {
      const a = ambiguous.get(q);
      if (!a) continue;
      a.cands.delete(x);
      if (a.mayCreate || a.cands.size !== 1) continue;
      const [y] = [...a.cands];
      const target = y === undefined ? undefined : seeds.get(y);
      ambiguous.delete(q);
      if (!target) continue;
      target.v += 1;
      target.producers.add(q);
      target.amb.delete(q);
    }
    settle(sd);
  };
  for (const e of ordered) {
    const p = e.payload;
    current = e.seq;
    if (e.type === "retract" && !e.tombstone) {
      const t = Number(p.target);
      retracted.add(t);
      for (const sd of seeds.values()) if (sd.sources?.has(t)) sd.active = false;
      const created = seeds.get(`p${t}`);
      if (created) created.active = false;
    } else if (e.type === "perfume") {
      if (e.tombstone) {
        tainted.add(`p${e.seq}`);
        continue;
      }
      const input = p.input as Obj;
      const importance = (p.computed as Obj | undefined)?.importance;
      if (input.suggested_kind !== "naming" || typeof importance !== "number" || !perfumeTakesEffect(configs, e.seq, importance)) continue;
      const content = String(input.content);
      const cites = nums(input.cites);
      const id = `p${e.seq}`;
      const nature = derivePerfume(obs, content, cites, ((p.activity as Obj | undefined)?.ceiling ?? "model") as Trust);
      if ("error" in nature) {
        // A tombstoned cite leaves the effect unknown; a cite retracted before it means no effect.
        if (named.has(id)) seeds.set(id, newSeed({ opaque: true, kind: "naming", producers: new Set([e.seq]), born: e.seq }));
        continue;
      }
      if (named.has(id)) {
        seeds.set(id, newSeed({ content, sources: new Set(cites), kind: "naming", nature, producers: new Set([e.seq]), born: e.seq }));
        continue;
      }
      const fits = (sd: Lineage) =>
        sd.active && sd.kind === "naming" && sd.content === content && sameNature(sd.nature, nature) && cites.every((c) => sd.sources?.has(c));
      // Several fitting seeds: the one that entered the projection first is reinforced (section 4).
      const certain = [...seeds.values()].filter((sd) => !isOpaque(sd) && fits(sd)).sort((a, b) => a.born - b.born)[0];
      // An opaque seed a live record still references was not changed by the purged record (a complete purge
      // removes every producer and citer of a seed it affects), so its last known state still holds: only a
      // perfume that fits that state can have reinforced it. Opaque seeds whose state is unknown fit anything.
      const known = (sd: Lineage) => sd.content !== undefined && sd.nature !== undefined && sd.sources !== undefined;
      // Only an opaque seed that entered the projection before the earliest certain match can take precedence.
      const opaqueFits = [...seeds.values()].filter(
        (sd) =>
          isOpaque(sd) &&
          sd.active &&
          (sd.kind === "naming" || sd.kind === undefined) &&
          (known(sd) ? fits(sd) : true) &&
          sd.born < (certain?.born ?? Number.POSITIVE_INFINITY),
      );
      if (opaqueFits.length > 0) {
        // Ambiguous: an earlier opaque seed may still fit, or may have changed so that the certain match (or,
        // with none, a new p<k>) took the perfume. The replay records the candidates and does not guess.
        const fitting = new Set<Lineage>(opaqueFits);
        if (certain) fitting.add(certain);
        const cands = new Set([...seeds].filter(([, sd]) => fitting.has(sd)).map(([x]) => x));
        ambiguous.set(e.seq, { cands, mayCreate: certain === undefined });
        for (const sd of fitting) {
          sd.amb.add(e.seq);
          sd.pending.push(e.seq);
        }
      } else if (certain) {
        certain.v += 1;
        certain.producers.add(e.seq);
      } else {
        seeds.set(id, newSeed({ content, sources: new Set(cites), kind: "naming", nature, producers: new Set([e.seq]), born: e.seq }));
      }
    } else if (e.type === "trace" && !e.tombstone) {
      check(objs(p.items).map((it) => [String(it.seed_id), Number(it.version)] as const), e.seq);
    } else if (e.type === "dream" && !e.tombstone) {
      const based = objs(p.changes).filter((c) => c.verdict !== "rejected" && c.base_version !== null && c.base_version !== undefined);
      check(based.map((c) => [String(c.seed_id), Number(c.base_version)] as const), e.seq);
    } else if (e.type === "switch" && !e.tombstone && p.op === "switch") {
      const d = Number(p.target);
      const applied = Array.isArray(p.applied) ? p.applied.map(String) : [];
      const dream = bySeq.get(d);
      if (!dream || dream.tombstone) {
        for (const cid of applied) tainted.add(`${batchOf.get(d) ?? ""}.${cid}`);
        // No snapshot: a rollback of this switch finds a seed unchanged since, so its current state is the one before.
        purgedSwitches.add(e.seq);
        lastPurgedSwitch = e.seq; // every seed existing now becomes opaque, in O(1)
        continue;
      }
      const batchCeiling = (dream.payload.ceiling ?? "model") as Trust;
      const changes = objs(dream.payload.changes);
      // Changes take effect in the dream's changes order, whatever the order of `applied` (section 4).
      for (const [i, c] of changes.entries()) {
        if (!applied.includes(String(c.change_id))) continue;
        const x = String(c.seed_id);
        const evidence = nums(c.evidence);
        // Evidence retracted before the switch: the change is void (`evidence.invalid`); the seed stays as it was.
        if (evidence.some((s) => retracted.has(s))) continue;
        const before = seeds.get(x);
        snapshots.set(`${e.seq}:${x}`, before ? stateOf(before) : undefined);
        touched.set(x, e.seq);
        const kind = typeof c.kind === "string" ? c.kind : before?.kind;
        const content = typeof c.content === "string" ? c.content : undefined;
        const nature =
          kind === "naming" && content !== undefined && evidence.every((s) => obs.observations[String(s)] !== undefined && !retracted.has(s))
            ? deriveNature(obs, content, evidence, batchCeiling)
            : undefined;
        if (c.op === "create") {
          const born = e.seq + i / (changes.length + 1);
          seeds.set(x, newSeed({ content, sources: new Set(evidence), kind: kind ?? "naming", nature, producers: new Set([d]), born }));
          continue;
        }
        let sd = before;
        if (!sd) {
          sd = newSeed({ v: 0, opaque: true });
          seeds.set(x, sd);
        }
        const base = Number(c.base_version);
        if (base === sd.v) exclude(x, sd);
        else {
          check([[x, base]], d);
          settle(sd);
        }
        sd.v = base + 1;
        if (c.op === "update") Object.assign(sd, { content, sources: new Set(evidence), nature });
        if (c.op === "invalidate") sd.active = false;
        sd.producers.add(d);
      }
    } else if (e.type === "switch" && !e.tombstone && p.op === "rollback") {
      const target = Number(p.target);
      for (const x of Array.isArray(p.applied) ? p.applied.map(String) : []) {
        const sd = seeds.get(x);
        if (!sd) continue;
        sd.v += 1;
        const key = `${target}:${x}`;
        const replaced = stateOf(sd); // a rollback of this rollback restores it
        if (snapshots.has(key)) {
          const prev = snapshots.get(key);
          if (prev === undefined) sd.active = false; // rolling back a create
          else Object.assign(sd, prev);
        } else if (!(purgedSwitches.has(target) && (touched.get(x) ?? -1) < target)) {
          // Nothing recorded and not provably unchanged (an honest host lists only seeds the target changed): the
          // restored state is unknown, so the seed fits any perfume rather than its stale content.
          Object.assign(sd, { opaque: true, content: undefined, sources: undefined, nature: undefined });
        }
        // The host's retraction rules hold after a rollback too (spec sections 4 and 7): a restored seed resting on a retracted
        // observation, or created by a retracted perfume, stays inactive.
        const creator = /^p(\d+)$/.exec(x);
        if ([...(sd.sources ?? [])].some((s) => retracted.has(s)) || (creator && retracted.has(Number(creator[1])))) sd.active = false;
        touched.set(x, e.seq);
        snapshots.set(`${e.seq}:${x}`, replaced);
      }
    }
  }
  const producerOfTainted = new Set([...tainted].flatMap((x) => [...(seeds.get(x)?.producers ?? [])]));
  for (const [q, a] of ambiguous) {
    const hit = [...a.cands].filter((x) => tainted.has(x)).length;
    if (hit === 0) continue;
    // It reinforced one of its candidates: certainly a producer of a tainted seed only if all are tainted.
    if (!a.mayCreate && hit === a.cands.size) producerOfTainted.add(q);
    else unverifiable.add(q);
  }
  const purgedBatches = new Set([...s0].map((q) => batchOf.get(q)).filter((b): b is string => b !== undefined));
  const out: number[] = [];
  for (const e of log) {
    if (s0.has(e.seq) || e.tombstone || !PURGEABLE.has(e.type)) continue;
    const p = e.payload;
    let hit = producerOfTainted.has(e.seq) || missing.has(e.seq);
    if (e.type === "perfume") hit ||= nums((p.input as Obj | undefined)?.cites).some((x) => s0.has(x));
    if (e.type === "trace") hit ||= objs(p.items).some((it) => tainted.has(String(it.seed_id)));
    if (e.type === "dream") {
      hit ||= objs(p.changes).some(
        (c) =>
          c.verdict !== "rejected" &&
          (nums(c.evidence).some((x) => s0.has(x)) ||
            nums(c.quotes).some((x) => s0.has(x)) ||
            nums(c.contradicts).some((x) => s0.has(x)) ||
            (c.relevance !== undefined && s0.has(Number(c.relevance))) ||
            (c.contradiction !== undefined && s0.has(Number(c.contradiction))) ||
            tainted.has(String(c.seed_id))),
      );
    }
    if (e.type === "check") {
      hit ||=
        purgedBatches.has(String(p.batch_id)) ||
        nums(p.quotes).some((x) => s0.has(x)) ||
        (p.dream !== undefined && s0.has(Number(p.dream))) ||
        (p.request !== undefined && s0.has(Number(p.request))) ||
        (p.reply !== undefined && s0.has(Number(p.reply))) ||
        // a correction check (spec section 11.10) rests on the user message and the model message it names
        (p.message !== undefined && s0.has(Number(p.message))) ||
        (p.corrected !== undefined && s0.has(Number(p.corrected)));
    }
    if (hit) out.push(e.seq);
  }
  const offenders = out.sort((a, b) => a - b);
  const proven = new Set(offenders);
  return { offenders, unverifiable: [...unverifiable].filter((q) => !proven.has(q) && !s0.has(q)).sort((a, b) => a - b) };
}
