// The fixed tune / holdout split (50 / 450). Tune parameters on `tune` only; report scores on `holdout` only.
// The split is a function of the sorted question ids and the seed alone, so it does not depend on file order, and
// the committed split.json (ids only) is checked against it.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const SPLIT_SEED = 20261208;
export const TUNE_SIZE = 50;
export const SPLIT_PATH = fileURLToPath(new URL("./split.json", import.meta.url));

export interface Split {
  dataset: string;
  seed: number;
  tune: string[];
  holdout: string[];
}

/** mulberry32: a small deterministic PRNG, uniform in [0, 1). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Seeded Fisher-Yates over the ids sorted by code unit; the first `tuneSize` are tune, the rest holdout (each sorted). */
export function splitIds(ids: readonly string[], seed = SPLIT_SEED, tuneSize = TUNE_SIZE): { tune: string[]; holdout: string[] } {
  const xs = [...new Set(ids)].sort();
  if (xs.length !== ids.length) throw new Error("duplicate question ids");
  if (tuneSize > xs.length) throw new Error("tune set larger than the question set");
  const rnd = mulberry32(seed);
  for (let i = xs.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [xs[i], xs[j]] = [xs[j] as string, xs[i] as string];
  }
  return { tune: xs.slice(0, tuneSize).sort(), holdout: xs.slice(tuneSize).sort() };
}

export function readSplit(path = SPLIT_PATH): Split {
  return JSON.parse(readFileSync(path, "utf8")) as Split;
}

export function renderSplit(dataset: string, ids: readonly string[]): string {
  const s: Split = { dataset, seed: SPLIT_SEED, ...splitIds(ids) };
  return `${JSON.stringify(s, null, 2)}\n`;
}
