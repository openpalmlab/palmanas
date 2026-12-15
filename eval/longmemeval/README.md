# LongMemEval recall eval (phase 3 control: palmanas recall vs MemPalace raw)

Session-level retrieval recall of palmanas `recall` (observed column) and of [MemPalace](https://github.com/MemPalace/mempalace) v3.3.0 in raw mode, on the same LongMemEval questions and the same fixed split. Free: no LLM call, local CPU only. It is never run by `npm test` or CI; `test/eval-lme.test.ts` covers its parts on a 3-question synthetic dataset.

**This measures retrieval recall only. Question answering accuracy is not measured (未测问答准确率).** A recall number is not an answer accuracy and must not be reported as one.

## Data

[LongMemEval](https://github.com/xiaowu0162/LongMemEval) S, cleaned (`xiaowu0162/longmemeval-cleaned`, MIT, a public research dataset): 500 questions, each with a haystack of 38–62 chat sessions. The file is pinned by Hugging Face revision and by sha256 (`data.ts`: `LME_REVISION`, `LME_SHA256`); any other content is refused before it is kept. Everything downloaded or produced goes under `eval/longmemeval/data/` (gitignored): the raw file, `questions.jsonl` (the conversion every arm reads), the MemPalace venv and the results. Only code, `split.json` (question ids) and this README are in the repository.

## Discipline

- **Fixed split.** `split.json`: the 500 question ids, seeded shuffle (seed 20261208, `split.ts`), 50 `tune` and 450 `holdout`. It depends on the id set only, and `npm run eval:lme -- split` checks it against the data. **Tune parameters on `tune` only; report scores on `holdout` only.** Never pick a setting by looking at holdout numbers.
- **Metrics.** R@5 and R@10, recall_any (some gold session in the top k) and recall_all (every gold session in the top k), as MemPalace's `longmemeval_bench.py` defines them, over all questions and per question type. Gold = `answer_session_ids`.
- **Saturation.** A question whose rankable sessions (distinct, with at least one user turn) number k or fewer is excluded from R@k and counted as `excluded`: its top k would cover the whole haystack. In LongMemEval S every question has at least 38 sessions, so nothing is excluded at k = 5 or 10; the rule is there for smaller sets.
- **Abstention questions** (`_abs`, 30 of 500) are scored like the others, as MemPalace's benchmark does (they do have evidence sessions), and are also shown as their own group.
- **Recall and QA apart.** Every summary says QA accuracy was not measured. Results files stay in `data/` and are not committed; reported numbers go into the [Results](#results) section, holdout only, with the commit, date and environment they were measured on.

## Arms

| arm | what is indexed | retrieval |
| --- | --- | --- |
| `palmanas-bm25` | per question, a fresh namespace in a temporary directory; every user turn observed in order as one observation (channel `user`, input mode `typed`, the session as the observation's session) | `recall` with `observed: "only"`, query = the question text, `limit` and `candidates` 256 (a haystack has 197–305 user turns); default BM25. The session ranking is the distinct sessions of the returned observations, in order |
| `palmanas-fused` | the same | the same plus `embeddings`: an `EmbeddingCache` over a local embedder, all-MiniLM-L6-v2 (ONNX, CPU) through ChromaDB's default embedding function in the MemPalace venv (`minilm_embed.py`, `embed.ts`): the same model as the MemPalace arm. One recall embeds at most 256 texts, so a question with more user turns first runs extra recalls with the same query until every observation has its vector (`warm_recalls`); only the last recall is scored. If the embedder fails the run stops instead of silently falling back to BM25 |
| `mempalace` | MemPalace v3.3.0 raw mode (see `baselines/mempalace/README.md`): one document per session, its user turns joined | ChromaDB default embedding, top 50, then the rest in original order |

The palmanas arms use `recall`'s defaults otherwise, query sanitizing included (`src/recall/README.md`, "Query sanitizing"): a question longer than 200 code points is retrieved by its last question or sentence, together with the text before it on its line when that line is at most 250 code points. Each result line records the rule applied (`info.sanitized`: `none`, `last_question`, `last_sentence` or `tail`). MemPalace raw queries with the whole question.

Both palmanas arms and MemPalace raw index user turns only (assistant turns are not observed), so all arms see the same text. Differences that remain, by design: palmanas retrieves per turn (one observation per record, `src/recall/README.md`, "The observed column"), MemPalace per session; MiniLM reads at most 256 word pieces of a text, which cuts a whole MemPalace session document much more than a single turn. A user turn longer than the log's 65,536-code-point content limit becomes consecutive observations of the same session (`split_turns` in the results; 0 or a handful of turns in S). Turns with empty content are skipped.

In the fused arm all observations are typed user messages, so recall's fusion rule "user-tier keyword hits are kept first" applies to every keyword hit: vectors add candidates after the BM25 hits and, since `rrf@2`, reorder the hits among themselves by weighted RRF (the `kwfirst-wrrf-v4` rule below). That is the shipped behavior of `recall`, measured as is. Under the earlier rule (`rrf@1`, hits in keyword order) the fused ranking differed from BM25 only below the last keyword hit.

## Fusion study

`npm run eval:lme -- fusion --split tune` (`fusion.ts`) compares fusion rules offline, without changing `recall`. Per question it builds the same log as the palmanas arms and takes the two lists the observed column fuses: BM25 over the sanitized question (cut to 256) and the cosine ranking of the MiniLM vectors (scores above 0, cut to 256). Rules: `bm25` and `vector` alone; `current` (recall's rule up to `rrf@1`: keyword hits first, in keyword order, then RRF); `rrf` (plain RRF, k = 60); `wrrf-v<w>` (RRF with weight w on the vector list); `kwfirst-score<a>` and `kwfirst-cover<b>` (only keyword hits scoring at least a times the top BM25 score, or holding at least the share b of the query's terms, go first); `kwfirst-rrf` and `kwfirst-wrrf-v<w>` (every keyword hit still ahead of every other candidate, ordered among themselves by RRF or weighted RRF; `kwfirst-wrrf-v4` is recall's rule since `rrf@2`). Here every observation is user tier, so the `kwfirst-` rules keep recall's guarantee and `kwfirst-wrrf-v<w>` ranks like `wrrf-v<w>`. Vectors are kept per question in `data/vectors/`, so a second run embeds only new query texts. `--no-sanitize` retrieves by the whole question. It writes `data/results/fusion-<split>[-nosan]-<rule>.jsonl` and `fusion-<split>[-nosan].md`. Checked on the tune split: its `bm25` rule ranks exactly like the `palmanas-bm25` arm and its `current` rule exactly like the `palmanas-fused` arm under `rrf@1` (the first 50 sessions of all 50 questions). Since `rrf@2`, its `kwfirst-wrrf-v4` rule ranks exactly like the `palmanas-fused` arm on both splits (first 50 sessions and scores of all 50 tune and all 450 holdout questions).

## Results

**Retrieval recall only. Question answering accuracy is not measured (未测问答准确率).**

Measured on 2026-12-15 at commit `73c80b6` of `main`, on the 450 `holdout` questions; nothing was tuned on holdout.

- **Data**: LongMemEval S cleaned, Hugging Face revision `98d7416c24c778c2fee6e6f3006e7a073259d48f`, file `longmemeval_s_cleaned.json`, sha256 `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442` (277,383,467 bytes; `data.ts`).
- **Split**: `split.json` (seed 20261208), 50 `tune` / 450 `holdout`; `npm run eval:lme -- split` reported that it matches the data.
- **Arms**: as in [Arms](#arms). palmanas uses `recall`'s defaults, query sanitizing and fusion rule `kwfirst-wrrf-v4` (`rrf@2`) included. MemPalace 3.3.0 raw mode, chromadb 1.5.9.
- **Environment**: Windows 10 Pro, Intel Core i9-14900K, CPU only; Node 24.20.0; Python 3.12.9 in the venv for MemPalace and the MiniLM embedder.
- **Wall time** of this run: `palmanas-bm25` 11 s, `mempalace` 3,000 s, `palmanas-fused` 12,073 s. The machine was running other jobs at the same time, so these are far above the unloaded times in [Running it](#running-it); they say nothing about the methods.
- **Excluded questions**: none (every question has more than 10 rankable sessions).

Groups are question types; `abstention` is the 29 `_abs` questions of holdout across types (they are also counted in their type).

### R@5 recall_any

| group | n | palmanas-bm25 | palmanas-fused | mempalace |
| --- | --- | --- | --- | --- |
| all | 450 | 0.931 | 0.971 | 0.969 |
| knowledge-update | 72 | 1.000 | 1.000 | 1.000 |
| multi-session | 120 | 0.942 | 0.975 | 0.992 |
| single-session-assistant | 48 | 0.938 | 0.958 | 0.979 |
| single-session-preference | 25 | 0.640 | 0.960 | 0.960 |
| single-session-user | 64 | 0.984 | 0.953 | 0.938 |
| temporal-reasoning | 121 | 0.909 | 0.967 | 0.942 |
| abstention | 29 | 0.897 | 0.931 | 0.966 |

### R@5 recall_all

| group | n | palmanas-bm25 | palmanas-fused | mempalace |
| --- | --- | --- | --- | --- |
| all | 450 | 0.773 | 0.882 | 0.849 |
| knowledge-update | 72 | 0.944 | 0.986 | 0.958 |
| multi-session | 120 | 0.583 | 0.817 | 0.758 |
| single-session-assistant | 48 | 0.938 | 0.958 | 0.979 |
| single-session-preference | 25 | 0.640 | 0.960 | 0.960 |
| single-session-user | 64 | 0.984 | 0.953 | 0.938 |
| temporal-reasoning | 121 | 0.711 | 0.802 | 0.752 |
| abstention | 29 | 0.621 | 0.793 | 0.724 |

### R@10 recall_any

| group | n | palmanas-bm25 | palmanas-fused | mempalace |
| --- | --- | --- | --- | --- |
| all | 450 | 0.964 | 0.987 | 0.982 |
| knowledge-update | 72 | 1.000 | 1.000 | 1.000 |
| multi-session | 120 | 0.967 | 0.992 | 1.000 |
| single-session-assistant | 48 | 0.958 | 0.958 | 0.979 |
| single-session-preference | 25 | 0.880 | 0.960 | 0.960 |
| single-session-user | 64 | 0.984 | 0.969 | 0.969 |
| temporal-reasoning | 121 | 0.950 | 1.000 | 0.967 |
| abstention | 29 | 0.931 | 0.966 | 0.966 |

### R@10 recall_all

| group | n | palmanas-bm25 | palmanas-fused | mempalace |
| --- | --- | --- | --- | --- |
| all | 450 | 0.864 | 0.951 | 0.931 |
| knowledge-update | 72 | 0.986 | 1.000 | 1.000 |
| multi-session | 120 | 0.758 | 0.942 | 0.875 |
| single-session-assistant | 48 | 0.958 | 0.958 | 0.979 |
| single-session-preference | 25 | 0.880 | 0.960 | 0.960 |
| single-session-user | 64 | 0.984 | 0.969 | 0.969 |
| temporal-reasoning | 121 | 0.793 | 0.917 | 0.901 |
| abstention | 29 | 0.724 | 0.966 | 0.897 |

**Reading these numbers.** On R@5 recall_any the fused arm and MemPalace raw are close overall (0.971 vs 0.969); fused is ahead on recall_all (0.882 vs 0.849 at R@5), MemPalace on multi-session and single-session-assistant recall_any. BM25 alone trails most on single-session-preference (R@5 recall_any 0.640). These are recall numbers on one public benchmark; they are not answer accuracy and do not show that either system answers better.

**Reproducing.** With the data prepared and the MemPalace venv installed as in [Running it](#running-it):

```powershell
npm run eval:lme -- run --arm palmanas-bm25 --split holdout; npm run eval:lme -- run --arm mempalace --split holdout; npm run eval:lme -- run --arm palmanas-fused --split holdout; npm run eval:lme -- compare --split holdout
```

`compare` writes the tables above to `data/results/compare-holdout.md`. Retrieval is deterministic for a given commit, data file and package versions; a later change to `recall` (sanitizing, fusion) changes the palmanas columns, so report numbers together with the commit they were measured on.

## Running it

Needs Node >= 22.13 and `npm ci`; Python 3.12 for the MemPalace venv (also used by the fused arm). From the repository root:

```powershell
npm run eval:lme -- prepare
```

downloads the pinned file (about 277 MB), verifies its sha256 and writes `data/questions.jsonl`. `--from <file>` takes a local copy instead (verified the same way).

MemPalace venv (PyPI only, hashes required, wheels only):

```powershell
python -m venv eval/longmemeval/data/venv
```

```powershell
eval/longmemeval/data/venv/Scripts/python.exe -m pip install --require-hashes --only-binary=:all: --index-url https://pypi.org/simple -r eval/longmemeval/baselines/mempalace/requirements.txt
```

(macOS / Linux: `eval/longmemeval/data/venv/bin/python`.) On first use ChromaDB downloads its ONNX MiniLM model file (ChromaDB's own download, into its cache).

Arms, on the tune split while tuning and on holdout for reported scores:

```powershell
npm run eval:lme -- run --arm palmanas-bm25 --split holdout
```

```powershell
npm run eval:lme -- run --arm mempalace --split holdout
```

```powershell
npm run eval:lme -- run --arm palmanas-fused --split holdout
```

```powershell
npm run eval:lme -- compare --split holdout
```

Each `run` writes `data/results/<arm>-<split>.jsonl` (one line per question: id, type, abstention, rankable sessions, gold, the first 50 sessions of the ranking, the scores or why a question was excluded, and arm counters), `.summary.json` and `.summary.md`, and prints the summary with the wall time. `compare` puts the arms already run on a split side by side (`data/results/compare-<split>.md`). `--limit N` runs only the first N questions of a split (palmanas arms; for quick checks, never for reported scores). `--python <path>` picks another interpreter for the MemPalace and embedder processes.

Measured once on one desktop machine (Windows, CPU only), 450 holdout questions: `palmanas-bm25` about 6 s, `mempalace` about 6 min, `palmanas-fused` about 20 min (both dominated by MiniLM on the CPU; the fused arm embeds every user turn, about 245 per question, where MemPalace embeds one document per session). Your numbers will differ.
