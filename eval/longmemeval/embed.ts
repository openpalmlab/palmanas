// A local embedder for the fused arm: ./minilm_embed.py run by the MemPalace venv's Python (ChromaDB's default
// embedding, all-MiniLM-L6-v2 through ONNX on the CPU: the same model the MemPalace raw arm uses). One child process,
// JSON lines over stdin / stdout, one request at a time. No network call is made by this code; ChromaDB downloads
// the model file once, on first use (see README.md).
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Embedder } from "../../src/index.js";

export const EMBED_SCRIPT = fileURLToPath(new URL("./minilm_embed.py", import.meta.url));

export class PythonEmbedder implements Embedder {
  readonly name = "minilm-l6-v2-onnx@chromadb";
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly waiting: { resolve: (v: number[][]) => void; reject: (e: Error) => void }[] = [];
  private chain: Promise<unknown> = Promise.resolve();
  private dead: Error | null = null;

  constructor(python: string, script = EMBED_SCRIPT) {
    this.child = spawn(python, ["-I", script], { stdio: ["pipe", "pipe", "pipe"] });
    this.child.stderr.on("data", (d: Buffer) => process.stderr.write(`[embed] ${d.toString()}`));
    const fail = (e: Error) => {
      this.dead = e;
      for (const w of this.waiting.splice(0)) w.reject(e);
    };
    this.child.on("error", fail);
    this.child.on("exit", (code) => fail(new Error(`embedder exited (${code})`)));
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      const w = this.waiting.shift();
      if (w === undefined) return;
      try {
        const msg = JSON.parse(line) as { vectors?: number[][]; error?: string };
        if (msg.vectors === undefined) w.reject(new Error(msg.error ?? "no vectors"));
        else w.resolve(msg.vectors);
      } catch (e) {
        w.reject(e as Error);
      }
    });
  }

  embed(texts: readonly string[]): Promise<number[][]> {
    const run = () =>
      new Promise<number[][]>((resolve, reject) => {
        if (this.dead !== null) return reject(this.dead);
        this.waiting.push({ resolve, reject });
        this.child.stdin.write(`${JSON.stringify({ texts })}\n`);
      });
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }

  close(): void {
    this.child.stdin.end();
  }
}
