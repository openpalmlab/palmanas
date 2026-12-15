# MemPalace raw baseline (the `mempalace` arm of eval/longmemeval)

[MemPalace](https://github.com/MemPalace/mempalace) (MIT) is a third-party project and not part of palmanas: none of its code is copied here. It is installed into its own venv under the gitignored `eval/longmemeval/data/venv` and driven by `mempalace_raw.py` as a separate process; `npm run eval:lme -- run --arm mempalace --split <split>` calls it and scores its rankings with the same code as the palmanas arms.

## What "raw" means here

The default mode of MemPalace v3.3.0's `benchmarks/longmemeval_bench.py` (`build_palace_and_retrieve`, session granularity), followed step by step:

- one document per haystack session: all of its user turns joined by a newline; sessions without user turns are skipped;
- a fresh collection (`mempal_drawers`, deleted and recreated per question) on one shared in-memory ChromaDB client, with ChromaDB's default embedding (all-MiniLM-L6-v2);
- query = the question text, `n_results = min(50, documents)`; the documents not returned are appended in their original order.

The benchmark script is not part of the PyPI package; it is not downloaded or run. The script checks that `mempalace.__version__` is `3.3.0` and uses the ChromaDB that MemPalace 3.3.0 installs. It reads `eval/longmemeval/data/questions.jsonl` (the same conversion the palmanas arms read) and the committed `split.json`, and writes one line per question, `{"id", "ranking"}` (session ids in rank order), to `data/results/mempalace-<split>.rankings.jsonl`.

## Install (PyPI only)

MemPalace has been impersonated on look-alike domains, so install from PyPI only, with the hashed lock file. `requirements.txt` pins `mempalace==3.3.0` and every dependency, with the sha256 of every wheel of each pinned release from PyPI's JSON API:

```powershell
python -m venv eval/longmemeval/data/venv
```

```powershell
eval/longmemeval/data/venv/Scripts/python.exe -m pip install --require-hashes --only-binary=:all: --index-url https://pypi.org/simple -r eval/longmemeval/baselines/mempalace/requirements.txt
```

The lock was resolved on Windows with Python 3.12. Another platform may need a different set of packages (platform markers): regenerate it there with `python eval/longmemeval/baselines/mempalace/mempalace_raw.py lock`, which resolves `mempalace==3.3.0` with pip (wheels only, `https://pypi.org/simple`), refuses any file not served from `files.pythonhosted.org` and any resolved wheel whose hash PyPI does not list, and rewrites `requirements.txt`.

On first use ChromaDB downloads its ONNX model file into its own cache.
