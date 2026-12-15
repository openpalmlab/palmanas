// Helpers for the MCP and CLI tests: an SDK client connected in process (InMemoryTransport) or over stdio to a
// real `palmanas mcp` subprocess, and host-side log setup. All data is synthetic.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { payloadCommit } from "../../src/jcs.js";
import type { Json } from "../../src/jcs.js";
import { DEFAULT_MAX_LINES_PER_SEGMENT, loadNamespace, LogWriter, nsDir, parseLine, serializeLine } from "../../src/log/index.js";
import type { Header, PayloadByType, PerfumePayload, RecordType, TracePayload, WriterOptions } from "../../src/log/index.js";
import { buildRecord } from "../../src/log/line.js";
import { createMcpServer, McpNamespace, SerialTransport } from "../../src/mcp/index.js";
import type { McpNamespaceOptions } from "../../src/mcp/index.js";

export const NS = "demo";
export const BIN = fileURLToPath(new URL("../../src/cli/palmanas.mjs", import.meta.url));
export const TIMEOUT = 60_000;

/** One CLI run: exit code, stdout and stderr. */
export function cli(args: readonly string[], input?: string): { status: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", timeout: TIMEOUT, ...(input === undefined ? {} : { input }) });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

/** Write to a namespace as the host, before the server starts (the server must be the only writer while it runs). */
export function host<T>(root: string, fn: (w: LogWriter) => T, opts: WriterOptions = {}): T {
  const w = LogWriter.open(root, NS, opts);
  try {
    return fn(w);
  } finally {
    w.close();
  }
}

/** A typed user message (a log id as message id). */
export const typed = (w: LogWriter, content: string, session = "s1"): number =>
  w.appendObservation({ channel: "user", input_mode: "typed", session, message_id: `m${w.nextSeq}`, content }).seq;

const perfumePayload = (content: string, cite: number): PerfumePayload => ({ input: { content, cites: [cite], suggested_kind: "naming" }, activity: { kind: "turn", session: "s1", recalled: [], ceiling: "user" }, computed: { importance: 800, importance_fn: "fixed@1" } });
const tracePayload = (): Omit<TracePayload, "query_digest"> => ({ op: "recall", session: "s0", mode: "raw", items: [] });
const traceRequest = (): Json => ({ mode: "raw", query: "q", session_tags: [], entities: [] });

/** A host perfume of `content` citing `cite`. */
export const hostPerfume = (w: LogWriter, content: string, cite: number): number => w.appendPerfume(perfumePayload(content, cite)).seq;

/** A single recall trace record at `at`. */
export const hostTrace = (w: LogWriter, at: Date): number => w.appendTrace(tracePayload(), traceRequest(), at).seq;

/**
 * Append `n` records after those already in the namespace, as the host, with one write: the lines LogWriter would
 * write for them (the same buildRecord, serializeLine and line check, ts never going back, 16-byte salts), byte for
 * byte (checked in test/mcp-limits.test.ts). LogWriter opens, writes, fsyncs and closes the segment once per record;
 * on Windows CI runners that is about 10 ms a record, so seeding 255 records one append at a time took seconds and
 * pushed the limit tests past their 5 s timeout. Setup only: no writer may hold the namespace, and it must already
 * hold a record (one host() call) so the segment exists.
 */
function hostBulk<T extends RecordType>(root: string, type: T, n: number, payload: (salt: string) => PayloadByType[T], at: Date, salt: () => string): void {
  const log = loadNamespace(root, NS);
  const seg = log.segments.at(-1);
  const last = log.entries.at(-1)?.header;
  if (!seg || !last || seg.tailBytes !== 0 || seg.lines + n > DEFAULT_MAX_LINES_PER_SEGMENT) throw new Error("hostBulk: needs a namespace with records, a clean last segment and room for n lines");
  let prev: Header = last;
  let text = "";
  for (let i = 0; i < n; i++) {
    const s = salt();
    const ts = prev.ts > at.toISOString() ? prev.ts : at.toISOString();
    const record = buildRecord({ ns: NS, seq: prev.seq + 1, ts, type, prev: prev.hash, salt: s, payload: payload(s) });
    const line = serializeLine(record as unknown as { [k: string]: Json });
    const check = parseLine(Buffer.from(line.slice(0, -1), "utf8"));
    if (!check.ok) throw new Error(`hostBulk: ${check.reason}`);
    text += line;
    prev = record.header;
  }
  appendFileSync(join(nsDir(root, NS), seg.name), text);
}

const randomSalt = (): string => randomBytes(16).toString("hex");

/** `n` host perfumes of `content` citing `cite`, written at `at` in one write (hostBulk). */
export const hostPerfumes = (root: string, n: number, content: string, cite: number, at: Date, salt = randomSalt): void =>
  hostBulk(root, "perfume", n, () => perfumePayload(content, cite), at, salt);

/** `n` single recall traces at `at`, written in one write (hostBulk); query_digest uses each record's salt, as appendTrace does. */
export const hostTraces = (root: string, n: number, at: Date, salt = randomSalt): void =>
  hostBulk(root, "trace", n, (s) => ({ ...tracePayload(), query_digest: payloadCommit(s, traceRequest()) }), at, salt);

/** An empty dream record (a round that proposed nothing): it resets the perfume and recall totals. */
export const hostDream = (w: LogWriter): number => w.appendDream({ batch_id: w.nextBatchId(), base_switch: null, range: { from_seq: 0, to_seq: w.nextSeq - 1 }, model: "fake-model@1", ceiling: "model", changes: [] }).seq;

export interface Outcome {
  isError: boolean;
  body: Record<string, unknown>;
  text: string;
}

export async function call(client: Client, name: string, args: Record<string, unknown>): Promise<Outcome> {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
  const text = r.content[0]?.text ?? "";
  return { isError: r.isError === true, body: JSON.parse(text) as Record<string, unknown>, text };
}

/** An SDK client on a server in this process; `serial` puts the stdio request order in front, as `palmanas mcp` does. */
export async function inProcess(opts: Partial<McpNamespaceOptions> & { root: string }, serial = false): Promise<{ client: Client; ns: McpNamespace; close: () => Promise<void> }> {
  const ns = McpNamespace.open({ ns: NS, session: "s1", importance: { id: "fixed@1", fn: () => 800 }, ...opts });
  const server = createMcpServer(ns, { version: "0.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(serial ? new SerialTransport(st) : st);
  const client = new Client({ name: "test-agent", version: "0.0.0" });
  await client.connect(ct);
  return {
    client,
    ns,
    close: async () => {
      await client.close();
      await server.close();
      ns.close();
    },
  };
}

/** An SDK client on `palmanas mcp` over stdio; stderr is collected. `--session s1` unless `--read-only`, which refuses it. */
export async function overStdio(root: string, flags: readonly string[] = []): Promise<{ client: Client; stderr: () => string; close: () => Promise<void> }> {
  const session = flags.includes("--read-only") ? [] : ["--session", "s1"];
  const transport = new StdioClientTransport({ command: process.execPath, args: [BIN, "mcp", "--root", root, "--ns", NS, ...session, ...flags], stderr: "pipe" });
  let err = "";
  transport.stderr?.on("data", (d: Buffer) => (err += d.toString("utf8")));
  const client = new Client({ name: "test-agent", version: "0.0.0" });
  await client.connect(transport);
  return { client, stderr: () => err, close: () => client.close() };
}
