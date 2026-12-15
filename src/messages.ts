// Whole-message matching (spec/README.md section 4). v0 does not split
// sentences: verbatim content must equal an entire message. Comparison is by
// exact code points after trimming whitespace; no normalization, no case folding.

const SPACE = new Set(["\t", "\n", "\u000b", "\f", "\r", " ", " ", "　", " ", " "]);
const FINAL = new Set(["。", ".", "！", "!"]);
const LETTER_OR_DIGIT = /^[\p{L}\p{N}]$/u;

export function trimSpace(s: string): string {
  const cs = Array.from(s);
  let a = 0;
  let b = cs.length;
  while (a < b && SPACE.has(cs[a] ?? "")) a++;
  while (b > a && SPACE.has(cs[b - 1] ?? "")) b--;
  return cs.slice(a, b).join("");
}

const isLetterOrDigit = (c: string | undefined) => c !== undefined && LETTER_OR_DIGIT.test(c);

/**
 * Allow-list: after trimming, the message must end either in a letter or digit
 * (Unicode general category L or N), or in exactly one of 。 . ！ ! directly
 * preceded by a letter or digit. Everything else is not quotable.
 */
export function quotable(message: string): boolean {
  const cs = Array.from(trimSpace(message));
  const last = cs[cs.length - 1];
  if (isLetterOrDigit(last)) return true;
  return last !== undefined && FINAL.has(last) && isLetterOrDigit(cs[cs.length - 2]);
}

/** content (trimmed) equals the entire message (trimmed), and the message is quotable. */
export function wholeMessage(content: string, message: string): boolean {
  const c = trimSpace(content);
  return c !== "" && c === trimSpace(message) && quotable(message);
}
