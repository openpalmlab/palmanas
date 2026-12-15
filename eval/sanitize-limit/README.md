# Line limit and voice of query sanitizing: a synthetic check

Query sanitizing (spec/README.md section 3) keeps the text before the chosen question on its line when that line is at most 250 code points (`SANITIZE_TAIL`), and judges a longer line by voice. This first checked whether another limit (300, 400, 500) would serve the rule's purpose better: keep the user's own framing, drop a pasted prompt or document. It then measures the voice signal that replaced length on longer lines. Free, no model, no download. Never run by `npm test` or CI; `test/recall-sanitize-limit.test.ts` covers its parts.

## Data

`cases.ts` builds 40 one-line queries (the length set): English and Chinese, two kinds, ten target lengths from 150 to 600 code points each (actual lengths 124–583). Each is context clauses followed by a question, all made up.

- `framing` (keep): the user's own account of their situation and of the earlier conversation.
- `pasted` (drop): a system prompt, instructions or clauses of a document pasted on the question's line.

`voice-cases.ts` adds 13 harder one-line queries (the voice set), English and Chinese, every one longer than 250 code points, each with the text retrieval should see:

- `mixed` (4): a prompt or numbered clauses pasted on the question's line, then the user's framing: keep the framing, drop the rest.
- `adversarial` (6): pasted text that speaks in the first person (a shop's prompt as "we", a landlord's letter, a building notice with 我司 / 我们): drop all of it.
- `framing` (3): the user's framing written without a first-person word (2), and one line of exactly 355 code points in the first person.

Labels follow the rule's purpose only. Nothing was tuned on, or labelled from, LongMemEval; its held-out questions were not looked at. Short pools are cycled to reach the longer targets, so long cases of the length set repeat clauses.

## Length study

Decision rule, set before measuring: change the limit only if a candidate keeps more `framing` cases than 250 **and** keeps no more `pasted` cases than 250 (no weaker protection against pasted text).

| limit | framing kept | pasted kept (leak) | correct |
| --- | --- | --- | --- |
| 250 | 6/20 | 7/20 | 19/40 |
| 300 | 9/20 | 8/20 | 21/40 |
| 400 | 12/20 | 12/20 | 20/40 |
| 500 | 16/20 | 16/20 | 20/40 |

Every larger limit keeps more framing only by keeping more pasted context: on one line, length does not tell the two apart. No candidate passes the rule, so the limit stays 250. Cases of at most 200 code points are never changed and count as kept at every limit.

## Voice

On a line longer than 250 code points, sanitizing walks back from the chosen sentence, stops at the first sentence that looks pasted (a role or order for the assistant, "the user", rule wording or a clause number or speaker label at the start, a quote mark at the start, code marks or a markup tag) and keeps the text from the earliest sentence passed that holds a first-person singular word (`I`, `me`, `my`, `mine`, `myself`; 我 outside 我们 / 我司 / ..., 咱). Lines of at most 250 code points are decided as before.

"Before" is the length-only rule at 250; on all 53 cases it gives exactly what `sanitizeQuery` gave before the voice signal (checked by running this file against that version). "After" is `sanitizeQuery` as shipped. Positive: some context before the question is kept. Precision: of the cases that keep context, how many should; recall: of the cases that should keep context, how many do; exact: the result is exactly the wanted text.

| set, rule | precision | recall | pasted leak | exact |
| --- | --- | --- | --- | --- |
| length set, before | 6/13 (46.2%) | 6/20 (30.0%) | 7/20 | 19/40 |
| length set, after | 20/27 (74.1%) | 20/20 (100.0%) | 7/20 | 31/40 |
| voice set, before | 0/0 (n/a) | 0/7 (0.0%) | 0/6 | 6/13 |
| voice set, after | 5/6 (83.3%) | 5/7 (71.4%) | 1/6 | 10/13 |
| both, before | 6/13 (46.2%) | 6/27 (22.2%) | 7/26 | 25/53 |
| both, after | 25/33 (75.8%) | 25/27 (92.6%) | 8/26 | 41/53 |

- The 355-code-point line was cut to its question before and keeps its framing after.
- The 7 pasted leaks of the length set are lines of at most 250 code points, decided by length as before.
- The one new leak is `en-adv-email`, a pasted letter whose first sentence speaks as "I" and carries no mark: the rule cannot tell it from the user. The other five adversarial cases are dropped: three because their first person is plural, two because a pasted-looking sentence sits next to the question.
- The two impersonal framing cases still lose their framing (no first-person word): the old behaviour.
- Two framing lines of the length set keep only part of their framing (`en-framing-400`, `en-framing-600`): they open with a sentence that has no first-person singular word ("Last week two of the plants ...", "We had compared ..."), which is dropped.

The adversarial cases were written before the rule was fixed. The first version also counted "we" / "our" / 我们; on this set it leaked 4 of the 6 adversarial cases, so the plural was dropped. That choice was made on this synthetic set; no LongMemEval split was used.
