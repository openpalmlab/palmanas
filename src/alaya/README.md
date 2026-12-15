# alaya · 种子库投影 / seed-store projection (P1b)

The seed store is a projection of the log: `replay` reads the records of one namespace in seq order and rebuilds every seed (`spec/seed.schema.json`). Nothing else is stored; the log is the only source of truth.

```ts
import { replayNamespace, projectionVerifyExtension } from "./alaya/index.js";
import { verifyLog } from "./log/index.js";

const alaya = replayNamespace(root, "demo");     // fails closed if the log does not read cleanly
alaya.seeds();                                   // every seed, sorted by id
alaya.exportHash();                              // sha256 of JCS(seeds sorted by id)
alaya.activated({ ns: "demo", now, query });     // active seeds whose conditions hold (src/conditions); not a recall entry point, see below
verifyLog(root, "demo", { extensions: [projectionVerifyExtension] });
// + cascade_mismatch, cascade_unverifiable, verdict_mismatch, ceiling_too_high, bad_switch_change,
//   and the checks it skipped in notEvaluated (without the extension, notEvaluated says the projection checks did not run)
```

`activated()` evaluates every seed's conditions with no work budget (`evaluateConditions`). It is for tests, debugging and host-internal checks only and must not serve agent-facing recall: conditions come from dream output, and a few adversarial seeds can make one call take tens of seconds. Recall (phase 2a) evaluates through `evaluateSeed` with one `createRecallBudget` per recall (spec/README.md section 3).

## Choices

- **In memory; checkpoints are only a cache.** Spec section 2 compares replays by the hash of the canonical export, never by a cache file. Phase 2a adds host-side checkpoints (below) so a long log need not be read and replayed in full each time; they change neither the log format nor the export, and no dependency is added.
- **Deterministic.** No wall clock, no randomness, no model call. Taken from the log: `config` records, logged trust ceilings, `computed` results, verifier and detector labels. Recomputed: trust, realm, status, valence (always `neutral` in v0), every dream verdict, and the effect of every switch and rollback.
- **Rules are not duplicated.** Derivation, the write gate, reinforcement, dream verdicts, confirmations, retract targets, batch ids, ceilings and the purge closure all call `src/rules.ts`. This module only decides the order of effects and what a seed looks like.
- **Fail closed.** Whatever the log asks for that the rules do not allow has no effect and is noted in `anomalies` (not exported): a switch applying a change whose stored and recomputed verdicts differ, whose evidence is no longer live, whose target moved on (`base_version`), or that was already listed; a rollback of a seed changed since; a retract with a bad target.
- **Refusals.** Replay throws `ProjectionError` on a tombstone of a type that cannot be purged (config, retract, switch, purge): such a tombstone would silently undo a revocation, retraction or rollback. An instance that applied records while they were live and then meets a purge naming them is stale: every query and every host-side helper (ceilings, judging, switch and rollback plans, previews, producers) throws until the log is replayed from scratch.

## Seeds

| Field | How replay sets it |
|---|---|
| `id` | `p<seq>` for online perfume, `<batch_id>.<change_id>` for dream |
| `content`, `conditions`, `kind` | the perfume input (`conditions: []`, `kind: naming`) or the dream change |
| `nature`, `realm` | `rules.derivePerfume` with the logged ceiling, or the verdict's nature (route A / B grant `user`) |
| `edges` | one `cause` edge per source observation; each reinforcement appends one `cause` edge to the reinforcing perfume; at most 512, then `reinforced` counts |
| `version` | 1 on creation; +1 for each reinforcement, applied dream change and rollback; retracts change `state` only |
| `state` | `invalidated` after a retract of a source or of the creating perfume, a dream `invalidate`, or a rollback of a create; a habit made effective under ruleset 1 instead only when its remaining sources no longer stand (below) |
| `ingested_at` | `ts` of the record that produced the current version |

### Self beliefs (spec v1 sections 11.1, 11.3, 11.5; phase 2b slice S1)

Each seed remembers the effective ruleset (`config.ruleset`, the highest one so far, never lowered) of the dream record that made its current body take effect (0 for perfumes; a rollback restores it with the body). Under ruleset >= 1 a `self` change is checked against the `self/0` template at step 7 when the verdict is computed and again before a switch takes effect (`self.*` rules: route A needs the statement among the quotes), and its nature follows section 11.5 instead of the v0 whole-message rule: observed fact only when the statement's typed user message holds both labels and names no registered third party. Under ruleset 0 nothing of this runs, so every v0 log replays to the same export hash (`test/manas-ruleset0-replay.test.ts`).

`Alaya.selfBeliefs()` is the self-belief view: v1 self beliefs only (active self seeds whose current version came from a ruleset >= 1 dream), sorted by seed id, each with `category` (`identity` / `preference` / `capability`, the fixed template field), `aspect`, `value`, `statement`, `evidence` (source citations), `realm` / `trust` / `status`, and two time axes: `ingested_at` (when this version took effect) and `observed` (ts range of the source observations). A ruleset-0 self seed is never in the view, even when its content parses as `self/0`. `Alaya.contradictingEvidence(ids)` gives audited recall the counter-evidence already judged in the log (`src/recall/README.md`). Checkpoints written before this field existed restore it as 0.
### Habits under ruleset 1 (spec v1 section 11.8; phase 2b slice S3)

When the effective ruleset at a dream record is 1 or more, a habit change also needs sources from two sessions or more (`habit.repeat`, step 7: at the verdict and again before a switch). A habit a switch made effective under ruleset 1 keeps what it was promoted on (its outcome total, the observations its `sources` cite, and its route: the route A quotes or the route B confirming reply; part of the checkpoint state, so `CHECKPOINT_FORMAT` went to `/2`; spec v1.1's step 7 rules for profiles and labels took it to `/3`, and the step 4 rule of 2026-11-30 for user seeds below a user ceiling to `/4`; `schema_version` 2 of spec 12.1 took it to `/5`, so that code from before 12.1 discards checkpoints of logs holding version-2 records instead of restoring them unread). A retract of one of those is recomputed with `habitStanding` (`src/rules-v1.ts`): the habit stays active while its route still holds, its outcome total is at most its live sources and those come from two sessions; otherwise it is invalidated from that retract, without a version change. Retracting an evidence-only observation leaves it alone. A ruleset-0 habit keeps the v0 rule, and a purge of any source still removes the seed. `Alaya.habitStrength(id)` gives `{ sources, live, stands }`. Old logs have no ruleset, so they replay as before (`test/habit-v0-replay.test.ts` pins the export hash main gave).

### Profiles of others (spec v1 sections 11.4, 11.5, 11.7; phase 2b slice S2)

Seed kind `other` (`src/others/README.md`). Under any ruleset an `other` change is checked against the `other/0` template at step 7, at the verdict and again before a switch takes effect (`other.*` and `subject.unknown`, against the `config.subjects` in effect at the dream record; a config breaking `config.subjects` counts as no subjects). Its nature always follows section 11.5: a third party is an interpreted hypothesis, and `subject: user` is an observed fact only under the same conditions as a v1 self belief. `Alaya.subjects()` gives the subjects in effect now (recall's others column). `Alaya.otherVersions()` lists every create or update of kind other that a switch applied, with its content and evidence (the purge preview by subject). v0 logs hold no `other` change, so they replay as before (`test/others-ruleset0-replay.test.ts` pins the digest main gave).

### Validity segments (spec sections 12.2, 12.3)

Every seed carries a timeline the projection derives from the log alone: half-open segments `[from, to)` set by observations' event times (`et`, section 12.1), never by a writer, a dream or the wall clock (D4). A create opens one segment at the earliest source; a reinforcement moves the open segment to the new version; an `update` or `invalidate` with qualifying new evidence closes it at that evidence's earliest `et` (D7; for a user target only its `contradicts`, D13), and an update opens the next one there; without it the change is a correction (D6). Evidence older than the start gives `order_conflict` (D9) or, for an invalidate, an `erased` entry. A closed segment keeps its version's seed, so `as_of` can return content no longer current. Segments, `erased` and the withdrawal by a rollback of a create are part of the seed body, so a rollback restores them with the rest; withdrawal is judged on the current state (sources or creator retracted, D8, D16). `Alaya.timeline(id)` is the host's view (refs as seqs, `basis`); `Alaya.validAt(at)` is what recall `as_of` reads (refs as citations). Neither is exported, logged or verified (12.6); checkpoints store them (format `/6`).

## Purge

Tombstoned records have no effect. A seed produced by a purged record does not appear (a purged perfume creates nothing, a switch of a purged dream applies nothing, a purged cite or evidence item makes the change invalid). A seed whose sources are only partly purged is never rebuilt from the rest. `producers()` lists, per seed, the perfumes that created or reinforced it, every dream a switch says it applied, and, for a route-B change, the confirmation request, the typed reply and the verdict the switch lists (the user's confirmation produced the seed too, so purging any of them clears it and the preview shows it); `purgePreview` / `purgeCascade` run the reference closure over it. `conditionOrder(id)` gives the record that last set a seed's current conditions (the creating perfume, or the switch or rollback that last took effect on it, with the position inside that record); recall orders evaluation within a tier by it (spec section 3). A purge record that names records this instance applied while live makes it stale: replay the log again.

## Checkpoints (phase 2a)

```ts
import { pruneCheckpoints, replayNamespaceCheckpointed } from "./alaya/index.js";

const opts = { dir: cacheDir, every: 1024, keep: 2, key };   // key: >= MIN_KEY_BYTES, kept outside cacheDir
const { alaya, from, saved, discarded } = replayNamespaceCheckpointed(root, "demo", opts);
// after every purge whose record is not applied to `alaya` (another process, a host that does not keep it):
pruneCheckpoints(root, "demo", opts);
```

A checkpoint (`checkpoint.ts`) stores, for the first `count` records, the replay records and the projection's derived state (`Alaya.checkpointState()`, restored by `Alaya.restore()`). It is a cache, never a source of truth: a missing, damaged, truncated or unbound checkpoint is deleted and the log is replayed from scratch, with no error. A log that does not read cleanly throws exactly what `replayNamespace` throws.

- **Bound to the log prefix.** It records, per covered segment file, the byte length and sha256 of the covered part, and the header hash of the last covered record; the lines after it are read with the log reader's checks and chained to that hash. A purge rewrites lines into tombstones without changing any header hash, so the byte digests, not the head hash, are what notice it.
- **Key required.** A checkpoint is restored without recomputing the rules, so its content must be authenticated: every file carries HMAC-SHA256 under the host's `key` (at least `MIN_KEY_BYTES`). The key is what authenticates checkpoint content, so it must be kept out of the cache directory (anyone who can read it there can forge a projection). Without a key, `replayNamespaceCheckpointed` is `replayNamespace`: no checkpoint is read or written, and existing files are left alone; `pruneCheckpoints` without a key deletes every checkpoint, since it cannot tell which are genuine. `verifyLog` and `verifyProjection` never read checkpoints.
- **Purge.** A checkpoint covering a line a purge rewrote, or that a later purge record names while its tombstones are not written yet, is deleted, and so are partial files of failed writes. A stale projection is never checkpointed. Where the deletion happens:
  - at once, when the projection a checkpointed replay returned applies the purge record (`Alaya.onStale`; a failure there is left to the next prune or replay);
  - by `pruneCheckpoints`, which the host calls after any purge its returned projection does not apply; it throws when the directory cannot be read or such a file cannot be deleted;
  - by every checkpointed replay (a replay that cannot read the cache directory uses no checkpoint and writes none);
  - by the writer itself: each new checkpoint is checked against the log again right after it is written and deleted if a purge changed the log meanwhile, so a replay that read the log before a purge cannot leave a copy behind a prune that ran in between.

  Scope of the erasure guarantee: no checkpoint holds purged text once the purge has finished and either the returned projection applied its record or `pruneCheckpoints` returned. Between the purge and that moment, the cache (like the host's own memory) still holds it. The log writer (`src/log/`) does not call into this module.
- **Format.** `CHECKPOINT_FORMAT` must change whenever the projection's derived state or rules change; older checkpoints are then discarded. A checkpoint written with `audit` differing from the replay's is kept but not used.
- **Cost.** Loading reads every segment's bytes and hashes the covered part, parses the checkpoint (`JSON.parse`), and reads and applies only the later lines. On a generated log of 7053 records (989 seeds), with the checkpoint 64 records behind the end: full replay 1049 ms, from the checkpoint 83 ms (`test/alaya-checkpoint-bench.test.ts` with `PALMANAS_CHECKPOINT_BENCH_OPS=6000`).

## Verify

`verifyProjection(entries)` returns three groups:

- `findings`, the results the log layer's extension type knows, which `projectionVerifyExtension` adds to `verifyLog`:
  - `verdict_mismatch`: a stored dream verdict that the rules over the log prefix before the dream record do not give;
  - `cascade_mismatch`: live records proven to break a complete purge chain's closure (`rules.cascadeCheck`);
  - `cascade_unverifiable`: live records whose closure `cascadeCheck` cannot decide after the fact (an ambiguous reinforcement after a purged rewrite), named one by one, so an ambiguous purge never reads as plain ok;
  - `bad_switch_change`: a switch or rollback lists as applied a change the rules do not let take effect (spec section 2), which no purge in the log explains; like the ceilings, judged with the records unfinished purges name taken as tombstones;
- `ceilings`: `ceiling_too_high` (spec section 2: a logged ceiling above the lowest trust of the inputs still resolvable). `projectionVerifyExtension` adds these to `verifyLog`'s findings too. Like the closure, it is judged with the records unfinished purges name taken as tombstones (a half-written purge would otherwise turn a record that depends on a cleared one into an input the ceiling should have counted); verdicts are judged on the log as it is;
- `notEvaluated`: every check that was skipped, with the record and the reason. `projectionVerifyExtension` hands these to `verifyLog`, which reports them in its own `notEvaluated` with the extension's name. An empty `findings` means "checked and clean" only when `notEvaluated` is empty too. Skipped are:
  - verdicts and ceilings when replay refuses the log (a tombstone on a type that cannot be purged);
  - a verdict after a purge (purges never turn historical verdicts into mismatches), for one of two reasons: one of the change's own inputs (evidence, quotes, contradicts, checks) was purged (`input_purged`), or an earlier perfume or dream was purged, so the target seed's state at the dream record cannot be rebuilt (`lineage_uncertain`);
  - a switch or rollback entry the rules block when a purge can have changed that very judgment (`check: "switch"`): the change's own evidence was purged; its confirmation's verdict, request or reply was purged; or, for a target's version or existence and a rollback's seed, an earlier perfume or dream was purged. Any other purge does not silence the check;
  - the closure of an incomplete purge chain (missing parts);
  - for complete chains whose named records are not all tombstones yet, only those still-live records (each still-live perfume or dream is also named with `check: "ceiling"`, since its own ceiling is not judged): the union of them over every complete chain is taken as the tombstones it should be when each chain's closure is checked, so the records that depend on them are still judged, and no other purge counts them as live records pointing at it;
  - everything when the log has unreadable lines.

  Each of these except the two verdict skips and the switch skips comes with a log-layer result as well (`unauthorized_tombstone`, `incomplete_purge`, `malformed_line`).

An audit replay reports verdicts even when a purge left it stale: each verdict was recomputed at its own dream record, before the purge.

## Rules this module still restates

Everything else calls `src/rules.ts`. These remain because the reference rules do not export a function for them (changing `src/rules.ts` is outside this module); each has a cross-check test against the reference lineage replay (`cascadeCheck`) in `test/alaya-projection.test.ts`:

- the order of effects in a log: the write gate, reinforcement and its tie rule (the seed that entered the projection first; within one switch, the dream's `changes` order), the effect of a retract, and of a switch or rollback on seed versions. Both void a listed change whose evidence was retracted before its switch (N6). Two known divergences, both pinned by tests, both in the same direction:
  - switch: the lineage, which has no payloads for verdicts or confirmations, counts a change a switch lists even when its stored and recomputed verdicts differ or its confirmation is invalid; the projection does not apply it (verify reports `verdict_mismatch` for the first);
  - rollback: the lineage adds a version for every seed a rollback lists; the projection skips a seed changed since the switch it rolls back (spec section 7) and notes `rollback.skip`.

  In both the lineage over-counts, so it can miss but never invent a version-accounting finding. The lineage is not aligned yet;
- `trustOf`: reading a trust value from a payload (anything else counts as model).
