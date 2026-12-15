"""Local embedder for the palmanas-fused arm (eval/longmemeval/embed.ts starts it).

Reads one JSON object per line on stdin, {"texts": [...]}, and answers one line on stdout, {"vectors": [[...], ...]}
(or {"error": "..."}). The model is ChromaDB's default embedding function (all-MiniLM-L6-v2, ONNX, CPU), as
installed in the MemPalace venv (baselines/mempalace/requirements.txt), so both vector arms use the same model.
Run it with that venv's interpreter. It makes no network call of its own; ChromaDB fetches the model file on first use.
"""

import json
import sys


def main() -> int:
    from chromadb.utils.embedding_functions import DefaultEmbeddingFunction

    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    fn = DefaultEmbeddingFunction()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            texts = json.loads(line)["texts"]
            vectors = [[float(x) for x in v] for v in fn(texts)]
            out = {"vectors": vectors}
        except Exception as e:  # answer every request, so the caller can count the failure
            out = {"error": type(e).__name__}
        sys.stdout.write(json.dumps(out) + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
