// Text helpers for the activation-condition language (spec/README.md section 3).
// Nothing here builds a regular expression from input; matching is done with
// fixed loops so that its cost is bounded by the lengths involved.
import foldData from "./fold-15.0.json" with { type: "json" };

/** Query text beyond this many code points is not matched (spec section 3). */
export const MAX_QUERY_CODE_POINTS = 8192;

/**
 * Upper bound on UTF-16 code units of the matching form per input code point.
 * Measured over every code point: NFD followed by the NFKC_CF mapping yields at
 * most 18 units (U+FDFA), and NFC never lengthens; 36 leaves headroom for
 * runtimes whose NFD knows code points assigned after Unicode 15.0.
 * test/conditions-bounds.test.ts re-measures it over every code point.
 */
export const MAX_EXPANSION = 36;

/** NFKC_Casefold (Unicode 15.0) of every code point that is not default-ignorable and maps to something else. */
const NFKC_CF: ReadonlyMap<number, string> = new Map(
  foldData.map.map(([cp, to]) => [cp as number, String.fromCodePoint(...(to as number[]))]),
);
const IGNORABLE: readonly (readonly [number, number])[] = foldData.ignorable.map(([lo, hi]) => [lo as number, hi as number] as const);

/** Default_Ignorable_Code_Point (Unicode 15.0), by binary search over the generated ranges. */
export function isDefaultIgnorable(cp: number): boolean {
  let lo = 0;
  let hi = IGNORABLE.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = IGNORABLE[mid] as readonly [number, number];
    if (cp < r[0]) hi = mid - 1;
    else if (cp > r[1]) lo = mid + 1;
    else return true;
  }
  return false;
}

/**
 * Map every code point through NFKC_Casefold (Unicode 15.0, DerivedNormalizationProps
 * NFKC_CF): default ignorables are dropped, other code points take their
 * generated mapping or stay as they are. Per code point, so its cost is linear
 * in the input.
 */
export function mapNfkcCasefold(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) {
      out += c >= 0x41 && c <= 0x5a ? String.fromCharCode(c + 0x20) : s[i];
      continue;
    }
    const cp = s.codePointAt(i) as number;
    if (cp > 0xffff) i++;
    if (isDefaultIgnorable(cp)) continue;
    out += NFKC_CF.get(cp) ?? String.fromCodePoint(cp);
  }
  return out;
}

/** True if the string has an unpaired UTF-16 surrogate. */
export function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (d < 0xdc00 || d > 0xdfff) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** Code-point length of a string without lone surrogates. */
export function codePointLength(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) i++;
    n++;
  }
  return n;
}

/** The first `max` code points of `s` (a string without lone surrogates). */
export function truncateCodePoints(s: string, max: number): string {
  let n = 0;
  let i = 0;
  while (i < s.length && n < max) {
    const c = s.charCodeAt(i);
    i += c >= 0xd800 && c <= 0xdbff ? 2 : 1;
    n++;
  }
  return s.slice(0, i);
}

const REPLACEMENT = String.fromCharCode(0xfffd);

/**
 * Replace every unpaired UTF-16 surrogate with U+FFFD (the host's repair of
 * malformed query text, spec section 3). Well-formed input comes back unchanged.
 */
export function replaceLoneSurrogates(s: string): string {
  if (!hasLoneSurrogate(s)) return s;
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const d = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
    if (c >= 0xd800 && c <= 0xdbff && d >= 0xdc00 && d <= 0xdfff) {
      out += s.slice(i, i + 2);
      i++;
    } else if (c >= 0xd800 && c <= 0xdfff) {
      out += REPLACEMENT;
    } else {
      out += s.charAt(i);
    }
  }
  return out;
}

/**
 * Matching form (spec section 3): toNFKC_Casefold of Unicode 15.0, that is,
 * map each code point of NFD(s) through NFKC_CF, then normalize to NFC. The
 * same function is applied to tokens and to context values, so equal forms
 * mean "the same text up to compatibility, case and default ignorables".
 * Stable: matchForm(matchForm(s)) = matchForm(s).
 */
export function matchForm(s: string): string {
  // ASCII is NFD- and NFC-stable, has no default ignorables and NFKC_CF maps A-Z to a-z.
  if (isAscii(s)) return s.toLowerCase();
  return mapNfkcCasefold(s.normalize("NFD")).normalize("NFC");
}

function isAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x7f) return false;
  return true;
}

function isAsciiAlnumUnit(c: number): boolean {
  return (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
}

/** True if the string is non-empty and consists only of ASCII letters and digits. */
export function isAsciiAlnum(s: string): boolean {
  if (s.length === 0) return false;
  for (let i = 0; i < s.length; i++) if (!isAsciiAlnumUnit(s.charCodeAt(i))) return false;
  return true;
}

/**
 * Every maximal run of ASCII letters and digits in `s`. An all-ASCII-alphanumeric
 * keyword occurs in `s` with no ASCII alphanumeric neighbor on either side
 * exactly when it equals one of these runs.
 */
export function asciiAlnumRuns(s: string): Set<string> {
  const runs = new Set<string>();
  let start = -1;
  for (let i = 0; i <= s.length; i++) {
    const alnum = i < s.length && isAsciiAlnumUnit(s.charCodeAt(i));
    if (alnum && start < 0) start = i;
    else if (!alnum && start >= 0) {
      runs.add(s.slice(start, i));
      start = -1;
    }
  }
  return runs;
}

/** Knuth-Morris-Pratt failure table over UTF-16 code units. */
export function failureTable(p: string): readonly number[] {
  const t: number[] = new Array<number>(p.length).fill(0);
  let k = 0;
  for (let i = 1; i < p.length; i++) {
    while (k > 0 && p.charCodeAt(i) !== p.charCodeAt(k)) k = t[k - 1] ?? 0;
    if (p.charCodeAt(i) === p.charCodeAt(k)) k++;
    t[i] = k;
  }
  return Object.freeze(t);
}

/** Work counter. `nodes` counts node visits, `steps` inner-loop iterations of substring search. */
export interface Meter {
  nodes: number;
  steps: number;
}

/** Thrown inside evaluation when a work limit is crossed; caught by the budgeted entry point. */
export class WorkLimit extends Error {
  constructor() {
    super("condition evaluation work limit reached");
  }
}

/**
 * KMP substring search over UTF-16 code units: at most 2 * text.length loop
 * iterations. Code-unit matching equals code-point matching here because
 * neither string has lone surrogates, so a match cannot start or end inside a
 * surrogate pair. Iterations are added to `meter.steps`; if `nodes + steps`
 * would pass `limit`, the search stops and throws WorkLimit.
 */
export function containsKmp(text: string, p: string, table: readonly number[], meter?: Meter, limit = Infinity): boolean {
  if (p.length === 0) return true;
  const cap = meter ? limit - meter.nodes - meter.steps : Infinity;
  let n = 0;
  let k = 0;
  let i = 0;
  let found = false;
  while (i < text.length) {
    if (++n > cap) {
      if (meter) meter.steps += n - 1;
      throw new WorkLimit();
    }
    if (text.charCodeAt(i) === p.charCodeAt(k)) {
      i++;
      k++;
      if (k === p.length) {
        found = true;
        break;
      }
    } else if (k > 0) {
      k = table[k - 1] ?? 0;
    } else {
      i++;
    }
  }
  if (meter) meter.steps += n;
  return found;
}
