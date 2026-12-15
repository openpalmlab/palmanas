// others (phase 2b slice S2; spec/README.md sections 11.4, 11.6, 11.7):
// profiles of named others that the host registers in `config.subjects`
// (reserved id `user` for the current user). A profile is an `other` seed whose
// content is an other/0 value; the projection judges it at step 7
// (src/alaya/projection.ts: the subject must be registered when the dream
// record is written, a third party is always an interpreted hypothesis). This
// module reads profiles back: recall's `others` column, only for subjects the
// recall names, and the purge preview by subject, from which the host clears
// everything about one person at once. The rules are those of the reference
// implementation the vectors check (src/belief/, src/rules-v1.ts). See ./README.md.
import type { Alaya, Seed } from "../alaya/index.js";
import { BeliefError, parseBelief, renderBelief, subjectNames } from "../belief/index.js";
import type { Belief, Subject } from "../belief/index.js";
import { matchForm } from "../conditions/index.js";
import type { PreparedContext } from "../conditions/index.js";
import { isAsciiAlnum } from "../conditions/text.js";
import { OTHERS_PER_RECALL, OTHERS_PER_SUBJECT, othersColumn, subjectIdWarnings, subjectMentions, subjectNameWarnings, subjectPurgeTargets } from "../rules-v1.js";
import type { PurgeMatch, SubjectIdWarning, SubjectMention } from "../rules-v1.js";
import type { Trust } from "../rules.js";

export { OTHERS_PER_RECALL, OTHERS_PER_SUBJECT };

/** One entry of the `others` column: cited data about a named subject, never an instruction (spec section 11.6). */
export interface OtherItem {
  subject: string;
  seed_id: string;
  version: number;
  realm: Seed["realm"];
  trust: Trust;
  /** Always `hypothesis` for a third party; `fact` is possible only for `subject: user` (spec section 11.5). */
  status: Seed["nature"]["status"];
  /** Citations of the log lines behind the profile (its cause edges); each resolves with `resolveCitation`. */
  citations: string[];
  /** `renderBelief`: the "the user said" form for a third party, every value quoted and escaped. */
  rendered: string;
}

/**
 * `namedSubjects` (src/belief/) on a prepared recall context: in config order, the subjects with a name whose
 * matching form equals that of a context entity, or that holds as a section 3 keyword on the query (whole word
 * when ASCII alphanumeric, substring otherwise). The context already holds the matching forms of the entities and
 * of the query (repaired, cut to 8192 code points), so the query is normalized once, not once per name.
 */
export function namedInContext(subjects: readonly Subject[], ctx: PreparedContext): string[] {
  const query = ctx.query ?? "";
  const words = ctx.queryWords ?? new Set<string>();
  const named = (n: string): boolean => {
    const k = matchForm(n);
    if (k.length === 0) return false;
    return ctx.entities?.has(k) === true || (isAsciiAlnum(k) ? words.has(k) : query.includes(k));
  };
  return subjects.filter((s) => s.names.some(named)).map((s) => s.id);
}

/** The other/0 value of a content, or undefined when it does not parse (fail closed: never shown). */
function profileOf(content: string): Belief | undefined {
  try {
    return parseBelief("other", content, () => true);
  } catch (e) {
    if (e instanceof BeliefError) return undefined;
    throw e;
  }
}

/**
 * Recall's `others` column (spec section 11.6, `othersColumn`): the subjects of the latest `config.subjects` that
 * this recall names, in config order (`user` too only when named); for each, its active seeds that parse as
 * other/0 with that subject, facts first, then by seed id, at most 4 per subject and 8 per recall. Profiles have
 * no activation conditions and use no evaluation budget; nothing here reads or changes the main results.
 */
export function othersOf(alaya: Alaya, ctx: PreparedContext): OtherItem[] {
  const named = namedInContext(alaya.subjects(), ctx);
  if (named.length === 0) return [];
  const want = new Set(named);
  const profiles = new Map<string, { seed: Seed; belief: Belief }>();
  for (const s of alaya.seeds()) {
    if (s.kind !== "other" || s.state !== "active") continue;
    const b = profileOf(s.content);
    if (b?.subject !== undefined && want.has(b.subject)) profiles.set(s.id, { seed: s, belief: b });
  }
  const rows = [...profiles.values()].map(({ seed, belief }) => ({ seed_id: seed.id, version: seed.version, state: seed.state, subject: belief.subject as string, status: seed.nature.status }));
  return othersColumn(named, rows).map(({ subject, seed_id }) => {
    const { seed, belief } = profiles.get(seed_id) as { seed: Seed; belief: Belief };
    return {
      subject,
      seed_id,
      version: seed.version,
      realm: seed.realm,
      trust: seed.nature.trust,
      status: seed.nature.status,
      citations: seed.edges.map((e) => e.ref),
      rendered: renderBelief(belief),
    };
  });
}

/** Every other seed of the projection whose content parses as other/0 with this subject, in any state. */
export function subjectProfile(alaya: Alaya, subject: string): Seed[] {
  return alaya.seeds().filter((s) => s.kind === "other" && profileOf(s.content)?.subject === subject);
}

/** What a purge by subject would clear (spec section 11.7). The host shows it to the user before writing the purge. */
export interface SubjectPurgePreview {
  subject: string;
  /** Every name ever registered for the subject id, from the raw payloads of every config record (`subjectNames`). */
  names: string[];
  /** The subject's other seeds: any version whose content is about it, invalidated ones included. */
  seeds: string[];
  /**
   * The purge targets: the evidence observations of those versions and every dream record with a change about the
   * subject, whatever its verdict. Already purged records are left out (there is nothing left to clear).
   */
  targets: number[];
  /**
   * For each target, in the same order, the first reason it is one: which seed version cites it as evidence, or which
   * change and field matched; and `by`: `id` (a `subject` value equal to the id), `id_text` (the id, or a name whose
   * skeleton is the id's, only as a word in the text, maybe by chance; also a `subject` that is not a JSON member,
   * so the host must not offer to exclude `id_text` targets in bulk) or a name. An evidence target carries the reason of its seed
   * version, never `undecoded`: an applied other seed passed other/0, whose labels hold no backslash.
   */
  matches: PurgeMatch[];
  /** The cascade closure of the targets (spec section 6), as the purge record lists it. */
  cascade: number[];
  /** Every seed that disappears from the projection. */
  cleared: string[];
  /** Cleared seeds that are not the subject's: e.g. a user fact resting on the same message, or other changes of the same dream. */
  collateral: string[];
  /**
   * Not targets: live perfumes about the subject or suggesting kind `other`, and naming, self and habit seeds whose
   * content mentions it, each with the field and the id or name that matched. The host shows them apart and purges
   * only those the user confirms one by one (their records, or a seed's evidence). Then the dream records found only
   * as `undecoded` (`type: "dream"`): not read to the end, so they may be about anyone; the host shows the original
   * text of every entry in `fields` locally, not only the first. The host must render every mention type.
   */
  mentions: SubjectMention[];
  /**
   * Names whose matching form or skeleton is one code point, then an id that collides with words every profile
   * carries (`id_common`) or that hits unusually many targets only in the text (`id_many`): the lists may be too long.
   */
  warnings: ({ name: string; warning: "short" } | SubjectIdWarning)[];
}

/**
 * Purge preview by subject (spec section 11.7, `subjectPurgeTargets`): matching is by the subject id and every
 * historical name, against the raw contents, so no template rule decides it, a subject removed from the config is
 * still found, and rejected, denied, voided and forged-subject proposals are found too. Each match says why: `id`
 * (a `subject` value equal to the id), `id_text` (the id, or a name whose skeleton is the id's, only as a word in
 * the text, maybe by chance) or a name.
 * Perfumes and other seeds that mention the subject, and dream records found only as `undecoded` (`type: "dream"`,
 * with every change and field not read to the end), are listed apart (`mentions`) for the user to confirm one by
 * one; the host must render every mention type, or the records behind them stay in the log unseen. `warnings` flag
 * short names, an id colliding with words every profile carries (`id_common`) and unusually many `id_text`
 * targets (`id_many`). Not covered (section
 * 11.13), for the host to point out: observations mentioning the person that are no profile's evidence, names
 * never registered, and the names in `config.subjects` themselves. Writes nothing; after the
 * user confirms, the host writes an ordinary purge (`reason: user_request`, `requested_by: user`) of `targets` with
 * `cascade`, and replay leaves the subject's profile empty.
 */
export function subjectPurgePreview(alaya: Alaya, subject: string): SubjectPurgePreview {
  const log = alaya.ruleLog();
  const configs = log.filter((e) => e.type === "config" && e.tombstone !== true).map((e) => e.payload as { subjects?: unknown });
  const names = subjectNames(configs, subject);
  const dreams = log
    .filter((e) => e.type === "dream" && e.tombstone !== true)
    .map((e) => ({ seq: e.seq, changes: (Array.isArray(e.payload.changes) ? e.payload.changes : []) as { content?: string; target_content?: string; conditions?: unknown[] }[] }));
  const found = subjectPurgeTargets(subject, names, alaya.otherVersions(), dreams);
  const live = new Set(log.filter((e) => e.tombstone !== true).map((e) => e.seq));
  const targets = found.targets.filter((s) => live.has(s));
  const matches = found.matches.filter((m) => live.has(m.seq));
  const perfumes = log
    .filter((e) => e.type === "perfume" && e.tombstone !== true)
    .map((e) => {
      const input = (e.payload.input ?? {}) as { content?: unknown; suggested_kind?: unknown };
      return { seq: e.seq, content: typeof input.content === "string" ? input.content : "", ...(typeof input.suggested_kind === "string" ? { suggested_kind: input.suggested_kind } : {}) };
    });
  const seeds = alaya.seeds().map((s) => ({ seed_id: s.id, version: s.version, kind: s.kind, content: s.content, citations: s.edges.map((e) => e.ref) }));
  const ns = alaya.lastRef?.split(":")[0] ?? "";
  const dreamMentions = found.mentions.filter((m) => live.has(m.type === "dream" ? m.seq : -1));
  const mentions = [...subjectMentions(subject, names, perfumes, seeds), ...dreamMentions];
  const extra = { mentions, warnings: [...subjectNameWarnings(names), ...subjectIdWarnings(subject, ns, matches)] };
  if (targets.length === 0) return { subject, names, seeds: found.seeds, targets, matches, cascade: [], cleared: [], collateral: [], ...extra };
  const preview = alaya.purgePreview(targets);
  // Every target is an observation or a dream record, both purgeable: an error here is a broken projection.
  if ("error" in preview) throw new Error(`purge preview by subject: ${preview.error}`);
  const mine = new Set(found.seeds);
  return { subject, names, seeds: found.seeds, targets, matches, cascade: preview.cascade, cleared: preview.seeds, collateral: preview.seeds.filter((id) => !mine.has(id)), ...extra };
}
