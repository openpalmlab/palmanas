// The synthetic sets for query sanitizing (eval/sanitize-limit): their shape, that the length-only model is what
// sanitizeQuery did before the voice signal, the recorded length study (raising the limit leaks pasted context), and
// the recorded before / after result of the voice signal.
import { describe, expect, it } from "vitest";
import { SANITIZE_TAIL, SANITIZE_THRESHOLD, sanitizeQuery } from "../src/recall/index.js";
import { cases } from "../eval/sanitize-limit/cases.js";
import { voiceCases } from "../eval/sanitize-limit/voice-cases.js";
import { after, before, keptAt, keptByRule, measure, score, targets } from "../eval/sanitize-limit/main.js";

const len = (s: string): number => [...s].length;
const BREAKS = [0x0a, 0x0d, 0x2028, 0x2029];

describe("eval/sanitize-limit: the synthetic sets", () => {
  const all = cases();

  it("length set: one-line queries ending in their question, both languages and kinds, 150 to 600 code points", () => {
    expect(all).toHaveLength(40);
    for (const lang of ["en", "zh"]) {
      for (const kind of ["framing", "pasted"]) {
        const some = all.filter((c) => c.lang === lang && c.kind === kind);
        expect(some).toHaveLength(10);
        // Each group reaches both sides of the threshold and past every candidate limit.
        expect(Math.min(...some.map((c) => len(c.text)))).toBeLessThanOrEqual(SANITIZE_THRESHOLD);
        expect(Math.max(...some.map((c) => len(c.text)))).toBeGreaterThan(500);
      }
    }
    for (const c of all) {
      for (const br of BREAKS) expect(c.text).not.toContain(String.fromCodePoint(br));
      expect(c.text.endsWith(c.question)).toBe(true);
      expect(len(c.text)).toBeLessThanOrEqual(600);
      expect(c.keep).toBe(c.kind === "framing");
    }
  });

  it("voice set: one line longer than SANITIZE_TAIL, both languages, mixed and adversarial cases, one of 355 code points", () => {
    const v = voiceCases();
    for (const lang of ["en", "zh"]) {
      for (const kind of ["mixed", "adversarial", "framing"]) expect(v.some((c) => c.lang === lang && c.kind === kind)).toBe(true);
    }
    expect(v.filter((c) => len(c.text) === 355)).toHaveLength(1);
    for (const c of v) {
      for (const br of BREAKS) expect(c.text).not.toContain(String.fromCodePoint(br));
      expect(len(c.text)).toBeGreaterThan(SANITIZE_TAIL);
      expect(c.text.endsWith(c.want)).toBe(true);
      expect(c.want.endsWith(c.question)).toBe(true);
      // Mixed and framing cases want context; adversarial ones (pasted text in the first person) the question alone.
      expect(c.want === c.question).toBe(c.kind === "adversarial");
    }
  });

  it("the length-only model is sanitizeQuery's decision wherever length alone decides: lines of at most SANITIZE_TAIL", () => {
    for (const c of all.filter((x) => len(x.text) <= SANITIZE_TAIL)) expect(keptAt(c, SANITIZE_TAIL)).toBe(keptByRule(c));
    for (const t of targets().filter((x) => len(x.text) <= SANITIZE_TAIL)) expect(after(t)).toBe(before(t));
  });

  it("every limit above 250 keeps more user framing only by leaking more pasted context", () => {
    const rows = measure(all);
    const base = rows.find((r) => r.limit === 250);
    expect(base).toBeDefined();
    for (const r of rows.filter((x) => x.limit > 250)) {
      expect(r.framingKept).toBeGreaterThan(base?.framingKept ?? 0);
      expect(r.pastedKept).toBeGreaterThan(base?.pastedKept ?? 0);
    }
  });

  it("the voice signal keeps every framing line of the length set with no more pasted leak, as recorded", () => {
    const ts = targets();
    const lengthSet = ts.slice(0, all.length);
    const voiceSet = ts.slice(all.length);
    expect(score(lengthSet, before)).toEqual({ positives: 20, truePositives: 6, falsePositives: 7, exact: 19, total: 40 });
    expect(score(lengthSet, after)).toEqual({ positives: 20, truePositives: 20, falsePositives: 7, exact: 31, total: 40 });
    expect(score(voiceSet, before)).toEqual({ positives: 7, truePositives: 0, falsePositives: 0, exact: 6, total: 13 });
    expect(score(voiceSet, after)).toEqual({ positives: 7, truePositives: 5, falsePositives: 1, exact: 10, total: 13 });
    // The 355-code-point line was cut to its question; now its framing is kept.
    const item = voiceSet.find((t) => len(t.text) === 355);
    expect(item && before(item)).toBe(item?.question);
    expect(item && sanitizeQuery(item.text).text).toBe(item?.want);
    // Known limit: a pasted letter whose sentence next to the question has "I" and no pasted mark leaks.
    const email = voiceSet.find((t) => t.id === "en-adv-email");
    expect(email && after(email)).toBe(email?.text);
  });
});
