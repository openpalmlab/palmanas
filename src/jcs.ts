// Minimal RFC 8785 (JSON Canonicalization Scheme) and the log hashes defined in
// spec/README.md. Only what the test vectors need; the full log comes in phase 1.
import { createHash } from "node:crypto";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export class CanonicalizationError extends Error {}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function str(s: string): string {
  if (LONE_SURROGATE.test(s)) throw new CanonicalizationError("string is not valid Unicode (lone surrogate)");
  // ECMAScript JSON.stringify escaping is exactly what RFC 8785 section 3.2.2.2 specifies.
  return JSON.stringify(s);
}

/** RFC 8785 canonical form of a JSON value. */
export function canonicalize(value: Json): string {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new CanonicalizationError("number is not finite");
    // ECMAScript Number serialization (RFC 8785 section 3.2.2.3); -0 becomes 0.
    return JSON.stringify(value);
  }
  if (typeof value === "string") return str(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  if (typeof value === "object") {
    // Default sort compares UTF-16 code units, which is the order RFC 8785 requires.
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${str(k)}:${canonicalize(value[k] as Json)}`).join(",")}}`;
  }
  throw new CanonicalizationError(`unsupported type: ${typeof value}`);
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

const SALT_HEX = /^[0-9a-f]{32}$/;

/** payload_commit = sha256(salt bytes || UTF-8(JCS(payload))); salt is 16 bytes, lowercase hex. */
export function payloadCommit(saltHex: string, payload: Json): string {
  if (!SALT_HEX.test(saltHex)) throw new CanonicalizationError("salt must be 32 lowercase hex characters");
  const body = Buffer.from(canonicalize(payload), "utf8");
  return sha256Hex(Buffer.concat([Buffer.from(saltHex, "hex"), body]));
}

/** hash = sha256(UTF-8(JCS(header without its "hash" member))). */
export function headerHash(header: { [key: string]: Json }): string {
  const rest = Object.fromEntries(Object.entries(header).filter(([k]) => k !== "hash"));
  return sha256Hex(Buffer.from(canonicalize(rest), "utf8"));
}

/**
 * sha8 of a citation over lines start..end: for one line, the first 8 hex of that
 * record's payload_commit; for a range, the first 8 hex of sha256 of the
 * payload_commits joined with "\n".
 */
export function citationSha8(payloadCommits: readonly string[]): string {
  const [first] = payloadCommits;
  if (first === undefined) throw new CanonicalizationError("citation covers no records");
  return payloadCommits.length === 1 ? first.slice(0, 8) : sha256Hex(payloadCommits.join("\n")).slice(0, 8);
}
