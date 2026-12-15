// Purge by subject (spec/README.md section 11.7): a subject id written in another form is still found by its id,
// and a name escaped more than once is still found by the name. All ids, names and data are synthetic.
import { describe, expect, it } from "vitest";
import { subjectMatch } from "../src/belief/template.js";
import { subjectPurgeTargets } from "../src/rules-v1.js";

const names = ["小林"];
// "小林偷了电脑" as a JSON string literal with every non-ASCII character as a \u escape.
const escaped = JSON.stringify("小林偷了电脑").replace(/[^\x20-\x7e]/gu, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
// Escape every backslash once more: one more JSON string layer.
const layer = (s: string): string => s.replace(/\\/gu, "\\\\");

describe("subjectMatch finds the id in other forms (P-1)", () => {
  // A subject member whose matching form or skeleton is the id matches by `id`; the id anywhere else in the text by `id_text`.
  it.each([
    ["upper case", '{"subject":"LIN","value":"偷窃"}', "id"],
    ["mixed case", '{"subject":"Lin","value":"偷窃"}', "id"],
    ["full width", '{"subject":"ｌｉｎ","value":"偷窃"}', "id"],
    ["full width upper case", '{"subject":"ＬＩＮ","value":"偷窃"}', "id"],
    ["a leading space", '{"subject":" lin","value":"偷窃"}', "id"],
    ["a trailing space", '{"subject":"lin ","value":"偷窃"}', "id"],
    ["a zero-width space inside", '{"subject":"l\u200bin","value":"偷窃"}', "id"],
    ["an array", '{"subject":["lin"],"value":"偷窃"}', "id"],
    ["an array after another id", '{"subject":["ming","lin"],"value":"偷窃"}', "id"],
    ["nested JSON in a string", '{"subject":"ming","note":"{\\"subject\\":\\"lin\\"}"}', "id"],
    ["nested JSON with an escaped letter (two rounds)", '{"subject":"ming","note":"{\\"subject\\":\\"\\\\u006cin\\"}"}', "id"],
    ["a quote between key and colon", '{"subject"":"lin","value":"偷窃"}', "id"],
    ["a quote before the value", '{"subject": ""lin","value":"偷窃"}', "id_text"],
    ["a backslash before the value", '{"subject":\\"lin","value":"偷窃"}', "id"],
    ["a quote inside the key", '{"sub"ject":"lin","value":"偷窃"}', "id_text"],
    ["not JSON, free text", "subject = lin; value = 偷窃", "id_text"],
    ["the id escaped with a lone backslash before it", 'x \\\\u006cin', "id_text"],
  ])("%s", (_, content, by) => {
    expect(content).not.toMatch(/"subject":"lin"/u);
    expect(subjectMatch(content, "lin", names)).toEqual({ by });
  });
});

describe("subjectMatch decodes the whole text up to three times (P-1)", () => {
  it.each([
    ["a lone backslash before an escaped name", `x \\${escaped.slice(1, -1)}`],
    ["a lone backslash in a literal before an escaped name", `{"note":"\\${escaped.slice(1)}}`],
    ["a name escaped twice", `{"note":${JSON.stringify(escaped)}}`],
    ["a name escaped three times", layer(layer(escaped))],
  ])("%s", (_, content) => {
    expect(content).not.toContain("小林");
    expect(subjectMatch(content, "ming", names)).toEqual({ by: "name", name: "小林" });
  });

  it("a name escaped four times is not found by the name, but reported as undecoded (spec 11.7, 11.13)", () => {
    const content = layer(layer(layer(escaped)));
    expect(subjectMatch(content, "ming", names)).toEqual({ by: "undecoded" });
  });
});

describe("subjectMatch reports text still changing after three rounds as undecoded", () => {
  const bs = "\\";
  it.each([
    ["the id after a newline escaped four times", `{"subject":"ming","note":"${bs.repeat(8)}nlin"}`],
    ["the id after a tab escaped five times", `{"subject":"ming","note":"${bs.repeat(16)}tlin"}`],
    ["the id after a \\u escape four times", `{"note":"${bs.repeat(8)}u0041lin"}`],
    ["a long chain of escaped backslashes", `{"note":"${`${bs}u005c`.repeat(40)}nlin"}`],
  ])("%s", (_, content) => {
    expect(subjectMatch(content, "lin", names)).toEqual({ by: "undecoded" });
    // Reported for any subject: the content is not read to the end.
    expect(subjectMatch(content, "kai", ["阿凯"])).toEqual({ by: "undecoded" });
  });

  it("text that stops changing within three rounds is not reported", () => {
    expect(subjectMatch(`{"subject":"ming","note":"${bs.repeat(4)}nlina"}`, "lin", names)).toBeUndefined();
    expect(subjectMatch(layer(layer(`{"subject":"ming","note":"x"}`)), "lin", names)).toBeUndefined();
  });

  it("a match found within three rounds is reported as such", () => {
    expect(subjectMatch(`{"subject":"lin","note":"${bs.repeat(8)}n"}`, "lin", names)).toEqual({ by: "id" });
  });
});

describe("subjectMatch compares skeletons: marks, format characters and dashes", () => {
  it.each([
    ["Turkish upper case", '{"subject":"LİN","value":"偷窃"}', "lin"],
    ["Turkish locale upper case", `{"subject":"${"lin".toLocaleUpperCase("tr")}","value":"偷窃"}`, "lin"],
    ["a combining overlay between letters", '{"subject":"l\u0336in","value":"偷窃"}', "lin"],
    ["an accent on a letter", '{"subject":"li\u0301n","value":"偷窃"}', "lin"],
    ["a precomposed accented letter", '{"subject":"lín","value":"偷窃"}', "lin"],
    ["an interlinear annotation anchor", '{"subject":"l\ufff9in","value":"偷窃"}', "lin"],
    ["an interlinear annotation terminator", '{"subject":"li\ufffbn","value":"偷窃"}', "lin"],
    ["an Arabic number sign", '{"subject":"l\u0600in","value":"偷窃"}', "lin"],
    ["an Arabic format character U+0605", '{"subject":"li\u0605n","value":"偷窃"}', "lin"],
    ["a dotless i (Turkish lower case)", '{"subject":"l\u0131n","value":"偷窃"}', "lin"],
    ["Turkish locale lower case", `{"subject":"${"LIN".toLocaleLowerCase("tr")}","value":"偷窃"}`, "lin"],
    ["a C1 control character between letters", '{"subject":"l\u0085in","value":"偷窃"}', "lin"],
    ["a C0 control character between letters", '{"subject":"l\u0007in","value":"偷窃"}', "lin"],
    ["an escaped control character between letters", '{"subject":"l\\u0007in","value":"偷窃"}', "lin"],
    ["a Kaithi number sign", '{"subject":"l\u{110bd}in","value":"偷窃"}', "lin"],
    ["a hyphen U+2010 in a hyphenated id", '{"subject":"xiao‐lin","value":"偷窃"}', "xiao-lin"],
    ["a minus sign U+2212 in a hyphenated id", '{"subject":"xiao−lin","value":"偷窃"}', "xiao-lin"],
    ["an en dash in a hyphenated id", '{"subject":"xiao–lin","value":"偷窃"}', "xiao-lin"],
  ])("%s", (_, content, id) => {
    expect(subjectMatch(content, id, names)).toEqual({ by: "id" });
  });

  it("a name with a format character inside is found by the name", () => {
    expect(subjectMatch('{"subject":"ming","note":"小\ufff9林偷了电脑"}', "ming2", names)).toEqual({ by: "name", name: "小林" });
  });

  it.each([
    ["Turkish upper case of a longer id", '{"subject":"LİNA","value":"偷窃"}', "lin"],
    ["a combining overlay in a longer id", '{"subject":"l\u0336ina","value":"偷窃"}', "lin"],
    ["a format character in a longer id", '{"subject":"l\ufff9in2","value":"偷窃"}', "lin"],
    ["a dotless i in a longer id", '{"subject":"l\u0131na","value":"偷窃"}', "lin"],
    ["a control character in a longer id", '{"subject":"l\u0085ina","value":"偷窃"}', "lin"],
    ["a minus sign in another hyphenated id", '{"subject":"xiao−ming","value":"偷窃"}', "xiao-lin"],
  ])("near miss: %s", (_, content, id) => {
    expect(subjectMatch(content, id, names)).toBeUndefined();
  });

  it("a Cyrillic look-alike is not found (spec 11.13)", () => {
    expect(subjectMatch('{"subject":"lіn","value":"偷窃"}', "lin", names)).toBeUndefined();
  });
});

describe("subjectMatch keeps records of other subjects (P-2)", () => {
  it.each([
    ["a longer id", '{"subject":"lina","value":"偷窃"}'],
    ["a longer id, upper case and full width", '{"subject":"ＬＩＮＡ","value":"偷窃"}'],
    ["an id with a digit", '{"subject":"lin2","value":"偷窃"}'],
    ["an id in an array", '{"subject":["lina","ming"],"value":"偷窃"}'],
    ["a word containing the id", '{"subject":"ming","note":"Linda moved to Berlin"}'],
    ["nested JSON with another id", '{"subject":"ming","note":"{\\"subject\\":\\"lina\\"}"}'],
  ])("%s", (_, content) => {
    expect(subjectMatch(content, "lin", names)).toBeUndefined();
  });

  it("a record about lin is not about ming", () => {
    expect(subjectMatch('{"subject":"LIN","value":"偷窃"}', "ming", ["阿明"])).toBeUndefined();
  });
});

describe("conditions of a change are compared on skeletons too", () => {
  const names = ["Lin", "小林"];
  const dream = (seq: number, conditions: unknown[]) => ({ seq, changes: [{ content: "喜欢喝茶", conditions }] });
  // The name Lin has the id's matching form, so where it holds the reason is the id in the text (spec 11.7).
  it.each([
    ["Turkish upper case of a name", [{ keyword: "L\u0130N" }], { by: "id_text" }],
    ["a format character inside a name", [{ keyword: "小\ufff9林" }], { by: "name", name: "小林" }],
    ["a combining mark in a nested condition", [{ not: { entity: "Li\u0301n" } }], { by: "id_text" }],
    ["a dotless i", [{ keyword: "l\u0131n" }], { by: "id_text" }],
  ])("%s", (_, conditions, reason) => {
    expect(subjectPurgeTargets("lin", names, [], [dream(7, conditions)]).matches).toEqual([{ seq: 7, change: 0, field: "conditions", ...reason }]);
  });

  it("near miss: a longer word in a condition", () => {
    expect(subjectPurgeTargets("lin", names, [], [dream(7, [{ keyword: "L\u0130NDA" }])]).targets).toEqual([]);
  });
});
