// The local HTTP transport of the MCP server (spec v1 section 11.12, "Local HTTP"): MCP Streamable HTTP on a
// loopback address only, bearer token, Host and Origin checks, no CORS. The listener is plain node:http; the SDK
// is used only through its web-standard transport class, in stateless JSON-response mode, one transport and one
// SDK server per request. Every request is served by the same McpNamespace, so its queue and limits hold across
// HTTP concurrency exactly as over stdio. See ./README.md.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";

/** Section 11.12 limits of the HTTP transport. */
export const HTTP_LIMITS = {
  /** Request body bytes; beyond that 413, before the rest is read. */
  body: 64 * 1024,
  /** Requests handled at a time (from the end of the checks to the answer); beyond that 503. */
  inFlight: 4,
  /** Open connections; further ones are closed at once. */
  connections: 16,
  /** Headers must arrive within this of the connection opening (408). */
  headersMs: 10_000,
  /** The body must arrive within this of passing the checks (408). */
  bodyMs: 10_000,
  /** An idle keep-alive connection is closed after this. */
  keepAliveMs: 5_000,
  /** Shortest token, in bytes. */
  tokenBytes: 32,
} as const;

/** The only path served; any other is 404. */
export const MCP_PATH = "/mcp";

export type LoopbackHost = "127.0.0.1" | "::1";

/** Raised for a startup the HTTP transport refuses: `code` is stable and never holds the token. */
export class HttpStartError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "HttpStartError";
    this.code = code;
  }
}

/**
 * `127.0.0.1:<port>` or `[::1]:<port>` (port 0..65535; 0 picks a free one). Any other address, `0.0.0.0`, `::`
 * and every host name (`localhost` included: a name can resolve elsewhere) is refused (`http.bind_refused`).
 */
export function parseListen(s: string): { host: LoopbackHost; port: number } {
  const m = /^(?:(127\.0\.0\.1)|\[(::1)\]):([0-9]{1,5})$/.exec(s);
  const port = m === null ? NaN : Number(m[3]);
  if (m === null || !(port <= 65535)) throw new HttpStartError("http.bind_refused", "--http must be 127.0.0.1:<port> or [::1]:<port>");
  return { host: (m[1] ?? m[2]) as LoopbackHost, port };
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/**
 * The token from the one environment variable the host names (`--token-env`), through the given getter: it is
 * called once, with that name only. Missing (`http.token_missing`), holding anything but visible ASCII
 * (`http.token_invalid`: a header carries no spaces or non-ASCII bytes intact, so such a token could never match),
 * or under 32 bytes (`http.token_short`): the server refuses to start. Messages never hold the token.
 */
export function readToken(name: string, env: (name: string) => string | undefined): Buffer {
  if (!ENV_NAME.test(name)) throw new HttpStartError("http.token_env_invalid", "--token-env must name an environment variable");
  const v = env(name);
  if (v === undefined || v === "") throw new HttpStartError("http.token_missing", "the variable named by --token-env is not set");
  return checkToken(Buffer.from(v, "utf8"));
}

/** A usable token: visible ASCII (0x21-0x7E) only, at least 32 bytes. */
function checkToken(b: Buffer): Buffer {
  if (!b.every((c) => c >= 0x21 && c <= 0x7e)) throw new HttpStartError("http.token_invalid", "the token must be visible ASCII characters only");
  if (b.length < HTTP_LIMITS.tokenBytes) throw new HttpStartError("http.token_short", `the token must be at least ${HTTP_LIMITS.tokenBytes} bytes`);
  return b;
}

/**
 * Shorter timeouts, for tests: whole milliseconds from 1 up to the HTTP_LIMITS value, so none can be lengthened
 * or turned off (`http.timeouts_invalid` otherwise). The CLI never passes them and always uses HTTP_LIMITS.
 */
export type HttpTimeouts = Partial<Record<"headersMs" | "bodyMs" | "keepAliveMs", number>>;

/** The timeouts in effect: HTTP_LIMITS, shortened where `given` says so. */
function timeoutsOf(given: HttpTimeouts = {}): Required<HttpTimeouts> {
  const t: Required<HttpTimeouts> = { headersMs: HTTP_LIMITS.headersMs, bodyMs: HTTP_LIMITS.bodyMs, keepAliveMs: HTTP_LIMITS.keepAliveMs };
  for (const k of Object.keys(t) as (keyof HttpTimeouts)[]) {
    if (!Object.hasOwn(given, k)) continue;
    const v: unknown = given[k];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > HTTP_LIMITS[k]) throw new HttpStartError("http.timeouts_invalid", `timeouts.${k} must be whole milliseconds from 1 to ${HTTP_LIMITS[k]}`);
    t[k] = v;
  }
  return t;
}

export interface HttpOptions {
  host: LoopbackHost;
  /** 0 picks a free port; the handle reports the one bound. */
  port: number;
  /** At least 32 bytes (`readToken`). */
  token: Buffer;
  /** `Origin` values let through, compared byte for byte; default none (a request with any `Origin` gets 403). */
  origins?: readonly string[];
  /** Diagnostic line per request: time, method, path (the MCP path or `-`), status, body bytes, error code. */
  log?: (line: string) => void;
  /** Shorter timeouts, for tests only; default HTTP_LIMITS. */
  timeouts?: HttpTimeouts;
}

export interface HttpHandle {
  host: LoopbackHost;
  port: number;
  /** Stop listening, close every connection and wait for requests in progress to finish. */
  close(): Promise<void>;
}

const sha256 = (b: Buffer): Buffer => createHash("sha256").update(b).digest();

/** Exactly one value of a header, or undefined when it is absent or repeated. */
function single(req: IncomingMessage, name: string): string | undefined {
  const v = req.headersDistinct[name];
  return v !== undefined && v.length === 1 ? v[0] : undefined;
}

/** Headers the SDK transport needs; the Authorization header is never passed on. */
const FORWARD = ["accept", "content-type", "mcp-protocol-version"] as const;

/**
 * Serve the namespace's SDK server (`makeServer`, one per request: `createMcpServer` over one McpNamespace) on a
 * loopback address. Checks, in turn, on the request line and headers only: Host (403), Origin (403), `OPTIONS`
 * (403), path (404), method (405, only POST), Authorization (401), Content-Length over the limit (413); then a
 * slot (503) and the body (413, 408, 400 for JSON that does not parse or is a batch). A request that fails a check
 * is answered without reading its body and its connection is closed; `Expect: 100-continue` is answered 100 only
 * after the checks and a slot. A header timeout is answered 408, unless a request is still unanswered on that
 * connection (then it is closed unanswered). No `Access-Control-*` header is ever sent.
 */
export async function serveHttp(makeServer: () => Server, opts: HttpOptions): Promise<HttpHandle> {
  if (opts.host !== "127.0.0.1" && opts.host !== "::1") throw new HttpStartError("http.bind_refused", "only 127.0.0.1 and ::1");
  checkToken(opts.token);
  const t = timeoutsOf(opts.timeouts);
  const digest = sha256(opts.token);
  const origins = new Set(opts.origins ?? []);
  const log = opts.log ?? (() => undefined);
  let port = opts.port;
  let inFlight = 0;
  const running = new Set<Promise<void>>();
  /** Per connection, the requests whose answer is not done yet (sent, or the connection closed). */
  const unanswered = new WeakMap<Duplex, number>();

  const finish = (req: IncomingMessage, res: ServerResponse, status: number, body: string | null, bytes: number, code?: string, close = false): void => {
    const path = (req.url ?? "").split("?")[0] === MCP_PATH ? MCP_PATH : "-";
    log(`${new Date().toISOString()} ${req.method ?? "-"} ${path} ${status} ${bytes}${code === undefined ? "" : ` ${code}`}`);
    if (res.headersSent || res.destroyed) return;
    const headers: Record<string, string | number> = { "Content-Length": body === null ? 0 : Buffer.byteLength(body), "Cache-Control": "no-store" };
    if (body !== null) headers["Content-Type"] = "application/json";
    if (status === 405) headers.Allow = "POST";
    if (close) headers.Connection = "close";
    res.writeHead(status, headers);
    res.end(body ?? undefined);
  };
  const refuse = (req: IncomingMessage, res: ServerResponse, status: number, code: string): void => finish(req, res, status, JSON.stringify({ error: code }), 0, code, true);

  /** The checks on the request line and headers; the refusal, or null to go on. */
  const check = (req: IncomingMessage): [number, string] | null => {
    const host = single(req, "host");
    if (host !== `127.0.0.1:${port}` && host !== `[::1]:${port}` && host !== `localhost:${port}`) return [403, "http.host"];
    if (req.headersDistinct.origin !== undefined) {
      const origin = single(req, "origin");
      if (origin === undefined || !origins.has(origin)) return [403, "http.origin"];
    }
    if (req.method === "OPTIONS") return [403, "http.options"];
    if ((req.url ?? "").split("?")[0] !== MCP_PATH) return [404, "http.not_found"];
    if (req.method !== "POST") return [405, "http.method"];
    const m = /^Bearer ([^\s]+)$/i.exec(single(req, "authorization") ?? "");
    if (m === null || !timingSafeEqual(sha256(Buffer.from(m[1] as string, "utf8")), digest)) return [401, "http.unauthorized"];
    const length = single(req, "content-length");
    if (req.headersDistinct["content-length"] !== undefined && (length === undefined || !/^[0-9]{1,12}$/.test(length))) return [400, "http.bad_length"];
    if (length !== undefined && Number(length) > HTTP_LIMITS.body) return [413, "http.too_large"];
    return null;
  };

  /** The body, at most 64 KiB, within 10 s (`t.bodyMs`); or the status to refuse it with; null when the client went away. */
  const readBody = (req: IncomingMessage): Promise<Buffer | 408 | 413 | null> =>
    new Promise((resolve) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const done = (v: Buffer | 408 | 413 | null): void => {
        clearTimeout(timer);
        req.removeListener("data", onData);
        req.removeListener("end", onEnd);
        req.removeListener("error", onGone);
        req.removeListener("aborted", onGone);
        if (v !== null && !(v instanceof Buffer)) req.pause();
        resolve(v);
      };
      const onData = (c: Buffer): void => {
        size += c.length;
        if (size > HTTP_LIMITS.body) return done(413);
        chunks.push(c);
      };
      const onEnd = (): void => done(Buffer.concat(chunks, size));
      const onGone = (): void => done(null);
      const timer = setTimeout(() => done(408), t.bodyMs);
      timer.unref();
      req.on("data", onData);
      req.once("end", onEnd);
      req.once("error", onGone);
      req.once("aborted", onGone);
    });

  /** One MCP request through a fresh stateless transport and SDK server; the namespace is shared. */
  const dispatch = async (req: IncomingMessage, res: ServerResponse, body: Buffer): Promise<void> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch {
      return finish(req, res, 400, JSON.stringify({ error: "http.bad_json" }), body.length, "http.bad_json");
    }
    // One POST is one message (MCP dropped batches in 2025-06-18). A batch could carry 100 calls in one slot, and
    // a request cancelled by a message of its own batch gets no answer from the SDK, so the request would never end
    // and its slot would never be freed.
    if (Array.isArray(parsed)) return finish(req, res, 400, JSON.stringify({ error: "http.batch_refused" }), body.length, "http.batch_refused");
    const headers = new Headers();
    for (const h of FORWARD) {
      const v = single(req, h);
      if (v !== undefined) headers.set(h, v);
    }
    // No session id generator: stateless, so no session and no stream outlives the request.
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    transport.onerror = () => undefined;
    const server = makeServer();
    try {
      await server.connect(transport);
      const r = await transport.handleRequest(new Request(`http://127.0.0.1:${port}${MCP_PATH}`, { method: "POST", headers }), { parsedBody: parsed });
      const text = r.status === 202 ? null : await r.text();
      // Only the status and a JSON body go out: no header of the SDK's response is passed on.
      finish(req, res, r.status, text === "" ? null : text, body.length);
    } finally {
      await server.close().catch(() => undefined);
    }
  };

  const handle = async (req: IncomingMessage, res: ServerResponse, expectContinue: boolean): Promise<void> => {
    const refused = check(req);
    if (refused !== null) return refuse(req, res, refused[0], refused[1]);
    if (inFlight >= HTTP_LIMITS.inFlight) return refuse(req, res, 503, "http.busy");
    // The slot is held until the call is done, whether or not the client is still there: a client that goes away
    // does not release the namespace's queue or undo a call let through, and cannot pile up work beyond 4.
    inFlight++;
    try {
      if (expectContinue) res.writeContinue();
      const body = await readBody(req);
      if (body === null) return;
      if (body === 408) return refuse(req, res, 408, "http.body_timeout");
      if (body === 413) return refuse(req, res, 413, "http.too_large");
      await dispatch(req, res, body);
    } finally {
      inFlight--;
    }
  };

  const serve = (req: IncomingMessage, res: ServerResponse, expectContinue: boolean): void => {
    const socket = req.socket;
    unanswered.set(socket, (unanswered.get(socket) ?? 0) + 1);
    res.once("close", () => {
      const n = (unanswered.get(socket) ?? 1) - 1;
      if (n > 0) unanswered.set(socket, n);
      else unanswered.delete(socket);
    });
    const p = handle(req, res, expectContinue).catch(() => {
      // Unexpected: answer without echoing the exception, which may hold request or record content.
      try {
        finish(req, res, 500, JSON.stringify({ error: "internal" }), 0, "internal", true);
      } catch {
        res.destroy();
      }
    });
    running.add(p);
    void p.finally(() => running.delete(p));
  };
  // keepAliveTimeoutBuffer 0: Node otherwise keeps an idle connection, and its place among the 16, open for
  // keepAliveTimeout plus 1 s (6 s, not the 5 s announced in Keep-Alive and stated in section 11.12). The option exists
  // from Node 22.19.0 and 24.6.0 (Node's http docs, "Added in"); on 22.13-22.18, which `engines` still allows, Node
  // ignores it and adds a fixed 1000 ms (`keepAliveTimeout + HTTP_SERVER_KEEP_ALIVE_TIMEOUT_BUFFER` in
  // lib/_http_server.js), so there an idle connection closes after 6 s.
  const http: HttpServer = createServer(
    { headersTimeout: t.headersMs, requestTimeout: t.headersMs + t.bodyMs, keepAliveTimeout: t.keepAliveMs, keepAliveTimeoutBuffer: 0, connectionsCheckingInterval: Math.min(1000, t.headersMs) },
    (req, res) => serve(req, res, false),
  );
  // Without this listener Node answers 100 Continue before any check, inviting the body of a request it refuses.
  http.on("checkContinue", (req, res) => serve(req, res, true));
  http.maxConnections = HTTP_LIMITS.connections;
  // A client error concerns that connection only: a header timeout is answered 408 (section 11.12), a malformed
  // request 400 or 431, when the socket can still be written; then the connection is closed. With a request still
  // unanswered on it (one pipelined ahead), any answer would read as that request's, so it is closed unanswered.
  // Either way one log line says so; a connection closed unanswered has `-` for its status. Like every log line it
  // holds neither the path nor the query (nor anything else the client sent).
  // Sockets this handler already answered or closed: a later error on one of them is not logged again.
  const settled = new WeakSet<Duplex>();
  http.on("clientError", (e: NodeJS.ErrnoException, socket) => {
    const status = e.code === "ERR_HTTP_REQUEST_TIMEOUT" ? 408 : e.code === "HPE_HEADER_OVERFLOW" ? 431 : 400;
    const code = e.code === "ECONNRESET" ? "http.client_reset" : status === 408 ? "http.header_timeout" : status === 431 ? "http.headers_too_large" : "http.bad_request";
    const answer = e.code !== "ECONNRESET" && socket.writable && !unanswered.has(socket);
    if (!settled.has(socket)) log(`${new Date().toISOString()} - - ${answer ? status : "-"} 0 ${code}`);
    settled.add(socket);
    if (!answer) return socket.destroy();
    socket.end(`HTTP/1.1 ${status} ${status === 408 ? "Request Timeout" : status === 431 ? "Request Header Fields Too Large" : "Bad Request"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    // end() flushes the answer and closes; a client that never reads is cut off a moment later.
    setTimeout(() => socket.destroy(), 1000).unref();
  });

  await new Promise<void>((resolve, reject) => {
    http.once("error", (e: NodeJS.ErrnoException) => reject(new HttpStartError(e.code === "EADDRINUSE" ? "http.port_in_use" : "http.listen_failed", "could not listen")));
    http.listen({ host: opts.host, port: opts.port, exclusive: true }, () => resolve());
  });
  port = (http.address() as AddressInfo).port;
  http.on("error", () => undefined);

  return {
    host: opts.host,
    port,
    close: async () => {
      const closed = new Promise<void>((resolve) => http.close(() => resolve()));
      http.closeIdleConnections();
      await Promise.allSettled([...running]);
      http.closeAllConnections();
      await closed;
    },
  };
}
