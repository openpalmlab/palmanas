# conditions · 激活条件谓词语言 v0 / activation-condition language v0

Implements `spec/condition.schema.json` and `spec/README.md` section 3 (待众缘: a seed activates only when its conditions hold for the recall context).

```ts
import { parseConditions, prepareContext, evaluateConditions } from "./conditions/index.js";

const conds = parseConditions(seed.conditions);  // throws ConditionError(code, path) on anything outside v0
const ctx = prepareContext({ ns, session_tags, task_type, now: trace.ts, query, entities });  // once per recall
evaluateConditions(conds, ctx);                    // true / false; [] is true

// In recall: one budget per recall, seeds in a fixed order (e.g. ascending seed id).
const budget = createRecallBudget();               // MAX_RECALL_BUDGET work units, or a lower limit
evaluateSeed(conds, ctx, budget);                  // "active" | "inactive" | "budget_exhausted" | "seed_cap_exceeded"
```

`evaluate` / `evaluateConditions` / `evaluateSeed` only accept trees returned by the parser (checked through a private `WeakSet`), so an unvalidated object can never be evaluated. `evaluate` / `evaluateConditions` also accept a raw context, validated on each call; prepare it once when evaluating many seeds. `evaluateSeed` takes only a prepared context.

## Validation (fail closed)

| Rule | Code |
|---|---|
| Each node is a plain JSON object with exactly one own key (no symbol or non-enumerable keys, no class instances) | `not_object`, `arity` |
| Keys: `all` `any` `not` `ns` `session_tag` `task_type` `time` `keyword` `entity`; `time` holds only `from` / `to` | `unknown_field` |
| `all` / `any`: array of 1–16 children, no holes | `not_array`, `children` |
| Depth ≤ 8, root node at depth 1; checked before descending | `too_deep` |
| ≤ 64 nodes per condition (every `all` / `any` / `not` / atom counts once); checked while parsing | `too_many_nodes` |
| ≤ 16 conditions per seed list; each condition has its own depth / node limits | `too_many_conditions` |
| Tokens (`session_tag`, `task_type`, `keyword`, `entity`): string, 1–128 code points, non-empty matching form (a token made only of default-ignorable code points is rejected; the schema cannot express this, and older logs with such tokens replay them as `conditions.invalid`) | `not_string`, `token` |
| `ns`: `^[a-z0-9][a-z0-9-]{0,62}$` | `ns` |
| `from` / `to`: `YYYY-MM-DDTHH:MM:SS.sssZ` **and** a real proleptic-Gregorian date (no 02-30, no 02-29 in common years) | `ts` |
| `time` with neither bound | `time_empty` |
| Lone surrogates in any string | `invalid_unicode` |

The context is validated the same way: only `ns`, `session_tags`, `task_type`, `now`, `query`, `entities`; `ns` a slug, `now` a real timestamp, arrays of strings, no lone surrogates except in `query`. A missing field is allowed and makes the atoms that read it false.

**Malformed query text is repaired, not rejected.** Lone surrogates in `query` (a cut-off emoji in pasted text) are replaced with U+FFFD before anything else, so they cannot fail a whole recall. Conditions with lone surrogates are still rejected, as are lone surrogates in the other context strings.

## Evaluation

Pure: no regex built from input, no code execution, no model call, no clock, network or file access. `all` / `any` short-circuit left to right (this changes only the work done, never the result).

| Atom | True iff |
|---|---|
| `ns` | `ctx.ns` is present and code-point-equal (both are lowercase slugs) |
| `session_tag` | the tag's matching form is among the matching forms of `ctx.session_tags` |
| `task_type` | `ctx.task_type` is present and has the same matching form |
| `entity` | the entity's matching form is among the matching forms of `ctx.entities` |
| `time` | `ctx.now` is present and `from ≤ now < to`; a missing bound is open. Valid fixed-width UTC timestamps compare as strings |
| `keyword` | see below |

**Matching form** (`matchForm`): Unicode's `toNFKC_Casefold` with Unicode 15.0.0 data. Applied alike to `keyword`, `entity`, `session_tag` and `task_type` tokens and to the query, entities, session tags and task type of the context:

`form(s) = NFC(map NFKC_CF over each code point of NFD(s))`

`NFKC_CF` (DerivedNormalizationProps) combines compatibility decomposition, full case folding (no Turkic mappings) and removal of Default_Ignorable_Code_Point code points (soft hyphen, zero-width space and joiners, variation selectors, bidi controls, ...). The per-code-point table is generated into `fold-15.0.json` by `generate-fold.py` and pinned (version, counts, sha256, spot checks) by `test/conditions-fold.test.ts`. NFD and NFC come from the runtime; canonical decompositions of code points assigned in 15.0 are stable across Unicode versions. The form is stable, `form(form(s)) = form(s)`, checked over every code point. Consequences, each with a test vector in `test/conditions-eval.test.ts` or `test/conditions-fold.test.ts`:

- capital, medial and final sigma are one letter, so a capitalized Greek word ending in sigma matches its lowercase spelling with final sigma;
- sharp s, capital sharp s and `ss` are one form. A keyword whose matching form becomes ASCII is a whole-word keyword: a lone sharp s matches the word `ss`, and the German word for "street" (spelled with sharp s) matches that word but no longer a compound that starts with it. This was decided and accepted;
- capital I with dot above folds to `i` + U+0307 (combining dot above); dotless i does not fold to `i` (no Turkic rules);
- fullwidth letters, ligatures and the Kelvin sign fold to their plain letters; NFC and NFD spellings are equal; U+037A U+0301 gives U+0020 U+03AF.

`ns` is compared by exact code points: it is already a lowercase ASCII slug.

**Keyword matching.**
1. Lone surrogates in the query become U+FFFD; then the query is cut to its first 8192 code points (of the text as supplied, before normalization).
2. Keyword and query are each mapped to their matching form.
3. If the keyword's **matching form** consists only of ASCII letters and digits, it must occur as a whole word: neither neighbor is an ASCII letter or digit. This is implemented as membership in the set of maximal ASCII-alphanumeric runs of the query's matching form, which is equivalent. Non-ASCII letters are neighbors that do *not* block a match: `caf` matches `café`.
4. Otherwise it matches as a substring of the query's matching form (UTF-16 code units, which equals code points since neither side has lone surrogates), searched with KMP.

The NFKC_CF mapping is pinned to 15.0.0; NFD and NFC still come from the runtime's ICU, which only matters for code points assigned after 15.0 (spec/README.md section 9).

**`not` is two-valued, not fail-closed.** A false atom becomes true under `not`. That includes an atom that is false only because matching missed (two spellings of the same text that the matching form does not unify) or because the context lacks the value. A miss under `not` is therefore a false activation, not a safe default. That is why every text atom and every context value goes through the same matching form. Spellings it does not unify (dotless i vs `i`, text split by a space) still behave this way.

## Recall budget

Each recall gets one `RecallBudget` of at most `MAX_RECALL_BUDGET` = 2 × 10⁷ work units; a host may set a lower limit, never a higher one. Budgets are made only by `createRecallBudget`: the class carries a private field that `evaluateSeed` checks, the limit is read-only, and only `evaluateSeed` can charge it. A unit is one node visit or one substring-search step: exactly `Meter.nodes + Meter.steps`. `evaluateSeed` charges each seed its exact work. Each seed may spend at most `budget.seedCap` = max(floor(limit / 16), 65,536) units (`SEED_CAP_DIVISOR`, `MIN_SEED_CAP`; 1,250,000 at the default limit). A seed that would cross its cap while more than the cap is left gets `seed_cap_exceeded`: not activated (also under `not`), exactly the cap is charged, and later seeds are evaluated as usual. The cap is fixed from the limit when the budget is created and kept in a private field; there is no parameter to raise it, and `evaluateSeed` reads only the private field. When a seed would cross what is left of the limit, evaluation stops at that unit. That seed and every later seed of the recall get `budget_exhausted`, with no further work. `budget_exhausted` means "conditions false": never activated, also when the condition is a `not`. Recall records it in the trace. Recall must evaluate seeds in a fixed order, so each seed's outcome is a deterministic function of the seeds, the context and the limit; `src/recall` orders by the lower of content trust and condition author, then creation seq (spec section 3), so that an exhausted budget only drops the least trusted seeds. Lowering the limit lowers the cap: below about 1,048,576 it is the 65,536 floor, which can cut an honest condition with eight or more failing substring keywords on a long CJK query. Measured on Node 24: with the default limit, a recall of adversarial seeds (16 conditions × 58 failing substring keywords against 8192 CJK code points) stops 15 seeds at the per-seed cap, runs the 16th into the end of the budget and finishes after about 0.13 s (`test/conditions-budget.test.ts`).

## Cost bound

Let `E = 36` (`MAX_EXPANSION`). Measured over every code point with Unicode 15.0 data, the matching form of one code point is at most 18 UTF-16 units (U+FDFA); 36 leaves headroom for runtimes with newer NFKC data. `test/conditions-bounds.test.ts` re-measures it over every code point of the running ICU. If a normalized query ever exceeded `E × 8192` units, `prepareContext` would throw rather than evaluate.

- Parsing: O(1) per node, at most 64 nodes and depth 8 per condition (larger input is rejected at the first node over the limit), plus O(128·E) per keyword for normalization and the KMP table.
- Context preparation: O(8192·E) for the query, plus O(|session_tags| + |entities|).
- Evaluation of one condition: at most 64 node visits. Whole-word keywords and all other atoms are O(1) (set lookups, string compares of ≤ 128 code points). A substring keyword takes at most `2·|q|` KMP steps with `|q| ≤ 8192·E = 294,912` units.
- Worst case per seed: 16 conditions × 64 nodes = 1024 node visits and fewer than 1024 × 2 × 294,912 ≈ 6.0 × 10⁸ search steps. Measured: an adversarial seed (16 × 59 failing substring keywords against 8192 × U+FDFA) runs 1024 nodes / 1.47 × 10⁸ steps in about 0.9 s on Node 24; `meter` exposes both counters.
- Per recall: at most `MAX_RECALL_BUDGET` = 2 × 10⁷ units across all seeds (see "Recall budget"), plus context preparation.
