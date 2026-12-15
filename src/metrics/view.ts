// What the metrics and the correction detector read off a log, beyond the
// projection: liveness of observations and perfumes, each perfume's derived
// realm at its own position, the config in effect, and the citation of every
// line. Liveness uses the reference write gate (derivePerfume rejects exactly
// a cite that is not a live, unretracted, unpurged observation), as the
// projection does, so there is one definition of it. Never reads the clock.
import { citeEntries } from "../log/index.js";
import type { LogEntry } from "../log/index.js";
import { checkRetractTarget, derivePerfume, effectiveConfig } from "../rules.js";
import type { Config, ConfigRecord, Observation, ObsSet, Realm, Trust } from "../rules.js";

const TRUSTS = new Set<string>(["user", "tool", "file", "web", "model"]);

export interface LogView {
  ns: string;
  entries: readonly LogEntry[];
  configs: ConfigRecord[];
  /** Observations and retractions as they stand after the last record. */
  obsSet: ObsSet;
  /** Valid retraction targets (observations and perfumes), after the last record. */
  retracted: ReadonlySet<number>;
  /** Derived realm of each live perfume, at its own seq (as the projection derives it); absent when its cites were not live then. */
  perfumeRealm: ReadonlyMap<number, Realm>;
  /** Citation of each record's line. */
  refs: string[];
}

/** Build the view of a namespace's entries (seq order from 0). */
export function logView(entries: readonly LogEntry[]): LogView {
  const ns = entries[0]?.header.ns ?? "";
  const observations: Record<string, Observation> = {};
  const retracted = new Set<number>();
  const purged = new Set<number>();
  const obsSet: ObsSet = { observations, retracted, purged };
  const configs: ConfigRecord[] = [];
  const perfumeRealm = new Map<number, Realm>();
  const refs: string[] = [];
  for (const e of entries) {
    refs.push(citeEntries(ns, [e]));
    if (e.kind === "tombstone") {
      if (e.type === "observation") purged.add(e.seq);
      continue;
    }
    switch (e.type) {
      case "observation":
        observations[String(e.seq)] = e.payload as unknown as Observation;
        break;
      case "config":
        configs.push({ seq: e.seq, payload: e.payload as unknown as Config });
        break;
      case "retract":
        if (checkRetractTarget(entries, e.payload.target, e.seq) === "ok") retracted.add(e.payload.target);
        break;
      case "perfume": {
        // Derived with the observations and retractions before it, as replay derives it.
        const input = e.payload.input;
        const ceiling = e.payload.activity.ceiling;
        const n = derivePerfume(obsSet, typeof input.content === "string" ? input.content : "", [...new Set(input.cites)], TRUSTS.has(ceiling) ? (ceiling as Trust) : "model");
        if (!("error" in n)) perfumeRealm.set(e.seq, n.realm);
        break;
      }
      default:
        break;
    }
  }
  return { ns, entries, configs, obsSet, retracted, perfumeRealm, refs };
}

/** A live, unretracted, unpurged observation (the reference write gate's definition). */
export function obsLive(v: LogView, seq: number): boolean {
  return !("error" in derivePerfume(v.obsSet, "", [seq], "model"));
}

/** The observation at seq, if it is one and not purged. */
export function observationAt(v: LogView, seq: number): Observation | undefined {
  return Number.isInteger(seq) ? v.obsSet.observations[String(seq)] : undefined;
}

/** The config in effect for a record at seq (the latest config before it). */
export function configAt(v: LogView, seq: number): Config {
  return effectiveConfig(v.configs, seq);
}
