# Drift eval

When long narrative material goes through palmanas, do consolidated seeds bind a line to the wrong speaker, place or order more often than the raw observations do? `validate` and `recall` are free and offline. **`run` makes paid calls.**

Run by hand, never by `npm test` or CI (the offline tests drive the same code against a fake endpoint). Needs Node >= 22.13 and `npm ci`; runs from the repository root.

```powershell
node eval/drift/run.mjs validate --corpus <file> --questions <file> [--regression <file>] [--aliases <file>]
```

```powershell
node eval/drift/run.mjs recall --corpus <file> --questions <file> [--regression <file>] [--aliases <file>] --out <dir outside the repo>
```

`--sample` instead of the input flags uses the invented sample in `sample/`: an original four-page comic script, a few subtitle lines and questions about them. The eval is meant for a private test set, so every input path and `--out` inside the repository is refused, and `--out` must be new or empty.

- `validate` checks every input and prints counts (per kind, not scorable, without a link) and ids. A problem names the record's id or line and the rule, never what the record says.
- `recall` writes each corpus record as one observation into a fresh namespace under `<out>/work`, recalls every linked question with `observed: "only"`, and reports R@5 and R@10 per kind, modality and stability. BM25, no dream. Query sanitizing is off: it is there for agents that paste prompts into a query, and would cut the items off an ordering question.

Exit codes: 0 done, 1 the inputs have problems, nothing was scored or a report needed redacting, 2 usage, 3 the cap stopped the run, 4 the run failed (what was finished is written), 5 the run finished but its results are incomplete: calls failed (`--resume` asks those again) or outputs could not be used.

## The paid run

```powershell
node eval/drift/run.mjs run --paid --corpus <file> --questions <file> --base-url https://<gateway>/v1 --allow-external-llm --model <dream-model> --answer-model <model> --answer-price-in <usd> --answer-price-out <usd> --judge-model <model> --judge-price-in <usd> --judge-price-out <usd> --key-env GW_KEY --price-in <usd-per-MTok-in> --price-out <usd-per-MTok-out> --max-usd <cap> --out <dir outside the repo>
```

Try it first with `run --sample --dry-run --max-usd 1 --out <dir>`: a built-in fake endpoint, nothing sent. The endpoint, key, price, consent and cap flags are the acceptance harness's and follow its rules (`eval/acceptance/README.md`): `--max-usd` has no default, each request's worst case (its bytes as input tokens, the full output limit) is reserved before it is sent, and nothing is retried. Every request of all three roles goes through the one cap. Besides the cap, `run` needs `--paid` on the command line (not in a config file) unless it is a dry run. The answerer defaults to the dream's model and the judge to the answerer's, prices included; a role with a model of its own needs its own `--answer-price-in/-out` or `--judge-price-in/-out`, since the cap means nothing with an unknown price.

The cost of a call is the usage the endpoint reports. A call answered without usage, or with 0 input or 0 output tokens, is charged at its full worst case instead, and the summary says how many there were and what they add up to. It also says when an endpoint gave more output than the limit it was sent. An endpoint that reports too few tokens, but not 0, cannot be noticed here: for the first run against a new endpoint use few questions and `--concurrency 1`, so that calls and bill entries come in the same order, and compare the cost in the summary with the bill before a large run.

When the cap stops a run, what was answered is scored and written, and the summary, the terminal and `incomplete` in `results.json` say how many answers are missing and in which rounds and arms.

1. **Round 0**: the observations. Rounds 1 to the last of `--rounds` (default `0,1,2,4`): the dream reads the whole corpus in batches of about `--batch-bytes` (default 65536), each with the active seeds that cite its records. A later round reads the observations again; palmanas has no round over seeds alone, since a change must cite observations in the data it was given.
2. **State**: after each round the log is copied to `<out>/work/states/r<n>`, and its digest is reported. All arms of a round read that copy. Dreams are not repeatable, so rates of two runs are rates of two states.
3. **Arms**: `observed` off (seeds), also (both, up to `--k` of each), only (observations). `recall` writes no trace, so arms cannot influence each other.
4. **Answerer**: gets the question, the fields to fill in and the recalled texts; never the gold answer, the evidence or the question's unit. With nothing recalled no call is made and every field is missing. Identical requests (observations do not change between rounds) are asked once and share the answer; after a failed call the next arm asks for itself, under the cap like any other call.
5. **Judge**: only where the rules above need one. It gets the question, the right value, the evidence note and the answer, not the arm.

`--resume <earlier out>` with a new `--out` goes on from an earlier run, also one that was killed: finished batches, answers and judgements are not paid for again, failed calls are asked again, and the cap covers the earlier spending too (a call cut off by the kill counts at its worst case). Everything that changes a request, its price or what is compared must be as it was, or the resume is refused with the names of what differs: the input files, `--base-url`, `--dry-run`, the models, prices and output limits of all three roles, `--max-completion-tokens`, `--reasoning-effort`, `--k`, `--batch-bytes`, `--seed` and the prompts. `--rounds` may get more rounds at its end (`0,1,2` to `0,1,2,4`): what the earlier rounds have is kept as it is and only the new ones are paid for; taking rounds away or putting one in between is refused. `--max-usd`, `--timeout-ms`, `--concurrency` and `--key-env` may change. 

A run holds its `<out>/work` with a `LOCK` file from start to end, and a resume holds the earlier run's as well. While that process is alive, or when that cannot be told, a second run or resume on the same directory is refused and sends nothing. The lock of a killed run is recognised by its process being gone. If its process number has gone to another program meanwhile, the resume is refused too: the message names the files to delete once you are sure that the run is over. A resume that is cut off while it copies the earlier run leaves a directory that cannot be resumed; resume from the earlier run again.

A dream batch whose call failed at the endpoint stops the run; one whose output was unusable is recorded as failed and the run goes on, so look at "failed batches" before reading a rate (truncated: lower `--batch-bytes` or raise `--max-tokens`).

Other flags: `--k` (10), `--concurrency` (4, answers and judgements only), `--answer-max-tokens` (2048, judge too), `--seed` (bootstrap).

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

**Page references** (`img`, `page`, and the page an answer gives) are read by one rule: a bare number (`12`, `012.jpg`), or the number marked by `img`, `image`, `page`, `pg`, `p` or 页 (`img_045.jpg`, `page_0123`, `123 img_045 tile 01`), with an optional tile after it (`img_012_03`, `p02_t01`, `12 (tile 3)`) and an optional page count (`page 12 of 40`), which is ignored. `page no. 12` is a marker too. The answerer is asked for an integer only. Several numbers without a marker, two pages or a range are not guessed at: the question is not scorable. So is an order whose labels repeat.

**Link to the corpus.** `gold`, a list of corpus ids, says which records hold the answer. Without it, a record is linked when it is in the question's `unit` and the question's `evidence` (an object or a list) points at it: `path` ends with the record's `image`, or `srt_index` (a whole number or a list of them) is its `order`. A question with neither is counted and left out of the recall measurement; nothing is guessed.

**Regression set** (`--regression`): the same format plus `drifted_answer`, a list. It was chosen because it once went wrong, so it is always reported on its own. A wrong value counts as a "known error" when it repeats an entry of that list in the same field: a string (the speaker, line, nature or answer), an object with the keys of `answer` (`{"chapter": 3, "img": "p04"}`, `{"order": [...]}`), or for an order question the wrong order itself (`"CAB"`). A page or an order repeats when the rules below would call it `correct` against the wrong one. A field in which an entry agrees with the right answer is not an error, and a location without a chapter means the right chapter. An entry that holds no readable wrong value of a scored field is counted in every report (`known_errors.unreadable`) and listed by `validate`.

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
- **Location**: chapter and page both exact. Chapters compare as words and numbers with their separators (1-11 is neither 11-1 nor 111). Only words that say "chapter" are ignored (chapter, chap, ch, episode, ep, unit, no, 第, 话, 章, 集, 回, 节): "7" is "chapter 007" and "第7话", but not "extra 7", "番外7" or "7: The Lid"; the page is read as described under Inputs, and one that cannot be read is `missing`. The right chapter one page off is `drifted` and also counted as `near`. A wrong chapter is `drifted` whatever the page; a missing half is `missing`.
- **Order**: the full order exact, plus Kendall's tau over the items both orders hold. An item the question does not have is `invented`; an item named twice makes the order `drifted`; items left out with none out of place is `missing`.
- **Quoted line**: identical once normalized is `correct`. What stands between two digits is compared by what it can mean:

  | between the digits | example | |
  | --- | --- | --- |
  | a pause in both (`、 , ; ! ? 。 ...` or a space) | 3！2！1！ and 3, 2, 1; 5、6个人 and 5,6个人 | `correct` |
  | the same digits, but a reader must say whether the same numbers: a pause or a digit group (`, .` or a space before exactly three digits) against nothing, or two different separators | 10,000 and 10000; 3！2！1！ and 321; 5-6 and 5、6; 1.5 and 1-5 | judge |
  | another separator against nothing, or the digits put together otherwise | 1.5 and 15; 1-11 and 11-1 | as any other difference |

  A character error rate up to 0.15 goes to the judge. Above it the line is `drifted` when it is within 0.5 of the right line or 0.3 of any corpus line, else `invented`.
- **Speech nature**: exact, from a closed list.
- **Plot and scene**: identical once normalized is `correct`; anything else goes to the judge.

`failed` (no usable answer) and `unjudged` rows are outside every rate and counted. The rate compared is **wrong of given**: `drifted` plus `invented` over the values given, so an arm that says less is not rewarded or punished for it. Two arms are compared only on questions where both gave a value. Intervals are 95% percentile bootstrap, 2000 resamples of whole units (questions of one chapter are not independent), seeded.

## Results

`results.json` (ids, labels, ranks, counts, tokens, cost, models, the commit) and `summary.md` go to `--out`. Before they are written, every string but the ids is scanned for the texts of the inputs, what the models wrote and the key, and a hit is replaced and turns the exit code to 1. ASCII texts under 8 characters are not looked for, since they occur in any report by chance; the reports themselves are plain ASCII, so a text in another script is found at any length. `<out>/work` holds the logs with the corpus in them, and the models' answers: keep it as private as the input.
