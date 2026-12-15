// Strict reader for one log line (spec/README.md section 1). JSON.parse silently
// keeps the last of duplicate keys and rounds large integers, so log lines go
// through this parser instead. Only integers in +-(2^53-1) are accepted.
import type { Json } from "./jcs.js";

export type StrictJsonErrorCode = "syntax" | "duplicate_key" | "not_integer" | "integer_range" | "invalid_unicode" | "depth";

export class StrictJsonError extends Error {
  constructor(
    readonly code: StrictJsonErrorCode,
    readonly at: number,
  ) {
    super(`${code} at ${at}`);
  }
}

export const MAX_DEPTH = 32;
const MAX_SAFE = 9007199254740991n;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const ESCAPES: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

export function parseStrict(text: string): Json {
  let i = 0;
  const fail = (code: StrictJsonErrorCode): never => {
    throw new StrictJsonError(code, i);
  };
  const ws = () => {
    while (i < text.length && " \t\n\r".includes(text.charAt(i))) i++;
  };
  const expect = (s: string) => {
    if (!text.startsWith(s, i)) fail("syntax");
    i += s.length;
  };

  const str = (): string => {
    expect('"');
    let out = "";
    for (;;) {
      if (i >= text.length) fail("syntax");
      const c = text.charAt(i);
      if (c === '"') {
        i++;
        break;
      }
      if (c.charCodeAt(0) < 0x20) fail("syntax");
      if (c !== "\\") {
        out += c;
        i++;
        continue;
      }
      const e = text.charAt(i + 1);
      if (e === "u") {
        const hex = text.slice(i + 2, i + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("syntax");
        out += String.fromCharCode(parseInt(hex, 16));
        i += 6;
      } else {
        const v = ESCAPES[e];
        if (v === undefined) fail("syntax");
        out += v;
        i += 2;
      }
    }
    if (LONE_SURROGATE.test(out)) fail("invalid_unicode");
    return out;
  };

  const num = (): number => {
    const m = /^-?(?:0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(text.slice(i));
    if (!m) return fail("syntax");
    const lit = m[0];
    if (/^-?0[0-9]/.test(text.slice(i))) fail("syntax");
    if (m[1] !== undefined || m[2] !== undefined || lit === "-0") fail("not_integer");
    const big = BigInt(lit);
    if (big > MAX_SAFE || big < -MAX_SAFE) fail("integer_range");
    i += lit.length;
    return Number(big);
  };

  const value = (depth: number): Json => {
    ws();
    const c = text.charAt(i);
    if (c === "{" || c === "[") {
      if (depth >= MAX_DEPTH) fail("depth");
      i++;
      ws();
      if (c === "[") {
        const arr: Json[] = [];
        if (text.charAt(i) === "]") {
          i++;
          return arr;
        }
        for (;;) {
          arr.push(value(depth + 1));
          ws();
          if (text.charAt(i) === ",") {
            i++;
            continue;
          }
          expect("]");
          return arr;
        }
      }
      const obj: { [k: string]: Json } = {};
      if (text.charAt(i) === "}") {
        i++;
        return obj;
      }
      for (;;) {
        ws();
        const at = i;
        const k = str();
        if (Object.hasOwn(obj, k)) {
          i = at;
          fail("duplicate_key");
        }
        ws();
        expect(":");
        Object.defineProperty(obj, k, { value: value(depth + 1), enumerable: true, writable: true, configurable: true });
        ws();
        if (text.charAt(i) === ",") {
          i++;
          continue;
        }
        expect("}");
        return obj;
      }
    }
    if (c === '"') return str();
    if (c === "t") return expect("true"), true;
    if (c === "f") return expect("false"), false;
    if (c === "n") return expect("null"), null;
    if (c === "-" || (c >= "0" && c <= "9")) return num();
    return fail("syntax");
  };

  const v = value(0);
  ws();
  if (i !== text.length) fail("syntax");
  return v;
}
