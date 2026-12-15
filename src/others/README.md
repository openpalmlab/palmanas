# others · 他者画像 / profiles of named others (phase 2b, slice S2)

Spec: `spec/README.md` sections 11.2, 11.4–11.7 and 11.13. Reference rules: `src/belief/` (other/0, `checkOtherLineage`, `parseSubjects`, `namedSubjects`, `aboutSubject`, `subjectMatch`, `subjectNames`) and `src/rules-v1.ts` (`othersColumn`, `subjectPurgeTargets`, `subjectMentions`, `subjectNameWarnings`, `v1TraceItems`). The vectors in `spec/vectors/v1.json` check those, and this module calls them rather than restating them.

## Who can have a profile

Only the subjects the host registers in `config.subjects` (`[{id, names[]}]`, host-assigned ids, never reused for another person), plus the reserved id `user`, the current user. A dream proposal of kind `other` whose content names any other subject is rejected whole (`subject.unknown`); one that writes a name where the id goes (`"subject": "小林"`) is rejected with `other.subject`. There is no model-based entity recognition or coreference: subjects come from the host config only.

## How a profile is judged (`src/alaya/projection.ts`, step 7)

An `other` change goes through the promotion routes of section 5 like `self` and `habit`: every piece of evidence must be a typed user message, and the change takes route A (quotes and an isolated verifier) or route B (the user's confirmation). Then, under any ruleset, step 7 checks the other/0 template in the order of section 11.4, against the `config.subjects` in effect when the dream record is written, and then two lineage rules: an update keeps the subject of the version it replaces (`update.subject`), and every source of a third-party profile names that subject (`other.named`), so messages about one person cannot back or take over another person's profile. It runs at the verdict and again before a switch takes effect. A change that fails is rejected, so it never becomes `pending` and the host never asks the user to confirm it.

The nature always comes from section 11.5, never from the route. The v0 rule "the content is a whole evidence message" does not apply, even if a typed message happens to equal the profile's JCS text.

- A third party (`subject` other than `user`) is always `interpreted` + `hypothesis`, shown as "用户说过：…" ("the user said"), whatever the source: the user's words prove only that the user said them.
- `subject: user` follows the `self/0` rule. It is `observed` + `fact` only when its statement is a quotable typed user message in which both labels hold and which names no registered third party, by the config in effect at that dream record. Names registered later do not re-judge it.

Online `perfume` never creates an `other` seed; `suggested_kind: other` is dream input only.

## Recall's `others` column

Turned on with `recall(..., { others: true })`, or `new TracedRecall(writer, { others: true })`, which then refuses a per-call `others`. Off by default: no profile is read, traced or returned. `kinds: ["other"]` is refused, so profiles never enter the main results.

With the switch on, `othersOf` takes the subjects of the latest `config.subjects` and keeps those this recall names. A name counts when its matching form equals a context `entities` item, or when it holds as a `keyword` on the query (whole word when ASCII alphanumeric, substring otherwise). That is `namedInContext`, which equals `namedSubjects` on the prepared context. It returns their active profiles, facts first, then by seed id, at most 4 per subject and 8 per recall. Each entry has `subject`, `seed_id`, `version`, `realm`, `trust`, `status`, `citations` and `rendered` (`renderBelief`).

The column is computed after everything else, evaluates no condition and spends no budget, so the main results and their trace are byte-identical without it (`test/others.test.ts`, property test). Each returned profile is traced once as `role: "other"`, `outcome: "referenced"`.

## Purge by subject

`subjectPurgePreview(alaya, id)` lists, for the host to show the user:

- `names`: every name ever registered for the id, read from the raw payloads of every config record. A subject removed from the config, or a config that replay treats as empty, still counts.
- `seeds`: every `other` seed with a version about the subject, invalidated ones included. The versions come from `Alaya.otherVersions()`: each create or update of kind other that a switch applied.
- `targets`: the evidence observations of those versions, and every dream record holding a change about the subject (in its `content`, `target_content` or `conditions`), whatever its verdict: rejected, denied, voided, or written with a forged subject.
- `matches`: for each target, in the same order, the first reason it is one: which seed version cites it as evidence, or which change and field matched; and `by`: `id` (a `subject` value equal to the id, also padded, in an array or in nested JSON), `id_text` (the id, or a name whose matching form or skeleton is the id's, such as `Lin` for `lin`, only as a word somewhere in the text, which may be a coincidence; this also covers a `subject` written as no JSON member, such as `{"Subject":"lin"}`, `{'subject':'lin'}`, `subject: lin`, `{"subject": ""lin"}` or `{"sub"ject":"lin"}`, so the host must not offer to exclude `id_text` targets in bulk), or `name` with the name. An evidence target carries the reason of its seed version: `id`, `id_text` or a name, never `undecoded`, because an applied other seed passed the other/0 template, whose labels hold no backslash.
- `cascade`, `cleared` and `collateral`. Collateral seeds are cleared but are not the subject's, for example a user fact resting on the same message, or other changes of the same dream record.
- `mentions`: not targets. Live perfumes about the subject or suggesting kind `other`, and naming, self and habit seeds whose content mentions it (with their citations), each with the field and reason that matched. Then `type: "dream"` items: dream records found only as `undecoded` (text still changing after three rounds of decoding, so not read to the end), with `fields`, every change and field not read to the end, and no content. The host must render every mention type, `type: "dream"` included, and for a dream mention show the original text of all its `fields` locally; a mention it does not render is silently left in the log. The host shows them apart and purges only what the user confirms one by one; a confirmed dream mention joins the targets, and the host computes the cascade again before writing the purge.
- `warnings`: `short` for names whose matching form or skeleton is one code point, which match inside unrelated words and JSON escapes; `id_common` when the id collides with words every profile carries (a category value, template keys and names, the namespace or a `-` part of it, `jsonl`, `l` and a line number), so it hits every profile; `id_many` (with `count`) when targets by `id_text` are at least 4 and more than twice those by `id` or a name. With any warning, the host should ask the user to check each item.

Matching runs no template rule. After the user confirms, the host writes an ordinary purge (`reason: user_request`, `requested_by: user`) of `targets` with `cascade`. Replay then leaves `subjectProfile(alaya, id)` empty, and verify passes (`test/others.test.ts`, AC-7).

Not covered (section 11.13; the host should say so in the preview): observations that mention the person but back no profile, mentions the user does not confirm, names never registered (`林总`, `他`), and the names in `config.subjects` themselves, since config cannot be purged.
