// Purge by subject (spec/README.md section 11.7): the raw-text readers behind subjectMatch, tested directly.
// The purge_preview vectors check subjectMatch against the reference implementation; these pin the edge cases of
// stringLiterals and subjectMembers. All names and data are synthetic.
import { describe, expect, it } from "vitest";
import { stringLiterals, subjectMatch, subjectMembers } from "../src/belief/template.js";

describe("stringLiterals (spec 11.7)", () => {
  it("decodes each literal on its own, duplicate keys and overwritten values included", () => {
    expect(stringLiterals('{"a":"\\u5c0f\\u6797","a":"x"}')).toEqual(["a", "小林", "a", "x"]);
  });

  it("an unterminated literal runs to the end of the text", () => {
    expect(stringLiterals('{"a":"open \\u6797')).toEqual(["a", "open 林"]);
    expect(stringLiterals('"')).toEqual([""]);
  });

  it("\\u with fewer than four hex digits, and other invalid escapes, are kept as written", () => {
    expect(stringLiterals('"\\u12" "\\u12G4" "\\x"')).toEqual(["\\u12", "\\u12G4", "\\x"]);
  });

  it("an escaped surrogate pair is one code point; a lone surrogate stays a lone code unit, as JSON.parse has it", () => {
    expect(stringLiterals('"\\ud842\\udfb7"')).toEqual(["𠮷"]);
    expect(stringLiterals('"\\ud800x"')).toEqual([JSON.parse('"\\ud800x"') as string]);
    expect(stringLiterals('"\\udfb7"')[0]?.length).toBe(1);
  });

  it("a chain such as \"a\":\"b\":\"c\" reads every literal", () => {
    expect(stringLiterals('"a":"b":"c"')).toEqual(["a", "b", "c"]);
  });

  it("escaped quotes and backslashes do not end a literal", () => {
    expect(stringLiterals('"a\\"b\\\\" "c"')).toEqual(['a"b\\', "c"]);
  });
});

describe("subjectMembers (spec 11.7)", () => {
  it("every subject member in text order, overridden duplicates and escaped keys or values included", () => {
    expect(subjectMembers('{"subject":"a","subject" : "b","\\u0073ubject":"\\u0063"}')).toEqual(["a", "b", "c"]);
  });

  it("is tried at every quote, so a stray quote does not shift it", () => {
    expect(subjectMembers('"{"subject":"lin"}')).toEqual(["lin"]);
    expect(subjectMembers('{"x":"a"","subject":"lin","subject":"ming"}')).toEqual(["lin", "ming"]);
  });

  it("needs a string value or an array of them; a chain reads its middle literal as a value and as the next key", () => {
    expect(subjectMembers('{"subject":1,"subject":{"x":"lin"},"subject"}')).toEqual([]);
    // An array's string elements are subject values too (spec 11.7).
    expect(subjectMembers('{"subject":1,"subject":["lin"],"subject"}')).toEqual(["lin"]);
    expect(subjectMembers('"subject":"subject":"lin"')).toEqual(["subject", "lin"]);
  });

  it("an unterminated value runs to the end of the text", () => {
    expect(subjectMembers('{"subject":"li')).toEqual(["li"]);
  });
});

describe("subjectMatch with a stray quote", () => {
  const names = ["小林"];
  const escaped = JSON.stringify("小林偷了电脑").replace(/[^\x20-\x7e]/gu, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  it.each([
    ["a leading stray quote, the id", '"{"subject":"lin","aspect":"品行","value":"偷窃"}', { by: "id" }],
    ["a stray quote, the id overridden", '{"x":"a"","subject":"lin","subject":"ming"}', { by: "id" }],
    ["a leading stray quote, the name escaped", `"{"subject":"ming","note":${escaped}}`, { by: "name", name: "小林" }],
    ["a stray quote, the name escaped and overwritten", `{"x":"a"","subject":"ming","note":${escaped},"note":"x"}`, { by: "name", name: "小林" }],
    ["text before a stray quote, the name escaped", `x" {"note":${escaped}}`, { by: "name", name: "小林" }],
  ] as const)("%s", (_, content, want) => {
    expect(content).not.toContain("小林");
    expect(subjectMatch(content, "lin", names)).toEqual(want);
  });
});
