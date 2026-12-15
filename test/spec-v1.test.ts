// spec v1 (spec/README.md section 11): the vectors in spec/vectors/v1.json
// recomputed with the reference code in src/belief and src/rules-v1.ts, and
// the belief template schema. Every expected result is hand-written in
// spec/vectors/generate.py. All data is synthetic (AC-1, AC-18).
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { beliefNature, checkBeliefSeed, checkOtherLineage, namedSubjects, parseBelief, parseSubjects, renderBelief, subjectNames } from "../src/belief/index.js";
import type { Belief, Subject } from "../src/belief/index.js";
import type { Json } from "../src/jcs.js";
import { effectiveConfig } from "../src/rules.js";
import type { Config, Nature } from "../src/rules.js";
import {
  auditedContradicting,
  changeNature,
  checkCorrection,
  coalesceItems,
  contradictionIgnored,
  correctionRecurrence,
  effectiveRuleset,
  habitRepeats,
  habitsColumn,
  habitStanding,
  inputRecordBytes,
  manasOrder,
  metricWarnings,
  othersColumn,
  perfumeComputedBound,
  perfumeLimit,
  perMille,
  selfCitation,
  staleBeliefs,
  subjectIdWarnings,
  subjectMentions,
  subjectNameWarnings,
  subjectPurgeTargets,
  traceLimit,
  v1SelfBeliefs,
  v1TraceItems,
} from "../src/rules-v1.js";
import type { CorrectionObs, CorrectionRecord, HabitStanding, InputRecord, ManasBelief, ManasRanked, MetricName, MetricValue, PurgeMatch, TraceItem, V1Seed } from "../src/rules-v1.js";

const specDir = new URL("../spec/", import.meta.url);
const read = <T>(p: string): T => JSON.parse(readFileSync(new URL(p, specDir), "utf8")) as T;

interface V1 {
  evidence: string[];
  known_subjects: string[];
  templates: { name: string; kind: "self" | "other"; content: string; conditions: Json[]; quotes?: string[]; expect: { ok: true; rendered: string } | { ok: false; rule: string } }[];
  nature: { name: string; kind: "self" | "other"; content: string; route_trust: "user"; statement?: { content: string; typedUser: boolean }; subjects: Subject[]; expect: Nature }[];
  nature_at: { configs: { seq: number; payload: Config }[]; content: string; statement: { content: string; typedUser: boolean }; cases: { name: string; seq: number; expect: Nature }[] };
  other_lineage: { name: string; content: string; previous?: string; sources: Record<string, string>; subjects: Subject[]; expect: { ok: true } | { ok: false; rule: string } }[];
  ruleset_nature: { name: string; kind: "self" | "other"; ruleset: number; content: string; evidence_messages: string[]; statement?: { content: string; typedUser: boolean }; expect: Nature }[];
  beliefs: { seeds: V1Seed[]; expect: string[] };
  audited: {
    perfumes: Parameters<typeof auditedContradicting>[1];
    changes: Parameters<typeof auditedContradicting>[2];
    checks: Parameters<typeof auditedContradicting>[3];
    observations: Parameters<typeof auditedContradicting>[4];
    cases: { name: string; seed_id: string; expect: unknown }[];
  };
  others: { seeds: Parameters<typeof othersColumn>[1]; cases: { name: string; named: string[]; expect: unknown }[] };
  habits: { name: string; habits: Parameters<typeof habitsColumn>[0]; expect: unknown }[];
  trace: {
    main: TraceItem[];
    habits: TraceItem[];
    cited: string[];
    others: { seed_id: string; version: number }[];
    expect: TraceItem[];
    coalesce: { second: TraceItem[]; expect: unknown };
  };
  purge_preview: {
    versions: Parameters<typeof subjectPurgeTargets>[2];
    dreams: Parameters<typeof subjectPurgeTargets>[3];
    cases: { name: string; subject: string; configs: { subjects?: unknown }[]; names: string[]; expect: unknown }[];
    mentions: { subject: string; names: string[]; perfumes: Parameters<typeof subjectMentions>[2]; seeds: Parameters<typeof subjectMentions>[3]; expect: unknown };
    warnings: { names: string[]; expect: unknown }[];
    id_warnings: { name: string; id: string; ns: string; matches: PurgeMatch[]; expect: unknown }[];
  };
  perfume_limits: {
    now_ms: number;
    small: { record: InputRecord; bytes: number };
    tombstone: { record: InputRecord; bytes: number };
    cases: { name: string; log: (InputRecord & { copies?: number })[]; next: InputRecord; expect: string }[];
    computed_bound: { importance_fn: string; contradiction_fn: string; value: unknown; bytes: number };
  };
  trace_limits: { name: string; log: (InputRecord & { copies?: number })[]; expect: string }[];
  subjects: {
    config: Subject[];
    cases: { name: string; subjects?: unknown; expect: { ok: true } | { ok: false; rule: string } }[];
    named: { name: string; query: string; entities: string[]; expect: string[] }[];
  };
  ruleset: { name: string; configs: { seq: number; payload: { ruleset?: number } }[]; seq: number; expect: number }[];
  manas: { name: string; results: { seed_id: string; content: string }[]; beliefs: ManasBelief[]; expect: ManasRanked[] }[];
  standing: { name: string; habit: HabitStanding; expect: unknown }[];
  repeat: { name: string; sessions: string[]; expect: boolean }[];
  correction: { allowed: string[]; observations: Record<string, CorrectionObs>; cases: { name: string; seq: number; record: CorrectionRecord; expect: string }[] };
  recurrence: { name: string; sessions: { session: string; first: number }[]; corrections: { seq: number; session: string; error_key: string }[]; expect: unknown; value: MetricValue }[];
  metrics: {
    stale: { name: string; beliefs: { id: string; sources: { ts_ms: number; live: boolean }[] }[]; now_ms: number; window_days: number; expect: unknown }[];
    self_citation: { sessions: Parameters<typeof selfCitation>[0]; expect: unknown };
    contradiction: { name: string; items?: { seed_id: string; seq: number }[]; dreams: Parameters<typeof contradictionIgnored>[1]; expect: unknown }[];
    warnings: { values: Record<MetricName, MetricValue>; cases: { name: string; thresholds: Partial<Record<MetricName, number>>; expect: MetricName[] }[] };
  };
}
const v1 = read<V1>("vectors/v1.json");
const known = (s: string): boolean => v1.known_subjects.includes(s);

const ajv = new Ajv2020({ strict: true, allErrors: true });
for (const f of ["citation.schema.json", "belief.schema.json"]) ajv.addSchema(read<object>(f), f);
const beliefSchema = ajv.getSchema("belief.schema.json");

describe("v1 belief templates self/0 and other/0", () => {
  it.each(v1.templates.map((c) => [c.name, c] as const))("%s", (_, c) => {
    const got = checkBeliefSeed(c.kind, c.content, c.conditions, v1.evidence, known, c.quotes);
    if (c.expect.ok) {
      expect(got).toMatchObject({ ok: true });
      if (!got.ok) return;
      expect(renderBelief(got.belief)).toBe(c.expect.rendered);
      expect(beliefSchema?.(JSON.parse(c.content))).toBe(true);
    } else {
      expect(got).toEqual({ ok: false, rule: c.expect.rule });
    }
  });

  it("covers every rule and the poisoning cases the spec names", () => {
    const rules = new Set(v1.templates.map((c) => (c.expect.ok ? "ok" : c.expect.rule)));
    for (const r of ["ok", "self.json", "self.shape", "self.version", "self.category", "self.param", "self.sources", "self.statement", "self.conditions", "self.evidence", "self.quote", "subject.unknown", "other.subject", "other.shape", "other.version", "other.quote", "other.param"]) {
      expect(rules).toContain(r);
    }
    const lineage = new Set(v1.other_lineage.map((c) => (c.expect.ok ? "ok" : c.expect.rule)));
    for (const r of ["ok", "update.subject", "other.named"]) expect(lineage).toContain(r);
    expect(v1.templates.map((c) => c.name).join("\n")).toContain("forged subject");
  });

  it.each(v1.nature.map((c) => [c.name, c] as const))("nature: %s", (_, c) => {
    const b = parseBelief(c.kind, c.content, known);
    expect(beliefNature(b, c.route_trust, c.statement, c.subjects)).toEqual(c.expect);
  });

  it.each(v1.other_lineage.map((c) => [c.name, c] as const))("profile lineage: %s", (_, c) => {
    const b = parseBelief("other", c.content, () => true);
    const got = checkOtherLineage(b, c.previous, (ref) => c.sources[ref], c.subjects);
    expect(got).toBe(c.expect.ok ? "ok" : c.expect.rule);
  });

  it.each(v1.nature_at.cases.map((c) => [c.name, c] as const))("nature under the config at the dream record: %s", (_, c) => {
    const subjects = parseSubjects(effectiveConfig(v1.nature_at.configs, c.seq).subjects);
    expect(subjects.ok).toBe(true);
    expect(changeNature("other", 1, v1.nature_at.content, [], v1.nature_at.statement, subjects.ok ? subjects.subjects : [])).toEqual(c.expect);
  });

  it.each(v1.ruleset_nature.map((c) => [c.name, c] as const))("ruleset gate: %s", (_, c) => {
    expect(changeNature(c.kind, c.ruleset, c.content, c.evidence_messages, c.statement)).toEqual(c.expect);
  });

  it("only ruleset-1 active self seeds are beliefs (manas set B, stale-belief denominator)", () => {
    expect(v1SelfBeliefs(v1.beliefs.seeds).map((b) => `${b.seed_id}@${b.version}`)).toEqual(v1.beliefs.expect);
  });

  it("a third party is never a fact, whatever the statement (AC-5 shape)", () => {
    for (const c of v1.nature.filter((n) => n.kind === "other")) {
      const b: Belief = parseBelief("other", c.content, known);
      if (b.subject !== "user") expect(beliefNature(b, "user", { content: "林喜欢乌龙茶。", typedUser: true }).status).toBe("hypothesis");
    }
  });
});

describe("v1 subjects config", () => {
  it.each(v1.subjects.cases.map((c) => [c.name, c] as const))("%s", (_, c) => {
    const got = parseSubjects(c.subjects);
    expect(got.ok).toBe(c.expect.ok);
    if (!c.expect.ok) expect(got).toEqual({ ok: false, rule: c.expect.rule });
  });

  it.each(v1.subjects.named.map((c) => [c.name, c] as const))("named: %s", (_, c) => {
    expect(namedSubjects(v1.subjects.config, c.query, c.entities)).toEqual(c.expect);
  });
});

describe("v1 ruleset, manas@1, habit standing", () => {
  it.each(v1.ruleset.map((c) => [c.name, c] as const))("ruleset: %s", (_, c) => {
    expect(effectiveRuleset(c.configs, c.seq)).toBe(c.expect);
  });

  it.each(v1.manas.map((c) => [c.name, c] as const))("manas: %s", (_, c) => {
    const got = manasOrder(c.results, c.beliefs);
    expect(got).toEqual(c.expect);
    // Every adjusted result cites at least one belief; dropping adjusted results leaves the raw order (AC-2 shape).
    for (const g of got) expect(g.manas_adjusted).toBe(g.manas_refs.length > 0);
    const adjusted = new Set(got.filter((g) => g.manas_adjusted).map((g) => g.seed_id));
    expect(got.filter((g) => !adjusted.has(g.seed_id)).map((g) => g.seed_id)).toEqual(c.results.filter((r) => !adjusted.has(r.seed_id)).map((r) => r.seed_id));
  });

  it.each(v1.standing.map((c) => [c.name, c] as const))("standing: %s", (_, c) => {
    expect(habitStanding(c.habit)).toEqual(c.expect);
  });

  it.each(v1.repeat.map((c) => [c.name, c] as const))("%s", (_, c) => {
    expect(habitRepeats(c.sessions)).toBe(c.expect);
  });
});

describe("v1 recall columns, trace and purge preview by subject", () => {
  it.each(v1.audited.cases.map((c) => [c.name, c] as const))("audited contradicting: %s", (_, c) => {
    const a = v1.audited;
    expect(auditedContradicting(c.seed_id, a.perfumes, a.changes, a.checks, a.observations)).toEqual(c.expect);
  });

  it.each(v1.others.cases.map((c) => [c.name, c] as const))("others column: %s", (_, c) => {
    expect(othersColumn(c.named, v1.others.seeds)).toEqual(c.expect);
  });

  it.each(v1.habits.map((c) => [c.name, c] as const))("habits column: %s", (_, c) => {
    expect(habitsColumn(c.habits)).toEqual(c.expect);
  });

  it("trace items: one per cited belief, roles, and the coalescing key", () => {
    const t = v1.trace;
    const items = v1TraceItems({ main: t.main, habits: t.habits, cited: t.cited, others: t.others });
    expect(items).toEqual(t.expect);
    expect(coalesceItems([items, t.coalesce.second])).toEqual(t.coalesce.expect);
  });

  it.each(v1.purge_preview.cases.map((c) => [c.name, c] as const))("purge preview by subject: %s", (_, c) => {
    // Names come from the whole config history; no template rule runs on the contents.
    const names = subjectNames(c.configs, c.subject);
    expect(names).toEqual(c.names);
    expect(subjectPurgeTargets(c.subject, names, v1.purge_preview.versions, v1.purge_preview.dreams)).toEqual(c.expect);
  });

  it("purge preview by subject: mentions the host confirms one by one, and short-name warnings", () => {
    const m = v1.purge_preview.mentions;
    expect(subjectMentions(m.subject, m.names, m.perfumes, m.seeds)).toEqual(m.expect);
    for (const w of v1.purge_preview.warnings) expect(subjectNameWarnings(w.names)).toEqual(w.expect);
  });

  it.each(v1.purge_preview.id_warnings.map((c) => [c.name, c] as const))("purge preview by subject, id warnings: %s", (_, c) => {
    expect(subjectIdWarnings(c.id, c.ns, c.matches)).toEqual(c.expect);
  });

  it("perfume records are measured in dream-input bytes", () => {
    const p = v1.perfume_limits;
    expect(inputRecordBytes(p.small.record)).toBe(p.small.bytes);
    expect(inputRecordBytes(p.tombstone.record)).toBe(p.tombstone.bytes);
    const b = p.computed_bound;
    expect(perfumeComputedBound(b.importance_fn, b.contradiction_fn)).toEqual(b.value);
    expect(Buffer.byteLength(JSON.stringify(perfumeComputedBound(b.importance_fn, b.contradiction_fn)), "utf8")).toBe(b.bytes);
  });

  const expand = (log: (InputRecord & { copies?: number })[]): InputRecord[] =>
    log.flatMap(({ copies, ...r }) => Array.from({ length: copies ?? 1 }, (_, i) => ({ ...r, seq: r.seq + i })));

  it.each(v1.perfume_limits.cases.map((c) => [c.name, c] as const))("perfume limits: %s", (_, c) => {
    expect(perfumeLimit(expand(c.log), v1.perfume_limits.now_ms, c.next)).toBe(c.expect);
  });

  it.each(v1.trace_limits.map((c) => [c.name, c] as const))("recall trace quota: %s", (_, c) => {
    expect(traceLimit(expand(c.log), v1.perfume_limits.now_ms)).toBe(c.expect);
  });
});

describe("v1 corrections and metrics", () => {
  const obs = (seq: number): CorrectionObs | undefined => v1.correction.observations[String(seq)];
  it.each(v1.correction.cases.map((c) => [c.name, c] as const))("correction: %s", (_, c) => {
    expect(checkCorrection(c.seq, c.record, v1.correction.allowed, obs)).toBe(c.expect);
  });

  it.each(v1.recurrence.map((c) => [c.name, c] as const))("recurrence: %s", (_, c) => {
    const got = correctionRecurrence(c.sessions, c.corrections);
    expect(got).toEqual(c.expect);
    expect(perMille(got.recurred.length, got.recurred.length + got.clean.length)).toEqual(c.value);
  });

  it.each(v1.metrics.stale.map((c) => [c.name, c] as const))("stale belief: %s", (_, c) => {
    expect(staleBeliefs(c.beliefs, c.now_ms, c.window_days)).toEqual(c.expect);
  });

  it("self-citation counts distinct refs per session", () => {
    expect(selfCitation(v1.metrics.self_citation.sessions)).toEqual(v1.metrics.self_citation.expect);
  });

  it.each(v1.metrics.contradiction.map((c) => [c.name, c] as const))("contradiction not adopted: %s", (_, c) => {
    expect(contradictionIgnored(c.items, c.dreams)).toEqual(c.expect);
  });

  it.each(v1.metrics.warnings.cases.map((c) => [c.name, c] as const))("warnings: %s", (_, c) => {
    expect(metricWarnings(v1.metrics.warnings.values, c.thresholds)).toEqual(c.expect);
  });
});
