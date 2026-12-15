// The stdio transport of the MCP server: requests one at a time, each line at most STDIO_MAX_MESSAGE_BYTES. The local
// HTTP transport is ./http.ts; both reuse createMcpServer and McpNamespace unchanged (the limits live in the
// namespace, not in a transport).
import { Transform } from "node:stream";
import type { Readable, TransformCallback, Writable } from "node:stream";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport, TransportSendOptions } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage, MessageExtraInfo } from "@modelcontextprotocol/sdk/types.js";

type Id = string | number;
const field = (m: JSONRPCMessage, k: string): unknown => (m as unknown as Record<string, unknown>)[k];
const isRequest = (m: JSONRPCMessage): boolean => field(m, "method") !== undefined && field(m, "id") !== undefined;
const isResponse = (m: JSONRPCMessage): boolean => field(m, "method") === undefined && field(m, "id") !== undefined;

/**
 * Requests one at a time, in arrival order (section 11.12, "stdio is serial"): the next request reaches the server
 * only after the previous one has been answered (or cancelled, when the SDK sends no answer). Notifications pass.
 */
export class SerialTransport implements Transport {
  onclose?: (() => void) | undefined;
  onerror?: ((error: Error) => void) | undefined;
  onmessage?: (<T extends JSONRPCMessage>(message: T, extra?: MessageExtraInfo) => void) | undefined;
  readonly #inner: Transport;
  readonly #queue: { m: JSONRPCMessage; extra: MessageExtraInfo | undefined }[] = [];
  #busy: Id | null = null;

  constructor(inner: Transport) {
    this.#inner = inner;
    inner.onclose = () => this.onclose?.();
    inner.onerror = (e) => this.onerror?.(e);
    inner.onmessage = (m, extra) => this.#arrive(m, extra);
  }

  start(): Promise<void> {
    return this.#inner.start();
  }

  close(): Promise<void> {
    this.#queue.length = 0;
    return this.#inner.close();
  }

  async send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
    await this.#inner.send(message, options);
    if (isResponse(message) && field(message, "id") === this.#busy) this.#done();
  }

  #arrive(m: JSONRPCMessage, extra: MessageExtraInfo | undefined): void {
    if (field(m, "method") === "notifications/cancelled") {
      const id = (field(m, "params") as { requestId?: Id } | undefined)?.requestId;
      const queued = this.#queue.findIndex((q) => field(q.m, "id") === id);
      if (queued >= 0) {
        this.#queue.splice(queued, 1);
        return;
      }
      this.onmessage?.(m, extra);
      if (id !== undefined && id === this.#busy) this.#done();
      return;
    }
    if (!isRequest(m)) {
      this.onmessage?.(m, extra);
      return;
    }
    this.#queue.push({ m, extra });
    this.#pump();
  }

  #done(): void {
    this.#busy = null;
    this.#pump();
  }

  #pump(): void {
    if (this.#busy !== null) return;
    const next = this.#queue.shift();
    if (next === undefined) return;
    this.#busy = field(next.m, "id") as Id;
    this.onmessage?.(next.m, next.extra);
  }
}

/** Bytes of one stdio message (one line, newline excluded): the same as an HTTP request body (`HTTP_LIMITS.body`). */
export const STDIO_MAX_MESSAGE_BYTES = 64 * 1024;
/** What a refused stdio message gets: its id is never read, so the answer has none (the SDK's schema refuses `null`). */
export const STDIO_TOO_LARGE = `${JSON.stringify({ jsonrpc: "2.0", error: { code: -32600, message: "stdio.too_large" } })}\n`;

/**
 * Hands the SDK's stdio transport whole lines only, one at a time, none over `STDIO_MAX_MESSAGE_BYTES`. The SDK closes
 * its transport for good once its buffer passes 10 MiB, so one oversize message would end the server for every later
 * call; here such a line is dropped as it arrives (at most the limit is held), answered with `STDIO_TOO_LARGE` once
 * its newline comes, and the server goes on reading.
 */
class LineLimit extends Transform {
  readonly #reply: (line: string) => void;
  #parts: Buffer[] = [];
  #held = 0;
  #dropping = false;

  constructor(reply: (line: string) => void) {
    super();
    this.#reply = reply;
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, done: TransformCallback): void {
    let from = 0;
    while (from < chunk.length) {
      const nl = chunk.indexOf(0x0a, from);
      const end = nl < 0 ? chunk.length : nl;
      if (!this.#dropping) {
        this.#held += end - from;
        if (this.#held > STDIO_MAX_MESSAGE_BYTES) {
          this.#parts = [];
          this.#dropping = true;
        } else {
          this.#parts.push(chunk.subarray(from, nl < 0 ? end : end + 1));
        }
      }
      if (nl < 0) break;
      if (this.#dropping) this.#reply(STDIO_TOO_LARGE);
      else this.push(Buffer.concat(this.#parts));
      this.#parts = [];
      this.#held = 0;
      this.#dropping = false;
      from = nl + 1;
    }
    done();
  }
}

/** Serve over stdio until the input ends; resolves then (the caller closes the namespace and exits). */
export async function serveStdio(server: Server, input: Readable = process.stdin, output: Writable = process.stdout): Promise<void> {
  const ended = new Promise<void>((resolve) => {
    input.once("end", resolve);
    input.once("close", resolve);
  });
  const lines = new LineLimit((line) => output.write(line));
  input.on("error", (e) => {
    if (lines.listenerCount("error") > 0) lines.emit("error", e);
  });
  input.pipe(lines);
  await server.connect(new SerialTransport(new StdioServerTransport(lines, output)));
  await ended;
  await server.close();
}
