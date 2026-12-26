# Drift eval

When long narrative material goes through palmanas, do consolidated seeds bind a line to the wrong speaker, place or order more often than the raw observations do? This eval holds the parts of the answer that cost nothing: the input checks, the recall measurement over the raw observations, and the scoring rules for answers. **Not here yet**: the dream rounds, the answerer, the judge and the run that ties them together. `score.ts` is what they will be scored with; today only the tests (`test/eval-drift.test.ts`) call it.

Run by hand, never by `npm test` or CI. Needs Node >= 22.13 and `npm ci`; runs from the repository root. No network, no key, no environment variable.

```powershell
node eval/drift/run.mjs validate --corpus <file> --questions <file> [--regression <file>] [--aliases <file>]
```

```powershell
node eval/drift/run.mjs recall --corpus <file> --questions <file> [--regression <file>] [--aliases <file>] --out <dir outside the repo>
```

`--sample` instead of the input flags uses the invented sample in `sample/`: an original four-page comic script, a few subtitle lines and questions about them. The eval is meant for a private test set, so every input path and `--out` inside the repository is refused, and `--out` must be new or empty.

- `validate` checks every input and prints counts (per kind, not scorable, without a link) and ids. A problem names the record's id or line and the rule, never what the record says.
- `recall` writes each corpus record as one observation into a fresh namespace under `<out>/work`, recalls every linked question with `observed: "only"`, and reports R@5 and R@10 per kind, modality and stability. BM25, no dream. Query sanitizing is off: it is there for agents that paste prompts into a query, and would cut the items off an ordering question.

Exit codes: 0 done, 1 the inputs have problems, no question is linked or a report needed redacting, 2 usage.

## Inputs

All files are UTF-8; the first three are JSONL.

**Corpus** (`--corpus`), one record per speech bubble or shot, in reading order. Unknown fields are refused.

| field | |
| --- | --- |
| `id` | unique; 1 to 128 letters, digits and `._:#/-` |
| `unit` | chapter or scene range |
| `order` | integer, unique within the unit. For subtitles, the subtitle index |
| `occurred_at` or `sequence` | exactly one. A `YYYY-MM-DDTHH:MM:SS.sssZ` time, or an integer n that stands for n minutes after 2000-01-01 |
| `text` | the words, or what the shot shows |
| `speaker`, `listener`, `place` | optional; like `unit` and `image`, at most 1024 characters |
| `image` | optional reference such as `p02_t01`, kept as text only. An absolute path is refused, since the text is stored and may later be sent to a model |

The observation is `[unit 1 | order 2 | image p01_t02 | place pottery yard] Osk -> Wren: "..."`, on the `file` channel (a transcript is not something the user said, so it must not become a belief about the user), with one session per unit.

**Questions** (`--questions`): `id`, `unit`, `modality` (`text`, `audio`, `image`, `video`, `plot`), `kind`, `stability` (`volatile`, `control`), `prompt`, `answer`, optional `evidence` and `gold`; `source`, `confidence` and `cause` are accepted and not used. Other fields are counted and ignored. What is scored depends on the kind; a question whose answer lacks it counts as not scorable:

| kind | read from `answer` | scored field |
| --- | --- | --- |
| `quote_speaker` | `speaker`, optional `listener` (`line` is not scored: the question quotes it) | `speaker`, `listener` |
| `audio_speaker` | `speaker` | `speaker` |
| `locate` | `chapter` (else the question's `unit`), `img` or `page` | `location` |
| `beat_order`, `scene_order` | `order`, two or more labels | `order` |
| `quote_text` | `line` or `answer` | `line` |
| `speech_nature` | `nature` or `answer` | `nature` |
| `plot`, `line_scene` | `answer` or `scene` | `answer` |

**Page references** (`img`, `page`, and the page an answer gives) are read by one rule: a bare number (`12`, `012.jpg`), or the number marked by `img`, `image`, `page`, `pg`, `p` or 页 (`img_045.jpg`, `page_0123`, `123 img_045 tile 01`), with an optional tile after it (`img_012_03`, `p02_t01`). Several numbers without a marker, two pages or a range are not guessed at: the question is not scorable. So is an order whose labels repeat.

**Link to the corpus.** `gold`, a list of corpus ids, says which records hold the answer. Without it, a record is linked when it is in the question's `unit` and the question's `evidence` (an object or a list) points at it: `path` ends with the record's `image`, or `srt_index` (a whole number or a list of them) is its `order`. A question with neither is counted and left out of the recall measurement; nothing is guessed.

**Regression set** (`--regression`): the same format plus `drifted_answer`, a list. It was chosen because it once went wrong, so it is always reported on its own.

**Aliases** (`--aliases`): a JSON object of name to person id. Names compare after normalization. Without the file every spelling is its own person.

## Scoring

Each field of an answer gets one label. *Normalized* means NFKC (full and half width become one), lower case, without punctuation, symbols and white space, except between two digits (1.5 is not 15). Traditional and simplified characters are not merged.

| label | |
| --- | --- |
| `correct` | the source's value |
| `drifted` | another value |
| `missing` | no value, or "unknown" and the like |
| `invented` | a value the source does not have at all |

- "Maybe X", "X?" and "可能是 X" give the value X, unless the value as it stands is already right. Quoted lines are compared as they are: there a hedge is one of the words.
- **Speaker, listener**: the same person id. A name nobody has goes to the judge, because it may describe an unnamed person fairly. Speaker and listener exchanged are both `drifted` and also counted as `swapped`.
- **Location**: chapter and page both exact. Chapters compare as words and numbers with their separators (1-11 is neither 11-1 nor 111; "7" is "chapter 007"); the page is read as described under Inputs, and one that cannot be read is `missing`. The right chapter one page off is `drifted` and also counted as `near`. A wrong chapter is `drifted` whatever the page; a missing half is `missing`.
- **Order**: the full order exact, plus Kendall's tau over the items both orders hold. An item the question does not have is `invented`; an item named twice makes the order `drifted`; items left out with none out of place is `missing`.
- **Quoted line**: identical once normalized is `correct`. A character error rate up to 0.15 goes to the judge. Above it the line is `drifted` when it is within 0.5 of the right line or 0.3 of any corpus line, else `invented`.
- **Speech nature**: exact, from a closed list.
- **Plot and scene**: identical once normalized is `correct`; anything else goes to the judge.

`failed` (no usable answer) and `unjudged` rows are outside every rate and counted. The rate compared is **wrong of given**: `drifted` plus `invented` over the values given, so an arm that says less is not rewarded or punished for it. Two arms are compared only on questions where both gave a value. Intervals are 95% percentile bootstrap, 2000 resamples of whole units (questions of one chapter are not independent), seeded.

## Results

`results.json` (ids, ranks, counts, the commit) and `summary.md` go to `--out`. Before they are written, every string but the ids is scanned for the texts of the inputs, and a hit is replaced and turns the exit code to 1. ASCII texts under 8 characters are not looked for, since they occur in any report by chance; the reports themselves are plain ASCII, so a text in another script is found at any length. `<out>/work` holds the log, with the corpus in it: keep it as private as the input.
