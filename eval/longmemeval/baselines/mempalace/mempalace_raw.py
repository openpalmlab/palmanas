"""MemPalace v3.3.0 raw-mode session ranking on LongMemEval (the mempalace arm of eval/longmemeval).

MemPalace (MIT) is a third-party project: none of its code is copied here. This script runs in its own venv
(requirements.txt, PyPI only, hashes required) and follows the procedure of the default ("raw") mode of MemPalace
v3.3.0's benchmarks/longmemeval_bench.py, build_palace_and_retrieve at session granularity:

  * one document per haystack session: its user turns joined by "\\n" (sessions without user turns are skipped);
  * a fresh collection on one shared in-memory ChromaDB client, ChromaDB's default embedding (all-MiniLM-L6-v2);
  * query = the question text, n_results = min(50, documents); the documents not returned are appended in their
    original order.

The benchmark script itself is not in the PyPI package; it is not downloaded or run here.

  rank  --questions Q.jsonl --split-file split.json --split tune|holdout|all --out rankings.jsonl
        One line per question: {"id": ..., "ranking": [session ids in rank order]}. Scoring is done by the Node side
        (eval/longmemeval/metrics.ts) so every arm is scored by the same code.
  lock  Rewrite requirements.txt: resolve mempalace==3.3.0 with pip (wheels only, PyPI only), refuse any file not
        served from files.pythonhosted.org, and take every wheel's sha256 of each pinned release from PyPI's JSON API.
"""

import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request

MEMPALACE_VERSION = "3.3.0"
N_RESULTS = 50
HERE = os.path.dirname(os.path.abspath(__file__))
REQUIREMENTS = os.path.join(HERE, "requirements.txt")
PYPI_FILES_HOST = "files.pythonhosted.org"


def check_version() -> None:
    import mempalace

    got = getattr(mempalace, "__version__", None)
    if got != MEMPALACE_VERSION:
        sys.exit(f"mempalace {MEMPALACE_VERSION} required, found {got!r}: install requirements.txt into this venv")


def selected_ids(split_file: str, split: str):
    if split == "all":
        return None
    with open(split_file, encoding="utf-8") as f:
        s = json.load(f)
    return set(s[split])


def rank(args) -> int:
    check_version()
    import chromadb

    ids = selected_ids(args.split_file, args.split)
    client = chromadb.EphemeralClient()
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    n = 0
    t0 = time.time()
    with open(args.questions, encoding="utf-8") as fin, open(args.out, "w", encoding="utf-8", newline="\n") as fout:
        for line in fin:
            if not line.strip():
                continue
            q = json.loads(line)
            if ids is not None and q["id"] not in ids:
                continue
            corpus, corpus_ids = [], []
            for s in q["sessions"]:
                user_turns = [t["content"] for t in s["turns"] if t["role"] == "user"]
                if user_turns:
                    corpus.append("\n".join(user_turns))
                    corpus_ids.append(s["id"])
            ranking = []
            if corpus:
                try:
                    client.delete_collection("mempal_drawers")
                except Exception:
                    pass
                col = client.create_collection("mempal_drawers")
                col.add(documents=corpus, ids=[f"doc_{i}" for i in range(len(corpus))], metadatas=[{"corpus_id": c} for c in corpus_ids])
                res = col.query(query_texts=[q["question"]], n_results=min(N_RESULTS, len(corpus)), include=["distances", "metadatas"])
                order = [int(r[4:]) for r in res["ids"][0]]
                seen = set(order)
                order += [i for i in range(len(corpus)) if i not in seen]
                ranking = [corpus_ids[i] for i in order]
            fout.write(json.dumps({"id": q["id"], "ranking": ranking}) + "\n")
            n += 1
            if args.verbose:
                print(f"[{n}] {q['id']}", file=sys.stderr)
    print(f"mempalace raw: ranked {n} questions in {time.time() - t0:.1f} s -> {args.out}", file=sys.stderr)
    if ids is not None and n != len(ids):
        sys.exit(f"expected {len(ids)} questions of the split, found {n}")
    return 0


def pypi_json(name: str, version: str):
    url = f"https://pypi.org/pypi/{urllib.parse.quote(name)}/{urllib.parse.quote(version)}/json"
    with urllib.request.urlopen(url, timeout=60) as r:
        return json.load(r)


def lock(_args) -> int:
    with tempfile.TemporaryDirectory() as tmp:
        report = os.path.join(tmp, "report.json")
        subprocess.run(
            [sys.executable, "-m", "pip", "install", "--dry-run", "--ignore-installed", "--quiet", "--only-binary=:all:",
             "--index-url", "https://pypi.org/simple", "--report", report, f"mempalace=={MEMPALACE_VERSION}"],
            check=True,
        )
        with open(report, encoding="utf-8") as f:
            installs = json.load(f)["install"]
    lines = [
        f"# mempalace=={MEMPALACE_VERSION} and its dependencies, resolved by pip (wheels only) on {sys.platform}, Python {sys.version_info.major}.{sys.version_info.minor}.",
        "# Hashes: every wheel of each pinned release, from PyPI's JSON API. Regenerate with: python mempalace_raw.py lock",
        "# Install only with: pip install --require-hashes --only-binary=:all: --index-url https://pypi.org/simple -r requirements.txt",
    ]
    for item in sorted(installs, key=lambda i: i["metadata"]["name"].lower()):
        name, version = item["metadata"]["name"], item["metadata"]["version"]
        url = item["download_info"]["url"]
        if urllib.parse.urlparse(url).hostname != PYPI_FILES_HOST:
            sys.exit(f"refusing {name} {version}: not served from {PYPI_FILES_HOST}")
        resolved = item["download_info"].get("archive_info", {}).get("hashes", {}).get("sha256")
        files = pypi_json(name, version)["urls"]
        hashes = sorted({u["digests"]["sha256"] for u in files if u["packagetype"] == "bdist_wheel" and urllib.parse.urlparse(u["url"]).hostname == PYPI_FILES_HOST})
        if resolved not in hashes:
            sys.exit(f"refusing {name} {version}: the resolved wheel's hash is not among PyPI's")
        lines.append(f"{name}=={version} \\")
        lines.extend(f"    --hash=sha256:{h}" + (" \\" if i < len(hashes) - 1 else "") for i, h in enumerate(hashes))
    with open(REQUIREMENTS, "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(lines) + "\n")
    print(f"wrote {REQUIREMENTS} ({len(installs)} packages)", file=sys.stderr)
    return 0


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("rank")
    r.add_argument("--questions", required=True)
    r.add_argument("--split-file", required=True)
    r.add_argument("--split", choices=["tune", "holdout", "all"], required=True)
    r.add_argument("--out", required=True)
    r.add_argument("--verbose", action="store_true")
    r.set_defaults(fn=rank)
    sub.add_parser("lock").set_defaults(fn=lock)
    a = p.parse_args()
    return a.fn(a)


if __name__ == "__main__":
    sys.exit(main())
