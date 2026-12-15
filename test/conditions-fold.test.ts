// Pins the generated NFKC_Casefold table (src/conditions/fold-15.0.json, made by
// src/conditions/generate-fold.py from Unicode 15.0.0 data) and checks the
// matching form against vectors written from the standard. Regenerating the
// table with other Unicode data, or editing it by hand, fails here.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { matchForm } from "../src/conditions/index.js";
import { isDefaultIgnorable, mapNfkcCasefold } from "../src/conditions/text.js";

const raw = readFileSync(new URL("../src/conditions/fold-15.0.json", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const doc = JSON.parse(raw) as { unicode_version: string; ignorable: [number, number][]; map: [number, number[]][] };
const hex = (s: string) => Array.from(s, (c) => (c.codePointAt(0) as number).toString(16).toUpperCase().padStart(4, "0")).join(" ");

describe("conditions: NFKC_Casefold table", () => {
  it("is the pinned Unicode 15.0.0 table", () => {
    expect(doc.unicode_version).toBe("15.0.0");
    expect(doc.map.length).toBe(6317);
    expect(doc.ignorable.length).toBe(17);
    expect(doc.ignorable[0]).toEqual([0xad, 0xad]);
    expect(doc.ignorable.at(-1)).toEqual([0xe0000, 0xe0fff]);
    // sha256 of the file as committed (LF line ending).
    expect(createHash("sha256").update(raw, "utf8").digest("hex")).toBe("a21259727709e7189e8960bdb821812396a848b9323effefe3c87b8318370c49");
  });

  it("maps single code points as NFKC_CF does", () => {
    const cases: [number, string][] = [
      [0x00df, "0073 0073"], // sharp s -> ss
      [0x1e9e, "0073 0073"], // capital sharp s -> ss
      [0x0130, "0069 0307"], // capital I with dot above -> i + combining dot above
      [0x0131, "0131"], // dotless i is not folded (no Turkic mappings)
      [0x03a3, "03C3"], // capital sigma
      [0x03c2, "03C3"], // final sigma
      [0x0345, "03B9"], // combining ypogegrammeni -> iota
      [0x037a, "0020 03B9"], // ypogegrammeni (compatibility) -> space + iota
      [0x1f88, "1F00 03B9"], // alpha with psili and prosgegrammeni
      [0x2126, "03C9"], // ohm sign
      [0x212a, "006B"], // Kelvin sign
      [0x212b, "00E5"], // angstrom sign
      [0xff34, "0074"], // fullwidth T
      [0xfb01, "0066 0069"], // fi ligature
    ];
    for (const [cp, want] of cases) expect([cp.toString(16), hex(mapNfkcCasefold(String.fromCodePoint(cp)))]).toEqual([cp.toString(16), want]);
    expect(mapNfkcCasefold(String.fromCodePoint(0xfdfa)).length).toBe(18);
  });

  it("maps default-ignorable code points to nothing", () => {
    for (const cp of [0x00ad, 0x034f, 0x061c, 0x200b, 0x200d, 0x2060, 0x202e, 0x3164, 0xfe0f, 0xfeff, 0xffa0, 0x1d173, 0xe0001, 0xe0100]) {
      expect([cp.toString(16), isDefaultIgnorable(cp), mapNfkcCasefold(String.fromCodePoint(cp))]).toEqual([cp.toString(16), true, ""]);
    }
    // White space and prepended concatenation marks are not default-ignorable.
    for (const cp of [0x0020, 0x00a0, 0x0600, 0x110bd, 0xfff9]) expect([cp.toString(16), isDefaultIgnorable(cp)]).toEqual([cp.toString(16), false]);
  });

  it("toNFKC_Casefold of sequences: NFD, map each code point, NFC", () => {
    const cases: [string, string][] = [
      // U+0345 from the compatibility decomposition of U+037A reorders before it folds;
      // mapping per code point after NFD gives the standard result.
      ["\u037a\u0301", "0020 03AF"],
      ["\u1100\u1161\u11a8", "AC01"], // conjoining jamo compose
      ["A\u030a", "00E5"],
      ["Cafe\u0301", "0063 0061 0066 00E9"],
      ["\u03a3\u0391\u03a3", "03C3 03B1 03C3"],
      ["\u0130s", "0069 0307 0073"],
      ["bo\u00admb", "0062 006F 006D 0062"],
    ];
    for (const [s, want] of cases) expect([hex(s), hex(matchForm(s))]).toEqual([hex(s), want]);
  });
});
