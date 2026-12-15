// Purge by subject (spec/README.md sections 11.7, 11.13): telling incidental hits from real ones before the user
// confirms the list. The id as a subject member and the id somewhere in the text are two reasons; ids that collide
// with words every profile carries, and unusually many text hits, are warned about; text not decoded to the end is
// listed for confirmation instead of cascading; conditions are matched by the id too. All ids, names and data are
// synthetic.
import { describe, expect, it } from "vitest";
import { isBeliefLabel, parseBelief, subjectMatch } from "../src/belief/template.js";
import { subjectIdWarnings, subjectNameWarnings, subjectPurgeTargets } from "../src/rules-v1.js";
import type { PurgeMatch } from "../src/rules-v1.js";
import { subjectPurgePreview } from "../src/index.js";
import { namespace, otherContent, profile } from "./fixtures/others.js";
import { NS } from "./fixtures/alaya/memlog.js";

const bs = "\\";
/** The id after a newline escaped four times: still changing after three rounds of decoding. */
const DEEP = `{"subject":"ming","note":"${bs.repeat(8)}nlin"}`;
const dream = (seq: number, changes: { content?: string; target_content?: string; conditions?: unknown[] }[]) => ({ seq, changes });

describe("the id as a subject member and the id in the text are two reasons", () => {
  it.each([
    ["a subject member", '{"subject":"lin","value":"偷窃"}'],
    ["a subject member in upper case", '{"subject":"LIN","value":"偷窃"}'],
    ["a subject member whose skeleton is the id", '{"subject":"LİN","value":"偷窃"}'],
    ["an overridden subject member", '{"subject":"lin","subject":"ming","value":"偷窃"}'],
    ["a subject member with spaces", '{"subject":" lin ","value":"偷窃"}'],
    ["a subject member with a tab and a newline", '{"subject":"\\tlin\\n","value":"偷窃"}'],
    ["a subject member with a full-width space", '{"subject":"\u3000lin","value":"偷窃"}'],
    ["an array", '{"subject":["lin"],"value":"偷窃"}'],
    ["an array after another id", '{"subject":["ming", " LIN "],"value":"偷窃"}'],
    ["an array in text that is not JSON", '{"subject": [ "ming" , "lin" ],"value":偷窃'],
    ["nested JSON in a string", '{"subject":"ming","note":"{\\"subject\\":\\"lin\\"}"}'],
    ["nested JSON escaped twice", '{"note":"{\\\\\\"subject\\\\\\":\\\\\\"lin\\\\\\"}"}'],
    ["a quote between key and colon", '{"subject"":"lin","value":"偷窃"}'],
    ["a backslash before the value", '{"subject":\\"lin","value":"偷窃"}'],
  ])("%s: by id", (_, content) => {
    expect(subjectMatch(content, "lin", ["小林"])).toEqual({ by: "id" });
  });

  it.each([
    ["a word in a note", '{"subject":"ming","note":"lin"}'],
    ["free text", "lin 周三请假"],
    ["a quote inside the key", '{"sub"ject":"lin","value":"偷窃"}'],
    ["an array member that is longer", '{"subject":["lina"],"note":"lin"}'],
    // Not subject members, so the reason is no proof of a coincidence (spec 11.7: never exclude id_text in bulk).
    ["a key in another case", '{"Subject":"lin","value":"偷窃"}'],
    ["single quotes", "{'subject':'lin','value':'偷窃'}"],
    ["YAML style", "subject: lin\nvalue: 偷窃"],
  ])("%s: by id_text", (_, content) => {
    expect(subjectMatch(content, "lin", ["小林"])).toEqual({ by: "id_text" });
  });

  it.each([
    ["a name and the id in free text", "小林 (lin) 偷了电脑"],
    ["a name in a note, the id in another", '{"subject":"ming","a":"小林","b":"lin"}'],
  ])("%s: a name in the text is a stronger reason than the id in the text", (_, content) => {
    expect(subjectMatch(content, "lin", ["小林"])).toEqual({ by: "name", name: "小林" });
  });

  it("variant subject members are direct hits and do not raise id_many", () => {
    const variants = ['{"subject":["lin"]}', '{"subject":" lin "}', '{"subject":"ming","note":"{\\"subject\\":\\"lin\\"}"}', '{"subject"":"lin"}'];
    const got = subjectPurgeTargets("lin", ["小林"], [], variants.map((content, i) => dream(10 + i, [{ content }])));
    expect(got.matches.map((m) => m.by)).toEqual(["id", "id", "id", "id"]);
    expect(subjectIdWarnings("lin", NS, got.matches)).toEqual([]);
  });
});

describe("a name whose matching form or skeleton is the id's counts as the id in the text", () => {
  it.each([
    ["free text, a name equal to the id", "ming 周三请假", ["阿明", "Ming"]],
    ["a note, a name in upper case", '{"subject":"kai","note":"ming"}', ["MING"]],
    ["a name whose skeleton is the id", "mìng 周三请假", ["阿明", "Mìng"]],
  ])("%s: by id_text", (_, content, names) => {
    expect(subjectMatch(content, "ming", names)).toEqual({ by: "id_text" });
  });

  it("a name that differs from the id is still a stronger reason", () => {
    expect(subjectMatch("阿明 (ming) 周三请假", "ming", ["Ming", "阿明"])).toEqual({ by: "name", name: "阿明" });
  });

  it("in conditions too", () => {
    expect(subjectPurgeTargets("ming", ["Ming"], [], [dream(7, [{ content: "喜欢喝茶", conditions: [{ keyword: "ming" }] }])]).matches).toEqual([
      { seq: 7, change: 0, field: "conditions", by: "id_text" },
    ]);
  });

  it("six records with the id only as a word still raise id_many when a name equals the id", () => {
    const texts = Array.from({ length: 6 }, (_, i) => `{"subject":"kai","aspect":"口头禅","value":"ming ${i}"}`);
    const got = subjectPurgeTargets("ming", ["阿明", "Ming"], [], texts.map((content, i) => dream(10 + i, [{ content }])));
    expect(got.targets).toEqual([10, 11, 12, 13, 14, 15]);
    expect(got.matches.map((m) => m.by)).toEqual(["id_text", "id_text", "id_text", "id_text", "id_text", "id_text"]);
    expect(subjectIdWarnings("ming", NS, got.matches)).toEqual([{ id: "ming", warning: "id_many", count: 6 }]);
  });
});

describe("an other seed found only by the id in the text carries that reason on its evidence", () => {
  const seed = (seed_id: string, content: string, evidence: number[]) => ({ seed_id, version: 1, kind: "other", content, evidence });
  it("evidence targets carry the seed's reason, and count toward id_many", () => {
    const versions = [
      seed("b1.c1", '{"subject":"lin","value":"红茶"}', [1, 2]),
      seed("b2.c1", '{"subject":"kai","value":"lin 的同事"}', [3, 4]),
      seed("b3.c1", '{"subject":"ming","value":"认识 lin"}', [5, 6]),
      seed("b4.c1", '{"subject":"zoe","value":"lin 的邻居"}', [7, 8]),
    ];
    const got = subjectPurgeTargets("lin", ["小林"], versions, []);
    expect(got.matches).toEqual([
      { seq: 1, field: "evidence", seed_id: "b1.c1", version: 1, by: "id" },
      { seq: 2, field: "evidence", seed_id: "b1.c1", version: 1, by: "id" },
      { seq: 3, field: "evidence", seed_id: "b2.c1", version: 1, by: "id_text" },
      { seq: 4, field: "evidence", seed_id: "b2.c1", version: 1, by: "id_text" },
      { seq: 5, field: "evidence", seed_id: "b3.c1", version: 1, by: "id_text" },
      { seq: 6, field: "evidence", seed_id: "b3.c1", version: 1, by: "id_text" },
      { seq: 7, field: "evidence", seed_id: "b4.c1", version: 1, by: "id_text" },
      { seq: 8, field: "evidence", seed_id: "b4.c1", version: 1, by: "id_text" },
    ]);
    expect(subjectIdWarnings("lin", NS, got.matches)).toEqual([{ id: "lin", warning: "id_many", count: 6 }]);
  });
});

describe("ids that collide with words every profile carries are warned about", () => {
  it.each([
    ["a category value", "identity"],
    ["another category value", "preference"],
    ["a template name part", "other"],
    ["a template field name", "template"],
    ["the citation file extension", "jsonl"],
    ["a citation line number", "l4"],
    ["a longer citation line number", "l1234"],
    ["the namespace", NS],
  ])("%s", (_, id) => {
    expect(subjectIdWarnings(id, NS, [])).toEqual([{ id, warning: "id_common" }]);
  });

  it("a segment of a hyphenated namespace", () => {
    expect(subjectIdWarnings("notes", "team-notes", [])).toEqual([{ id: "notes", warning: "id_common" }]);
    expect(subjectIdWarnings("team-notes", "team-notes", [])).toEqual([{ id: "team-notes", warning: "id_common" }]);
  });

  it.each([["lin"], ["xiao-lin"], ["ming"], ["l"]])("no warning for %s", (id) => {
    expect(subjectIdWarnings(id, NS, [])).toEqual([]);
  });

  it("end to end: an id equal to a category value hits every profile with it by id_text, and the preview warns", () => {
    const m = namespace([
      { id: "identity", names: ["阿一"] },
      { id: "ming", names: ["阿明"] },
      { id: "kai", names: ["阿凯"] },
    ]);
    const others = [
      profile(m, { subject: "ming", aspect: "职业", value: "医生", category: "identity" }),
      profile(m, { subject: "kai", aspect: "职业", value: "教师", category: "identity" }),
    ];
    const own = profile(m, { subject: "identity", aspect: "饮品", value: "红茶" });
    for (const p of [...others, own]) expect(p.verdict).toBe("accepted");
    const p = subjectPurgePreview(m.alaya, "identity");
    // Nothing becomes narrower: the other profiles are still targets, but by the id in the text, not as their subject.
    expect(p.matches.filter((x) => x.field !== "evidence")).toEqual([
      { seq: others[0]?.dream, change: 0, field: "content", by: "id_text" },
      { seq: others[1]?.dream, change: 0, field: "content", by: "id_text" },
      { seq: own.dream, change: 0, field: "content", by: "id" },
    ]);
    // Their evidence targets carry the reason their profile was found by.
    const evidenceBy = (seq: number) => p.matches.find((x) => x.seq === seq)?.by;
    expect([...(others[0]?.evidence ?? []), ...(others[1]?.evidence ?? [])].map(evidenceBy)).toEqual(["id_text", "id_text", "id_text", "id_text"]);
    expect(own.evidence.map(evidenceBy)).toEqual(["id", "id"]);
    expect(p.warnings).toEqual([{ id: "identity", warning: "id_common" }]);
  });
});

describe("unusually many targets by the id in the text are warned about", () => {
  const text = (seq: number): PurgeMatch => ({ seq, change: 0, field: "content", by: "id_text" });
  const member = (seq: number): PurgeMatch => ({ seq, change: 0, field: "content", by: "id" });
  const evidence = (seq: number): PurgeMatch => ({ seq, field: "evidence", seed_id: "b1.c1", version: 1, by: "id" });

  it("four text hits and one subject member hit", () => {
    expect(subjectIdWarnings("lin", NS, [member(1), text(2), text(3), text(4), text(5)])).toEqual([{ id: "lin", warning: "id_many", count: 4 }]);
  });

  it("evidence targets count by their seed's reason", () => {
    expect(subjectIdWarnings("lin", NS, [evidence(0), text(2), text(3), text(4), text(5)])).toEqual([{ id: "lin", warning: "id_many", count: 4 }]);
    expect(subjectIdWarnings("lin", NS, [evidence(0), evidence(1), text(2), text(3), text(4), text(5)])).toEqual([]);
  });

  it.each([
    ["three text hits", [text(1), text(2), text(3)]],
    ["four text hits and two direct ones", [member(1), { seq: 2, change: 0, field: "content", by: "name", name: "小林" } as PurgeMatch, text(3), text(4), text(5), text(6)]],
  ])("no warning: %s", (_, matches) => {
    expect(subjectIdWarnings("lin", NS, matches)).toEqual([]);
  });
});

describe("a dream record found only as undecoded is listed for confirmation, not a cascading target", () => {
  it("only undecoded: a mention, not a target", () => {
    const got = subjectPurgeTargets("kai", ["阿凯"], [], [dream(7, [{ content: DEEP }])]);
    expect(got).toEqual({ seeds: [], targets: [], matches: [], mentions: [{ type: "dream", seq: 7, by: "undecoded", fields: [{ change: 0, field: "content" }] }] });
  });

  it("every field not decoded to the end is listed, not only the first", () => {
    // Change 0 is unrelated text escaped four times; change 3 has lin escaped four times in its conditions.
    const unrelated = `{"note":"${bs.repeat(8)}nC:${bs.repeat(8)}temp"}`;
    const changes = [{ content: unrelated }, { content: "喜欢喝茶" }, { content: "喜欢红茶", conditions: [{ keyword: "茶" }] }, { content: "喜欢绿茶", conditions: [{ keyword: `${bs.repeat(8)}nlin` }] }];
    const got = subjectPurgeTargets("lin", ["小林"], [], [dream(7, changes)]);
    expect(got.targets).toEqual([]);
    expect(got.mentions).toEqual([{ type: "dream", seq: 7, by: "undecoded", fields: [{ change: 0, field: "content" }, { change: 3, field: "conditions" }] }]);
  });

  it("a content made of many empty string literals is searched without running out of call arguments", () => {
    const content = `${'""'.repeat(400_000)}lin`;
    expect(subjectMatch(content, "lin", ["小林"])).toEqual({ by: "id_text" });
  });

  it("a later change about the subject makes the record a target with that reason", () => {
    const got = subjectPurgeTargets("lin", ["小林"], [], [dream(7, [{ content: DEEP }, { content: '{"subject":"lin"}' }])]);
    expect(got).toEqual({ seeds: [], targets: [7], matches: [{ seq: 7, change: 1, field: "content", by: "id" }], mentions: [] });
  });

  it("end to end: the preview lists it among the mentions and leaves it out of targets and cascade", () => {
    const m = namespace();
    const deep = profile(m, { subject: "ming", aspect: "品行", value: "偷窃", content: () => DEEP });
    expect(deep.verdict).toBe("rejected");
    const p = subjectPurgePreview(m.alaya, "lin");
    expect(p.targets).toEqual([]);
    expect(p.cascade).toEqual([]);
    expect(p.mentions).toEqual([{ type: "dream", seq: deep.dream, by: "undecoded", fields: [{ change: 0, field: "content" }] }]);
  });
});

describe("an evidence target's reason is never undecoded: an applied other seed holds no backslash", () => {
  it("a label holds no backslash, so a valid content escapes at most a quote and is read to the end", () => {
    expect(isBeliefLabel(`红${bs}茶`)).toBe(false);
    const content = otherContent("ming", '口"味', '红"茶', ["demo:000001.jsonl#L1-L1@00000000"]);
    expect(parseBelief("other", content, () => true).value).toBe('红"茶');
    expect(subjectMatch(content, "lin", ["小林"])).toBeUndefined();
  });

  it("end to end: a profile whose value is escaped four times is rejected and never an applied version", () => {
    const m = namespace();
    const deep = profile(m, { subject: "ming", aspect: "口味", value: `${bs.repeat(8)}nlin` });
    expect(deep.verdict).toBe("rejected");
    expect(deep.rule).toBe("other.param");
    expect(m.alaya.otherVersions()).toEqual([]);
    const p = subjectPurgePreview(m.alaya, "lin");
    expect(p.seeds).toEqual([]);
    expect(p.matches.filter((x) => x.field === "evidence")).toEqual([]);
    expect(p.mentions).toEqual([{ type: "dream", seq: deep.dream, by: "undecoded", fields: [{ change: 0, field: "content" }] }]);
  });
});

describe("short-name warning on skeletons", () => {
  it("a name whose skeleton is one code point", () => {
    // Devanagari ka with the vowel sign i: two code points in matching form, one in the skeleton.
    expect(subjectNameWarnings(["कि", "小林"])).toEqual([{ name: "कि", warning: "short" }]);
  });
});

describe("conditions are matched by the id too, with their escapes decoded", () => {
  it.each([
    ["the id as a keyword", [{ keyword: "lin" }]],
    ["the id in upper case", [{ keyword: "LIN" }]],
    ["the id under not", [{ not: { entity: "lin" } }]],
    ["the id escaped in a keyword", [{ keyword: `${bs}u006cin` }]],
    ["the id escaped twice in a keyword", [{ keyword: `${bs}${bs}u006cin` }]],
  ])("%s", (_, conditions) => {
    expect(subjectPurgeTargets("lin", ["小林"], [], [dream(7, [{ content: "喜欢喝茶", conditions }])]).matches).toEqual([{ seq: 7, change: 0, field: "conditions", by: "id_text" }]);
  });

  it("a name escaped in a keyword", () => {
    expect(subjectPurgeTargets("lin", ["小林"], [], [dream(7, [{ content: "喜欢喝茶", conditions: [{ keyword: `${bs}u5c0f${bs}u6797` }] }])]).matches).toEqual([
      { seq: 7, change: 0, field: "conditions", by: "name", name: "小林" },
    ]);
  });

  it("near miss: a longer word", () => {
    expect(subjectPurgeTargets("lin", ["小林"], [], [dream(7, [{ content: "喜欢喝茶", conditions: [{ keyword: "lina" }] }])]).targets).toEqual([]);
  });

  it("a condition string still changing after three rounds is listed for confirmation", () => {
    const got = subjectPurgeTargets("lin", ["小林"], [], [dream(7, [{ content: "喜欢喝茶", conditions: [{ keyword: `${bs.repeat(8)}nlin` }] }])]);
    expect(got).toMatchObject({ targets: [], mentions: [{ type: "dream", seq: 7, by: "undecoded", fields: [{ change: 0, field: "conditions" }] }] });
  });
});
