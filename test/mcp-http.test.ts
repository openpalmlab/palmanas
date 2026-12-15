// The local HTTP transport of the MCP server (spec v1 section 11.12, AC-15, AC-14 over HTTP, AC-16) on a real
// loopback listener on a free port; no external network. The token is synthetic and low-entropy on purpose.
import { spawnSync } from "node:child_process";
import { METHODS, request } from "node:http";
import { connect } from "node:net";
import type { IncomingHttpHeaders } from "node:http";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { main } from "../src/cli/main.js";
import { LogWriter, readLog } from "../src/log/index.js";
import { createMcpServer, HTTP_LIMITS, HttpStartError, McpNamespace, parseListen, readToken, serveHttp } from "../src/mcp/index.js";
import type { HttpHandle, HttpTimeouts, McpNamespaceOptions } from "../src/mcp/index.js";
import { Bm25Retriever } from "../src/recall/index.js";
import type { Retriever } from "../src/recall/index.js";
import { BIN, call, host, hostTraces, NS, TIMEOUT, typed } from "./fixtures/mcp.js";
import { tempRoot } from "./fixtures/log/helpers.js";

const TOKEN = "t".repeat(40);
const WRONG = "u".repeat(40);
const MARKER = "SECRET-MARKER-私密";
const T = Date.parse("2026-11-29T12:00:00.000Z");
const clock = () => new Date(T);
const records = (root: string) => readLog(root, NS).length;

interface Served {
  http: HttpHandle;
  ns: McpNamespace;
  lines: string[];
  close: () => Promise<void>;
}

async function serve(opts: Partial<McpNamespaceOptions> & { root: string }, origins: string[] = [], makeServer?: (ns: McpNamespace) => () => ReturnType<typeof createMcpServer>, timeouts?: HttpTimeouts): Promise<Served> {
  const ns = McpNamespace.open({ ns: NS, session: "s1", importance: { id: "fixed@1", fn: () => 800 }, clock, ...opts });
  const lines: string[] = [];
  const http = await serveHttp(makeServer ? makeServer(ns) : () => createMcpServer(ns, { version: "0.0.0" }), { host: "127.0.0.1", port: 0, token: Buffer.from(TOKEN), origins, log: (l) => lines.push(l), ...(timeouts ? { timeouts } : {}) });
  return {
    http,
    ns,
    lines,
    close: async () => {
      await http.close();
      ns.close();
    },
  };
}

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** One raw HTTP request on its own connection, so Host and the body can be anything. */
function raw(port: number, o: { method?: string; path?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal; chunked?: Buffer } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method: o.method ?? "POST", path: o.path ?? "/mcp", headers: { host: `127.0.0.1:${port}`, ...o.headers }, agent: false, ...(o.signal ? { signal: o.signal } : {}) }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d: string) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      res.on("error", reject);
    });
    req.on("error", reject);
    if (o.chunked) {
      // Write the bytes and keep the request open: the answer must come before the body ends.
      req.write(o.chunked);
      return;
    }
    req.end(o.body);
  });
}

/** Send raw bytes on a new connection; resolves with everything received once it is closed, by a reset too. */
function exchange(port: number, data: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let opened = false;
    let got = "";
    const sock = connect({ host: "127.0.0.1", port }, () => {
      opened = true;
      sock.write(data);
    });
    sock.setEncoding("utf8");
    sock.on("data", (d: string) => (got += d));
    sock.on("error", (e) => opened || reject(e));
    sock.on("close", () => opened && resolve(got));
  });
}

interface Conn {
  /** Write one request and read its answer: the head, and the body by Content-Length. */
  send: (request: string) => Promise<{ head: string; body: string }>;
  /** Resolves once the connection is closed. */
  closed: Promise<void>;
  destroy: () => void;
}

/** A raw connection kept open across requests (keep-alive). */
async function open(port: number): Promise<Conn> {
  const sock = connect({ host: "127.0.0.1", port });
  await new Promise<void>((resolve, reject) => {
    sock.once("connect", resolve);
    sock.once("error", reject);
  });
  sock.on("error", () => undefined);
  let buf = Buffer.alloc(0);
  let wake = (): void => undefined;
  sock.on("data", (d: Buffer) => {
    buf = Buffer.concat([buf, d]);
    wake();
  });
  const closed = new Promise<void>((resolve) =>
    sock.once("close", () => {
      resolve();
      wake();
    }),
  );
  const answer = async (): Promise<{ head: string; body: string }> => {
    for (;;) {
      const end = buf.indexOf("\r\n\r\n");
      const head = end < 0 ? "" : buf.subarray(0, end).toString("latin1");
      const length = Number(/\r\ncontent-length: *(\d+)/i.exec(head)?.[1] ?? 0);
      if (end >= 0 && buf.length >= end + 4 + length) {
        const body = buf.subarray(end + 4, end + 4 + length).toString("utf8");
        buf = buf.subarray(end + 4 + length);
        return { head, body };
      }
      if (sock.closed) throw new Error("closed before the answer");
      await new Promise<void>((r) => (wake = () => r()));
    }
  };
  return { send: (req) => (sock.write(req), answer()), closed, destroy: () => sock.destroy() };
}

/** A raw POST of `body` to /mcp with the token; `extra` adds header lines. */
const post = (port: number, body: string, extra = ""): string =>
  `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\n${extra}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;

const auth = { authorization: `Bearer ${TOKEN}` };
const json = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const rpc = (id: number, method: string, params: unknown = {}) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
const recallBody = (id: number, query = "绿茶") => rpc(id, "tools/call", { name: "recall", arguments: { query } });
const noCors = (r: Reply) => expect(Object.keys(r.headers).filter((k) => k.startsWith("access-control-"))).toEqual([]);

async function sdkClient(port: number, token = TOKEN): Promise<Client> {
  const client = new Client({ name: "test-agent", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}

/** A retriever that waits for `release` before each retrieval; `fail` makes the waiting one throw instead. */
function gated(): { retriever: Retriever; calls: () => number; started: () => Promise<void>; release: (fail?: boolean) => void } {
  const bm25 = new Bm25Retriever();
  let n = 0;
  let onStart: () => void = () => undefined;
  let pending: ((fail: boolean) => void)[] = [];
  return {
    retriever: {
      name: "gated",
      retrieve: async (input) => {
        n++;
        onStart();
        if (await new Promise<boolean>((r) => pending.push(r))) throw new Error(MARKER);
        return bm25.retrieve(input);
      },
    },
    calls: () => n,
    started: () => (n > 0 ? Promise.resolve() : new Promise((r) => (onStart = r))),
    release: (fail = false) => {
      const p = pending;
      pending = [];
      for (const r of p) r(fail);
    },
  };
}

const withTraces = (n: number, ago: number): string => {
  const root = tempRoot();
  host(root, (w) => typed(w, "我喜欢喝绿茶。"), { clock: () => new Date(T - ago) });
  hostTraces(root, n, new Date(T - ago));
  return root;
};

const until = async (cond: () => boolean): Promise<void> => {
  for (let i = 0; i < 2000 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(cond()).toBe(true);
};

describe("startup refusals (spec 11.12, AC-15)", () => {
  it("binds only 127.0.0.1 or ::1: 0.0.0.0, ::, host names (localhost too) and other addresses are refused", async () => {
    expect(parseListen("127.0.0.1:8765")).toEqual({ host: "127.0.0.1", port: 8765 });
    expect(parseListen("[::1]:8765")).toEqual({ host: "::1", port: 8765 });
    for (const s of ["0.0.0.0:8765", "[::]:8765", "localhost:8765", "192.0.2.7:8765", "127.0.0.2:8765", "::1:8765", "127.0.0.1", "127.0.0.1:65536", "[::ffff:127.0.0.1]:8765", " 127.0.0.1:8765"]) {
      expect(() => parseListen(s), s).toThrow(HttpStartError);
    }
    await expect(serveHttp(() => createMcpServer({} as McpNamespace, { version: "0" }), { host: "0.0.0.0" as "127.0.0.1", port: 0, token: Buffer.from(TOKEN) })).rejects.toMatchObject({ code: "http.bind_refused" });
  });

  it("the token comes from the one variable named, read once; missing or under 32 bytes refuses to start, and no message holds it", () => {
    const asked: string[] = [];
    const env = (v: string | undefined) => (name: string) => (asked.push(name), v);
    expect(readToken("PALMANAS_TEST_TOKEN", env(TOKEN)).toString()).toBe(TOKEN);
    expect(asked).toEqual(["PALMANAS_TEST_TOKEN"]);
    const short = "s".repeat(31);
    for (const [v, code] of [[undefined, "http.token_missing"], ["", "http.token_missing"], [short, "http.token_short"]] as const) {
      try {
        readToken("PALMANAS_TEST_TOKEN", env(v));
        expect.unreachable();
      } catch (e) {
        expect(e).toMatchObject({ code });
        expect(String((e as Error).message)).not.toContain(short);
      }
    }
    // Visible ASCII only: a space, a tab or a non-ASCII character could never arrive intact in a header.
    for (const bad of ["茶".repeat(11), `${"t".repeat(20)} ${"t".repeat(20)}`, `${"t".repeat(40)}\t`, `${"t".repeat(39)}é`]) {
      expect(() => readToken("N", () => bad)).toThrow(expect.objectContaining({ code: "http.token_invalid" }));
    }
    expect(readToken("N", () => "!~".repeat(16)).length).toBe(32);
    expect(() => readToken("BAD-NAME", () => TOKEN)).toThrow(HttpStartError);
  });

  it(
    "palmanas mcp --http: a non-loopback address or a short token exits 2 with only the code on stderr, and takes no lock",
    () => {
      const root = tempRoot();
      host(root, (w) => typed(w, MARKER));
      const run = (listen: string, token: string) =>
        spawnSync(process.execPath, [BIN, "mcp", "--root", root, "--ns", NS, "--session", "s1", "--http", listen, "--token-env", "PALMANAS_TEST_TOKEN"], {
          encoding: "utf8",
          timeout: TIMEOUT,
          env: { ...process.env, PALMANAS_TEST_TOKEN: token },
        });
      for (const listen of ["0.0.0.0:8765", "[::]:8765", "localhost:8765", "192.0.2.7:8765"]) {
        const r = run(listen, TOKEN);
        expect([r.status, r.stderr, r.stdout], listen).toEqual([2, "palmanas mcp: http.bind_refused\n", ""]);
      }
      const short = "s".repeat(31);
      const r = run("127.0.0.1:0", short);
      expect([r.status, r.stderr, r.stdout]).toEqual([2, "palmanas mcp: http.token_short\n", ""]);
      const spaced = run("127.0.0.1:0", `${"s".repeat(20)} ${"s".repeat(20)}`);
      expect([spaced.status, spaced.stderr, spaced.stdout]).toEqual([2, "palmanas mcp: http.token_invalid\n", ""]);
      // No lock was taken: the host can still open the writer.
      LogWriter.open(root, NS).close();
    },
    TIMEOUT,
  );

  it("the timeouts option can only shorten them: whole milliseconds from 1 up to the HTTP_LIMITS value, anything else refuses to start", async () => {
    const start = (timeouts: HttpTimeouts) => serveHttp(() => createMcpServer({} as McpNamespace, { version: "0" }), { host: "127.0.0.1", port: 0, token: Buffer.from(TOKEN), timeouts });
    const bad: [string, unknown][] = [
      ["headersMs", 0],
      ["bodyMs", -1],
      ["keepAliveMs", 1.5],
      ["headersMs", Number.NaN],
      ["bodyMs", Number.POSITIVE_INFINITY],
      ["keepAliveMs", undefined],
      ["keepAliveMs", "300"],
      ["headersMs", HTTP_LIMITS.headersMs + 1],
      ["bodyMs", HTTP_LIMITS.bodyMs + 1],
      ["keepAliveMs", HTTP_LIMITS.keepAliveMs + 1],
    ];
    for (const [k, v] of bad) await expect(start({ [k]: v } as HttpTimeouts), `${k}: ${String(v)}`).rejects.toMatchObject({ code: "http.timeouts_invalid" });
    for (const ok of [{ headersMs: 1, bodyMs: 1, keepAliveMs: 1 }, { headersMs: HTTP_LIMITS.headersMs, bodyMs: HTTP_LIMITS.bodyMs, keepAliveMs: HTTP_LIMITS.keepAliveMs }]) {
      await (await start(ok)).close();
    }
  });
});

describe("request checks, before the body and before a slot (spec 11.12, AC-15)", () => {
  it("no or wrong token 401; bad Host 403; Origin not allowed 403; OPTIONS 403; GET and DELETE 405; other paths 404; never an Access-Control header; nothing written", async () => {
    const root = withTraces(0, 0);
    const s = await serve({ root }, ["https://app.example"]);
    const p = s.http.port;
    try {
      const n = records(root);
      const cases: [number, Parameters<typeof raw>[1]][] = [
        [401, { headers: json, body: recallBody(1, MARKER) }],
        [401, { headers: { ...json, authorization: `Bearer ${WRONG}` }, body: recallBody(1, MARKER) }],
        [401, { headers: { ...json, authorization: TOKEN }, body: recallBody(1, MARKER) }],
        [401, { headers: { ...json, authorization: `Basic ${TOKEN}` }, body: recallBody(1, MARKER) }],
        [403, { headers: { ...json, ...auth, host: "evil.example" }, body: recallBody(1, MARKER) }],
        [403, { headers: { ...json, ...auth, host: `evil.example:${p}` }, body: recallBody(1, MARKER) }],
        [403, { headers: { ...json, ...auth, host: `127.0.0.1:${p + 1}` }, body: recallBody(1, MARKER) }],
        [403, { headers: { ...json, ...auth, host: `127.0.0.1.evil.example:${p}` }, body: recallBody(1, MARKER) }],
        // Host is checked first: without a token a bad Host still gets 403.
        [403, { headers: { ...json, host: "evil.example" }, body: recallBody(1, MARKER) }],
        [403, { headers: { ...json, ...auth, origin: "https://evil.example" }, body: recallBody(1, MARKER) }],
        [403, { headers: { ...json, ...auth, origin: "https://app.example/" }, body: recallBody(1, MARKER) }],
        [403, { headers: { ...json, ...auth, origin: "null" }, body: recallBody(1, MARKER) }],
        [403, { method: "OPTIONS", headers: { ...auth, origin: "https://evil.example", "access-control-request-method": "POST" } }],
        [403, { method: "OPTIONS", headers: auth }],
        [405, { method: "GET", headers: { ...auth, accept: "text/event-stream" } }],
        [405, { method: "DELETE", headers: auth }],
        [405, { method: "PUT", headers: { ...json, ...auth }, body: recallBody(1, MARKER) }],
        [404, { path: "/", headers: { ...json, ...auth }, body: recallBody(1, MARKER) }],
        [404, { path: "/mcp/x", headers: { ...json, ...auth }, body: recallBody(1, MARKER) }],
      ];
      for (const [status, o] of cases) {
        const r = await raw(p, o);
        expect(r.status, JSON.stringify(o)).toBe(status);
        noCors(r);
        expect(r.body).not.toContain("SECRET");
        expect(r.headers.connection).toBe("close");
      }
      expect(records(root)).toBe(n);
      // Every host form of the loopback name and an allowed Origin go through; the answers carry no CORS either.
      for (const h of [`127.0.0.1:${p}`, `localhost:${p}`, `[::1]:${p}`]) {
        const r = await raw(p, { headers: { ...json, ...auth, host: h, origin: "https://app.example" }, body: rpc(1, "tools/list") });
        expect(r.status, h).toBe(200);
        noCors(r);
        expect((JSON.parse(r.body) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name)).toEqual(["recall", "perfume"]);
      }
      expect(records(root)).toBe(n);
    } finally {
      await s.close();
    }
  });

  it("every method but POST is refused: OPTIONS 403, CONNECT closed unanswered, the others Node parses 405 with Allow: POST, an unknown one 400; a POST is answered in JSON, never an event stream", async () => {
    const root = withTraces(0, 0);
    const s = await serve({ root });
    const p = s.http.port;
    try {
      const n = records(root);
      for (const m of METHODS.filter((x) => x !== "POST")) {
        const got = await exchange(p, `${m} /mcp HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\nAuthorization: Bearer ${TOKEN}\r\nAccept: application/json, text/event-stream\r\nContent-Length: 0\r\n\r\n`);
        expect(got, m).toMatch(m === "CONNECT" ? /^$/ : m === "OPTIONS" ? /^HTTP\/1\.1 403 / : /^HTTP\/1\.1 405 [^]*\r\nAllow: POST\r\n/);
        expect(got, m).not.toMatch(/access-control-|event-stream/i);
      }
      expect(await exchange(p, `BREW /mcp HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\n\r\n`)).toMatch(/^HTTP\/1\.1 400 /);
      const r = await raw(p, { headers: { ...json, ...auth }, body: recallBody(1) });
      expect([r.status, r.headers["content-type"]]).toEqual([200, "application/json"]);
      // Only the POST wrote anything (its trace).
      expect(records(root)).toBe(n + 1);
    } finally {
      await s.close();
    }
  });

  it("a body over 64 KiB gets 413 before it is read: a declared Content-Length at once, a chunked one as soon as it passes the limit", async () => {
    const root = withTraces(0, 0);
    const s = await serve({ root });
    try {
      const n = records(root);
      // Only the headers are sent; the answer comes without waiting for the 70000 bytes announced.
      const declared = await raw(s.http.port, { headers: { ...json, ...auth, "content-length": "70000" }, chunked: Buffer.alloc(0) });
      expect(declared.status).toBe(413);
      // Chunked: one byte past the limit, and the request is never finished by the client.
      const chunked = await raw(s.http.port, { headers: { ...json, ...auth, "transfer-encoding": "chunked" }, chunked: Buffer.alloc(HTTP_LIMITS.body + 1, 0x20) });
      expect(chunked.status).toBe(413);
      // Without a token the same request is 401: the size is checked only after the token.
      expect((await raw(s.http.port, { headers: { ...json, "content-length": "70000" }, chunked: Buffer.alloc(0) })).status).toBe(401);
      // Exactly at the limit is fine (a JSON body padded with spaces).
      const body = rpc(1, "tools/list");
      expect((await raw(s.http.port, { headers: { ...json, ...auth }, body: body + " ".repeat(HTTP_LIMITS.body - Buffer.byteLength(body)) })).status).toBe(200);
      expect((await raw(s.http.port, { headers: { ...json, ...auth }, body: "{" })).status).toBe(400);
      expect(records(root)).toBe(n);
    } finally {
      await s.close();
    }
  });

  it("at most 4 requests in flight: the 5th gets 503 at once; the 4 finish and a slot is free again", async () => {
    const root = withTraces(0, 0);
    const g = gated();
    const s = await serve({ root, retriever: g.retriever });
    try {
      const four = [1, 2, 3, 4].map((i) => raw(s.http.port, { headers: { ...json, ...auth }, body: recallBody(i) }));
      await g.started();
      // One recall is retrieving; the other three wait in the namespace's queue, each holding a slot.
      await new Promise((r) => setTimeout(r, 200));
      const fifth = await raw(s.http.port, { headers: { ...json, ...auth }, body: recallBody(5, MARKER) });
      expect(fifth.status).toBe(503);
      expect(fifth.body).not.toContain("SECRET");
      // With every slot taken, a request without the token is still 401: it never reaches the slots.
      expect((await raw(s.http.port, { headers: json, body: recallBody(7, MARKER) })).status).toBe(401);
      expect(g.calls()).toBe(1);
      for (let i = 1; i <= 4; i++) {
        await until(() => g.calls() === i);
        g.release();
      }
      expect((await Promise.all(four)).map((r) => r.status)).toEqual([200, 200, 200, 200]);
      const sixth = raw(s.http.port, { headers: { ...json, ...auth }, body: recallBody(6) });
      await until(() => g.calls() === 5);
      g.release();
      expect((await sixth).status).toBe(200);
    } finally {
      g.release();
      await s.close();
    }
  });
});

describe("the 11.12 limits over HTTP (AC-14)", () => {
  it("the SDK client sees only recall and perfume; ns and unknown tools are errors with no write; a recall and a perfume work", async () => {
    const root = withTraces(0, 0);
    const s = await serve({ root });
    const client = await sdkClient(s.http.port);
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["recall", "perfume"]);
      const n = records(root);
      expect((await call(client, "recall", { query: MARKER, ns: NS })).body).toEqual({ error: "tool.ns_refused", field: "ns" });
      expect((await call(client, "retract", { target: 0 })).body).toEqual({ error: "tool.unknown" });
      expect(records(root)).toBe(n);
      expect((await call(client, "recall", { query: "绿茶" })).isError).toBe(false);
      expect((await call(client, "perfume", { content: "我喜欢喝绿茶。", cites: [0], suggested_kind: "naming" })).isError).toBe(false);
      expect(records(root)).toBe(n + 2);
      // A client with the wrong token cannot even connect.
      await expect(sdkClient(s.http.port, WRONG)).rejects.toThrow();
      expect(records(root)).toBe(n + 2);
    } finally {
      await client.close();
      await s.close();
    }
  });

  it("with 59 single traces in the window, of 4 recalls arriving together over HTTP at most 1 is let through", async () => {
    const root = withTraces(59, 1000);
    const s = await serve({ root });
    const client = await sdkClient(s.http.port);
    try {
      const rs = await Promise.all([1, 2, 3, 4].map(() => call(client, "recall", { query: "绿茶" })));
      expect(rs.filter((r) => !r.isError)).toHaveLength(1);
      expect(rs.filter((r) => r.body.error === "recall.rate_limited")).toHaveLength(3);
      expect(readLog(root, NS).filter((e) => e.type === "trace")).toHaveLength(60);
    } finally {
      await client.close();
      await s.close();
    }
  });

  it("a client that goes away mid-call releases neither the queue nor the count: the call finishes in the queue and still counts", async () => {
    // 255 traces an hour ago: outside the rate window, one short of the total.
    const root = withTraces(255, 3_600_000);
    const g = gated();
    const s = await serve({ root, retriever: g.retriever });
    try {
      const abort = new AbortController();
      const a = raw(s.http.port, { headers: { ...json, ...auth }, body: recallBody(1), signal: abort.signal }).catch((e: unknown) => e);
      await g.started();
      abort.abort();
      expect(await a).toBeInstanceOf(Error);
      // The next recall waits behind the abandoned one: the queue was not released by the disconnect.
      let b: Reply | undefined;
      const bp = raw(s.http.port, { headers: { ...json, ...auth }, body: recallBody(2) }).then((r) => (b = r));
      await new Promise((r) => setTimeout(r, 300));
      expect(b).toBeUndefined();
      expect(g.calls()).toBe(1);
      // The abandoned call's retrieval fails, so it leaves no trace; it was let through, so it still counts.
      g.release(true);
      await bp;
      const result = (JSON.parse((b as Reply).body) as { result: { content: { text: string }[] } }).result.content[0]?.text;
      expect(JSON.parse(result as string)).toEqual({ error: "recall.quota_exceeded" });
      expect(g.calls()).toBe(1);
      expect(readLog(root, NS).filter((e) => e.type === "trace")).toHaveLength(255);
    } finally {
      g.release();
      await s.close();
    }
  });

  it("no answer holds a slot past the call timeout: four recalls whose retriever never returns are each answered recall.timeout, and the slots are free again", async () => {
    const root = withTraces(0, 0);
    let calls = 0;
    const retriever: Retriever = {
      name: "stuck@1",
      retrieve: () => {
        calls++;
        return new Promise<never>(() => undefined);
      },
    };
    const s = await serve({ root, retriever, callTimeoutMs: 100 });
    try {
      const four = await Promise.all([1, 2, 3, 4].map((i) => raw(s.http.port, { headers: { ...json, ...auth }, body: recallBody(i) })));
      const text = (r: Reply) => (JSON.parse(r.body) as { result: { content: { text: string }[] } }).result.content[0]?.text;
      expect(four.map((r) => [r.status, text(r)])).toEqual([1, 2, 3, 4].map(() => [200, '{"error":"recall.timeout"}']));
      expect(calls).toBe(4);
      expect((await raw(s.http.port, { headers: { ...json, ...auth }, body: rpc(5, "tools/list") })).status).toBe(200);
    } finally {
      await s.close();
    }
  });
});

/**
 * A raw TCP exchange: send `head`, then, once the received text matches `then[0]`, send `then[1]`; resolves with
 * everything received when the server closes the connection.
 */
function wire(port: number, head: string, then?: [RegExp, string]): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = connect({ host: "127.0.0.1", port }, () => sock.write(head));
    let got = "";
    let sent = false;
    sock.setEncoding("utf8");
    sock.on("data", (d: string) => {
      got += d;
      if (then && !sent && then[0].test(got)) {
        sent = true;
        sock.write(then[1]);
      }
    });
    sock.on("close", () => resolve(got));
    sock.on("error", reject);
  });
}

describe("one message per POST, timeouts and 100-continue (spec 11.12, AC-15)", () => {
  it("a JSON-RPC batch is refused with 400 before dispatch: nothing written, no slot kept, the server still serves and closes", async () => {
    const root = withTraces(0, 0);
    const s = await serve({ root });
    try {
      const n = records(root);
      // A request cancelled by a message of its own batch would get no answer from the SDK and hold its slot forever.
      const cancelled = JSON.stringify([JSON.parse(recallBody(1, MARKER)), { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }]);
      const many = JSON.stringify(Array.from({ length: 100 }, (_, i) => JSON.parse(recallBody(i + 1, MARKER))));
      for (const body of [cancelled, cancelled, cancelled, cancelled, cancelled, many, "[]"]) {
        const r = await raw(s.http.port, { headers: { ...json, ...auth }, body });
        expect([r.status, r.body]).toEqual([400, '{"error":"http.batch_refused"}']);
      }
      expect(records(root)).toBe(n);
      // All four slots are free: four recalls at once all get through.
      const four = await Promise.all([1, 2, 3, 4].map((i) => raw(s.http.port, { headers: { ...json, ...auth }, body: recallBody(i) })));
      expect(four.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    } finally {
      // close() must return: no request is left hanging.
      await s.close();
    }
  });

  it("headers not in within the header timeout get 408 and the connection is closed; a body not in within the body timeout gets 408", async () => {
    const root = withTraces(0, 0);
    // Shorter timeouts through the library option only; the CLI always uses HTTP_LIMITS (10 s each).
    const s = await serve({ root }, [], undefined, { headersMs: 300, bodyMs: 300 });
    try {
      const n = records(root);
      const half = await wire(s.http.port, `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${s.http.port}\r\nAuthorization: Bearer ${TOKEN}\r\n`);
      expect(half).toMatch(/^HTTP\/1\.1 408 /);
      const noBody = await wire(s.http.port, `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${s.http.port}\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n`);
      expect(noBody).toMatch(/^HTTP\/1\.1 408 /);
      expect(noBody).toContain('{"error":"http.body_timeout"}');
      expect(s.lines.map((l) => l.split(" ").slice(3).join(" "))).toEqual(["408 0 http.header_timeout", "408 0 http.body_timeout"]);
      expect(records(root)).toBe(n);
    } finally {
      await s.close();
    }
  });

  it("Expect: 100-continue gets 100 only after the checks: without the token 401 and no 100; with it 100, then the answer", async () => {
    const root = withTraces(0, 0);
    const s = await serve({ root });
    try {
      const body = rpc(1, "tools/list");
      const head = (a: string) =>
        `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${s.http.port}\r\n${a}Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: ${Buffer.byteLength(body)}\r\nExpect: 100-continue\r\nConnection: close\r\n\r\n`;
      const refused = await wire(s.http.port, head(""));
      expect(refused).toMatch(/^HTTP\/1\.1 401 /);
      expect(refused).not.toContain("100 Continue");
      const ok = await wire(s.http.port, head(`Authorization: Bearer ${TOKEN}\r\n`), [/100 Continue\r\n\r\n/, body]);
      expect(ok).toMatch(/^HTTP\/1\.1 100 Continue\r\n\r\nHTTP\/1\.1 200 /);
      expect(ok).toContain('"recall"');
    } finally {
      await s.close();
    }
  });
});

describe("connections: malformed requests, keep-alive and the connection cap (spec 11.12, AC-15)", () => {
  it("a malformed request is answered 400 only when nothing is in flight on its connection; behind a request in flight the connection is closed unanswered, and that call goes on", async () => {
    const root = withTraces(0, 0);
    const g = gated();
    const s = await serve({ root, retriever: g.retriever });
    const p = s.http.port;
    try {
      const n = records(root);
      // Alone: 400, and a log line with neither a path nor the query.
      expect(await exchange(p, `GET /mcp?token=${TOKEN} HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\nno colon here\r\n\r\n`)).toMatch(/^HTTP\/1\.1 400 /);
      expect(s.lines.map((l) => l.replace(/^\S+ /, ""))).toEqual(["- - 400 0 http.bad_request"]);
      // Pipelined behind a recall still in flight: an answer now would read as the recall's, so none is sent.
      const body = recallBody(1);
      expect(await exchange(p, `${post(p, body)}NOT HTTP\r\n\r\n`)).toBe("");
      // One log line says the connection was closed unanswered (status -).
      expect(s.lines[1]?.replace(/^\S+ /, "")).toBe("- - - 0 http.bad_request");
      await g.started();
      g.release();
      await until(() => s.lines.length === 3);
      expect(s.lines[2]?.replace(/^\S+ /, "")).toBe(`POST /mcp 200 ${Buffer.byteLength(body)}`);
      expect(records(root)).toBe(n + 1);
      // Its slot was freed: four requests at once all get through.
      const four = await Promise.all([2, 3, 4, 5].map((i) => raw(p, { headers: { ...json, ...auth }, body: rpc(i, "tools/list") })));
      expect(four.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    } finally {
      g.release();
      await s.close();
    }
  });

  it("headers over Node's limit (16 KiB) with nothing in flight are answered 431, with one log line http.headers_too_large holding neither the path nor the query", async () => {
    const root = withTraces(0, 0);
    const s = await serve({ root });
    const p = s.http.port;
    try {
      const n = records(root);
      expect(await exchange(p, `GET /mcp?token=${TOKEN} HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\nX-Big: ${"x".repeat(20_000)}\r\n\r\n`)).toMatch(/^HTTP\/1\.1 431 /);
      expect(s.lines.map((l) => l.replace(/^\S+ /, ""))).toEqual(["- - 431 0 http.headers_too_large"]);
      expect(records(root)).toBe(n);
    } finally {
      await s.close();
    }
  });

  it("an idle keep-alive connection is closed after the keep-alive timeout, 5 s by default (announced as Keep-Alive: timeout=5); until then it carries further requests", async () => {
    const root = withTraces(0, 0);
    let s = await serve({ root });
    try {
      const c = await open(s.http.port);
      expect((await c.send(post(s.http.port, rpc(1, "tools/list")))).head).toMatch(/^HTTP\/1\.1 200 [^]*\r\nKeep-Alive: timeout=5(\r\n|$)/i);
      c.destroy();
    } finally {
      await s.close();
    }
    // Shorter through the library option: two requests on one connection, then the server closes it once idle.
    s = await serve({ root }, [], undefined, { keepAliveMs: 300 });
    try {
      const c = await open(s.http.port);
      for (const id of [1, 2]) expect((await c.send(post(s.http.port, rpc(id, "tools/list")))).head).toMatch(/^HTTP\/1\.1 200 /);
      const idle = Date.now();
      await c.closed;
      expect(Date.now() - idle).toBeGreaterThanOrEqual(250);
    } finally {
      await s.close();
    }
  });

  it("pipelined behind a request in flight, a header timeout (408) or headers too large (431) close the connection unanswered, with one log line holding neither the path nor the query", async () => {
    const root = withTraces(0, 0);
    const g = gated();
    const s = await serve({ root, retriever: g.retriever }, [], undefined, { headersMs: 300 });
    const p = s.http.port;
    const strip = (): string[] => s.lines.map((l) => l.replace(/^\S+ /, ""));
    try {
      // A recall held in flight, then the start of a second request whose headers never end: closed at the header
      // timeout, nothing written back (an answer would read as the recall's).
      const first = recallBody(1);
      const timedOut = exchange(p, `${post(p, first)}GET /mcp?token=${TOKEN} HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\n`);
      await g.started();
      expect(await timedOut).toBe("");
      expect(strip()).toEqual(["- - - 0 http.header_timeout"]);
      g.release();
      await until(() => s.lines.length === 2);
      expect(strip()[1]).toBe(`POST /mcp 200 ${Buffer.byteLength(first)}`);
      // Behind another recall in flight, a request whose headers are over Node's limit (16 KiB).
      const big = exchange(p, `${post(p, recallBody(2))}GET /mcp?token=${TOKEN} HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\nX-Big: ${"x".repeat(20_000)}\r\n\r\n`);
      await until(() => g.calls() === 2);
      expect(await big).toBe("");
      expect(strip()[2]).toBe("- - - 0 http.headers_too_large");
      g.release();
      await until(() => s.lines.length === 4);
      for (const l of s.lines) for (const bad of [TOKEN, "?", "token", "GET"]) expect(l).not.toContain(bad);
    } finally {
      g.release();
      await s.close();
    }
  });

  it("an idle keep-alive connection closes at the keep-alive timeout itself, not a second later (no keepAliveTimeoutBuffer)", async () => {
    const root = withTraces(0, 0);
    const s = await serve({ root }, [], undefined, { keepAliveMs: 300 });
    try {
      const c = await open(s.http.port);
      expect((await c.send(post(s.http.port, rpc(1, "tools/list")))).head).toMatch(/^HTTP\/1\.1 200 /);
      const idle = Date.now();
      await c.closed;
      const took = Date.now() - idle;
      // Node's default buffer would add 1000 ms (measured on Node 24: 1315 ms with it, 309 ms without). The option exists
      // from Node 22.19.0 / 24.6.0; on 22.13-22.18 Node adds a fixed 1000 ms and this upper bound does not hold there
      // (src/mcp/README.md). CI runs the latest 22 (.nvmrc).
      expect(took).toBeGreaterThanOrEqual(250);
      expect(took).toBeLessThan(900);
    } finally {
      await s.close();
    }
  });

  it("at most 16 connections: a 17th is closed at once and unanswered; once one of them closes, a new connection is served", async () => {
    const root = withTraces(0, 0);
    const s = await serve({ root });
    const p = s.http.port;
    const held: Conn[] = [];
    try {
      // 16 connections, each answered once (so the server has taken it) and kept open.
      for (let i = 1; i <= HTTP_LIMITS.connections; i++) {
        const c = await open(p);
        held.push(c);
        expect((await c.send(post(p, rpc(i, "tools/list")))).head).toMatch(/^HTTP\/1\.1 200 /);
      }
      // The 17th: closed at once, and a whole request on it gets no answer.
      expect(await exchange(p, post(p, rpc(17, "tools/list")))).toBe("");
      // One of the 16 asks to close: answered, then closed by the server, and its place is free again.
      const first = held[0] as Conn;
      expect((await first.send(post(p, rpc(18, "tools/list"), "Connection: close\r\n"))).head).toMatch(/^HTTP\/1\.1 200 /);
      await first.closed;
      expect((await raw(p, { headers: { ...json, ...auth }, body: rpc(19, "tools/list") })).status).toBe(200);
    } finally {
      for (const c of held) c.destroy();
      await s.close();
    }
  });
});

describe("faults and diagnostics (AC-16)", () => {
  it("a key-like key anywhere in a request is echoed by no answer and no log line", async () => {
    const root = withTraces(0, 0);
    const pasted = ["sk", "SYNTHETIC", "pasted", "Q7w2Lp9Zx4Rv8Tn1"].join("-");
    const s = await serve({ root });
    try {
      const bodies = [
        rpc(1, "tools/call", { name: "recall", arguments: { query: "绿茶", [pasted]: 1 } }),
        rpc(2, "tools/call", { name: "perfume", arguments: { content: "x", cites: [0], suggested_kind: "naming", [pasted]: 1 } }),
        rpc(3, "tools/call", { name: "recall", arguments: { query: "绿茶" }, [pasted]: 1 }),
        rpc(4, "tools/list", { [pasted]: { [pasted]: 1 } }),
        rpc(5, "no/such/method", { [pasted]: 1 }),
        JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/list", [pasted]: 1 }),
        JSON.stringify({ jsonrpc: "2.0", id: 7, [pasted]: 1 }),
        `{"jsonrpc":"2.0","id":8,"method":"tools/list","${pasted}":`,
      ];
      const answers: string[] = [];
      for (const body of bodies) answers.push((await raw(s.http.port, { headers: { ...json, ...auth }, body })).body);
      expect(answers.join("\n")).toContain("recall.bad_arguments");
      expect(answers.join("\n")).toContain("perfume.bad_input");
      for (const text of [...answers, ...s.lines]) for (let i = 0; i + 6 <= pasted.length; i++) expect(text).not.toContain(pasted.slice(i, i + 6));
    } finally {
      await s.close();
    }
  });

  it("an exception in the handler is answered 500 without its message, and the process goes on serving", async () => {
    const root = withTraces(0, 0);
    let first = true;
    const s = await serve({ root }, [], (ns) => () => {
      if (first) {
        first = false;
        throw new Error(MARKER);
      }
      return createMcpServer(ns, { version: "0.0.0" });
    });
    try {
      const r = await raw(s.http.port, { headers: { ...json, ...auth }, body: rpc(1, "tools/list") });
      expect([r.status, r.body]).toEqual([500, '{"error":"internal"}']);
      expect((await raw(s.http.port, { headers: { ...json, ...auth }, body: rpc(2, "tools/list") })).status).toBe(200);
    } finally {
      await s.close();
    }
  });

  it("log lines hold time, method, path, status, bytes and a code only: never the token, a body, query text, record content or a query string", async () => {
    const root = tempRoot();
    host(root, (w) => typed(w, `${MARKER} 绿茶`));
    const s = await serve({ root });
    try {
      await raw(s.http.port, { headers: { ...json, authorization: `Bearer ${WRONG}` }, body: recallBody(1, MARKER) });
      await raw(s.http.port, { path: `/mcp?token=${TOKEN}`, headers: { ...json, ...auth }, body: recallBody(2, MARKER) });
      await raw(s.http.port, { path: `/${encodeURIComponent(MARKER)}`, headers: { ...json, ...auth }, body: recallBody(3, MARKER) });
      await raw(s.http.port, { headers: { ...json, ...auth }, body: recallBody(4, "绿茶") });
      expect(s.lines).toHaveLength(4);
      for (const l of s.lines) {
        expect(l).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z (POST) (\/mcp|-) \d{3} \d+( [a-z_.]+)?$/);
        for (const bad of [TOKEN, WRONG, "SECRET", "绿茶", "?", "token"]) expect(l).not.toContain(bad);
      }
    } finally {
      await s.close();
    }
  });

  it("only the token variable is read, once, through the CLI's env getter; the only environment access in src/mcp and src/cli is that getter", async () => {
    const root = withTraces(0, 0);
    const asked: string[] = [];
    let err = "";
    let stop: () => void = () => undefined;
    const done = main(["mcp", "--root", root, "--ns", NS, "--session", "s1", "--http", "127.0.0.1:0", "--token-env", "PALMANAS_TEST_TOKEN"], {
      out: () => undefined,
      err: (x) => (err += x),
      stdin: () => "",
      env: (name) => (asked.push(name), TOKEN),
      stop: new Promise<void>((r) => (stop = r)),
    });
    await until(() => /listening 127\.0\.0\.1:\d+\n/.test(err));
    const port = Number(/listening 127\.0\.0\.1:(\d+)/.exec(err)?.[1]);
    expect((await raw(port, { headers: json, body: rpc(1, "tools/list") })).status).toBe(401);
    expect((await raw(port, { headers: { ...json, ...auth }, body: rpc(2, "tools/list") })).status).toBe(200);
    stop();
    expect(await done).toBe(0);
    expect(asked).toEqual(["PALMANAS_TEST_TOKEN"]);
    expect(err).not.toContain(TOKEN);
    const runMjs = readFileSync(new URL("../src/cli/run.mjs", import.meta.url), "utf8");
    expect(runMjs.split("process.env").length - 1).toBe(1);
    expect(runMjs).toContain("env: (name) => process.env[name],");
  });
});
