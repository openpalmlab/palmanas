// `palmanas mcp` over stdio with the SDK's own client, in a real subprocess (spec v1 section 11.12, AC-14, AC-16).
// The limits are read from the log, so they hold across restarts. All data is synthetic.
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { LogWriter, readLog } from "../src/log/index.js";
import { createMcpServer, HTTP_LIMITS, McpNamespace, serveStdio, STDIO_MAX_MESSAGE_BYTES } from "../src/mcp/index.js";
import { call, cli, host, hostDream, hostPerfumes, hostTraces, NS, overStdio, TIMEOUT, typed } from "./fixtures/mcp.js";
import { tempRoot } from "./fixtures/log/helpers.js";

const MARKER = "SECRET-MARKER-私密";
const records = (root: string) => readLog(root, NS).length;

describe("palmanas mcp over stdio (AC-14)", () => {
  it(
    "tools/list shows only recall and perfume; ns, mode manas, an unknown tool and an unknown argument are errors with no log write; stderr holds no request content",
    async () => {
      const root = tempRoot();
      host(root, (w) => typed(w, "我喜欢喝绿茶。"));
      const s = await overStdio(root);
      try {
        expect((await s.client.listTools()).tools.map((t) => t.name)).toEqual(["recall", "perfume"]);
        const n = records(root);
        expect((await call(s.client, "recall", { query: MARKER, ns: NS })).body).toEqual({ error: "tool.ns_refused", field: "ns" });
        expect((await call(s.client, "perfume", { content: MARKER, cites: [0], suggested_kind: "naming", ns: NS })).body).toEqual({ error: "tool.ns_refused", field: "ns" });
        expect((await call(s.client, "recall", { query: MARKER, mode: "manas" })).body).toEqual({ error: "recall.mode_refused", field: "mode" });
        expect((await call(s.client, "retract", { target: 0 })).body).toEqual({ error: "tool.unknown" });
        expect((await call(s.client, "recall", { query: MARKER, [MARKER]: 1 })).body).toEqual({ error: "recall.bad_arguments" });
        expect((await call(s.client, "perfume", { content: MARKER, cites: [0], suggested_kind: "naming", realm: "observed" })).body).toEqual({ error: "perfume.bad_input" });
        expect(records(root)).toBe(n);
        // The process is still serving, and a valid call writes.
        expect((await call(s.client, "recall", { query: "绿茶" })).isError).toBe(false);
        expect((await call(s.client, "perfume", { content: "我喜欢喝绿茶。", cites: [0], suggested_kind: "naming" })).isError).toBe(false);
        expect(s.stderr()).not.toContain("SECRET");
      } finally {
        await s.close();
      }
      expect(records(root)).toBe(3);
    },
    TIMEOUT,
  );

  it(
    "perfume counts come from the log: rate limited after a restart, total reset only by a dream record",
    async () => {
      const root = tempRoot();
      // 30 perfumes just now: over the rate for the next minute, whatever the server process.
      hostPerfumes(root, 30, "我喜欢喝绿茶。", host(root, (w) => typed(w, "我喜欢喝绿茶。")), new Date());
      let s = await overStdio(root);
      try {
        expect((await call(s.client, "perfume", { content: "我喜欢喝绿茶。", cites: [0], suggested_kind: "naming" })).body).toEqual({ error: "perfume.rate_limited" });
      } finally {
        await s.close();
      }
      // 256 perfumes an hour ago: the rate is fine, the total is not, until a dream record.
      const old = tempRoot();
      const hourAgo = new Date(Date.now() - 3_600_000);
      hostPerfumes(old, 256, "我喜欢喝绿茶。", host(old, (w) => typed(w, "我喜欢喝绿茶。"), { clock: () => hourAgo }), hourAgo);
      s = await overStdio(old);
      try {
        expect((await call(s.client, "perfume", { content: "我喜欢喝绿茶。", cites: [0], suggested_kind: "naming" })).body).toEqual({ error: "perfume.quota_exceeded" });
      } finally {
        await s.close();
      }
      host(old, hostDream, { clock: () => new Date(Date.now() - 3_600_000) });
      s = await overStdio(old);
      try {
        expect((await call(s.client, "perfume", { content: "我喜欢喝绿茶。", cites: [0], suggested_kind: "naming" })).isError).toBe(false);
      } finally {
        await s.close();
      }
    },
    TIMEOUT,
  );

  it(
    "recall: with 59 single traces in the window, of 4 calls arriving together at most 1 is let through, and after a restart none",
    async () => {
      const root = tempRoot();
      host(root, (w) => typed(w, "我喜欢喝绿茶。"));
      hostTraces(root, 59, new Date());
      let s = await overStdio(root);
      try {
        const rs = await Promise.all([1, 2, 3, 4].map(() => call(s.client, "recall", { query: "绿茶" })));
        expect(rs.filter((r) => !r.isError)).toHaveLength(1);
        expect(rs.filter((r) => r.body.error === "recall.rate_limited")).toHaveLength(3);
      } finally {
        await s.close();
      }
      s = await overStdio(root);
      try {
        expect((await call(s.client, "recall", { query: "绿茶" })).body).toEqual({ error: "recall.rate_limited" });
      } finally {
        await s.close();
      }
      expect(readLog(root, NS).filter((e) => e.type === "trace")).toHaveLength(60);
    },
    TIMEOUT,
  );

  it(
    "a startup failure prints only its code: the namespace's writer is held by the host, which must not share it",
    () => {
      const root = tempRoot();
      const w = LogWriter.open(root, NS);
      try {
        typed(w, MARKER);
        const r = cli(["mcp", "--root", root, "--ns", NS, "--session", "s1"], "");
        expect(r.status).toBe(1);
        expect(r.err).toBe("palmanas mcp: lock.held\n");
        expect(r.out).toBe("");
      } finally {
        w.close();
      }
    },
    TIMEOUT,
  );
});

describe("one stdio message over the limit (spec 11.12, stdio)", () => {
  /** A server on in-process streams, as `palmanas mcp` runs it; `next()` resolves with the next line it writes. */
  async function stdioPair(root: string) {
    const ns = McpNamespace.open({ root, ns: NS, session: "s1", importance: { id: "fixed@1", fn: () => 800 } });
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    const waiting: ((l: string) => void)[] = [];
    let rest = "";
    output.on("data", (d: Buffer) => {
      rest += d.toString("utf8");
      for (let nl = rest.indexOf("\n"); nl >= 0; nl = rest.indexOf("\n")) {
        const l = rest.slice(0, nl);
        rest = rest.slice(nl + 1);
        const w = waiting.shift();
        if (w) w(l);
        else lines.push(l);
      }
    });
    const served = serveStdio(createMcpServer(ns, { version: "0.0.0" }), input, output);
    const next = (ms = 5000): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const l = lines.shift();
        if (l !== undefined) return resolve(JSON.parse(l) as Record<string, unknown>);
        const t = setTimeout(() => reject(new Error("no answer")), ms);
        waiting.push((x) => {
          clearTimeout(t);
          resolve(JSON.parse(x) as Record<string, unknown>);
        });
      });
    const send = (s: string) => input.write(s);
    const close = async () => {
      input.end();
      await served;
      ns.close();
    };
    return { next, send, close };
  }
  const recall = (id: number, query: string) => `${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "recall", arguments: { query } } })}\n`;
  /** A tools/list request of exactly `bytes` bytes before its newline (JSON whitespace pads it). */
  const list = (id: number, bytes: number) => {
    const head = `{"jsonrpc":"2.0","id":${id},"method":"tools/list"`;
    return `${head}${" ".repeat(bytes - head.length - 1)}}\n`;
  };

  it(
    "an 11 MiB message is refused with stdio.too_large and nothing written; the server goes on answering",
    async () => {
      const root = tempRoot();
      host(root, (w) => typed(w, "我喜欢喝绿茶。"));
      const s = await stdioPair(root);
      try {
        // Written in 1 MiB pieces, as a pipe delivers it.
        const big = recall(1, "茶".repeat(Math.ceil((11 * 1024 * 1024) / 3)));
        for (let i = 0; i < big.length; i += 1024 * 1024) s.send(big.slice(i, i + 1024 * 1024));
        expect(await s.next()).toEqual({ jsonrpc: "2.0", error: { code: -32600, message: "stdio.too_large" } });
        s.send(recall(2, "绿茶"));
        const r = await s.next();
        expect(r).toMatchObject({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text" }] } });
        expect(r.result).not.toHaveProperty("isError");
      } finally {
        await s.close();
      }
      // The refused recall left no trace; the later one did.
      expect(records(root)).toBe(2);
    },
    TIMEOUT,
  );

  it(
    "the limit is STDIO_MAX_MESSAGE_BYTES, the HTTP body limit: a line of exactly that many bytes is served, one byte more is refused",
    async () => {
      expect(STDIO_MAX_MESSAGE_BYTES).toBe(HTTP_LIMITS.body);
      const root = tempRoot();
      host(root, (w) => typed(w, "我喜欢喝绿茶。"));
      const s = await stdioPair(root);
      try {
        s.send(list(1, STDIO_MAX_MESSAGE_BYTES));
        expect(await s.next()).toMatchObject({ id: 1, result: { tools: [{ name: "recall" }, { name: "perfume" }] } });
        s.send(list(2, STDIO_MAX_MESSAGE_BYTES + 1));
        expect(await s.next()).toEqual({ jsonrpc: "2.0", error: { code: -32600, message: "stdio.too_large" } });
        // Several messages in one chunk are each served.
        s.send(list(3, 100) + list(4, 100));
        expect(await s.next()).toMatchObject({ id: 3 });
        expect(await s.next()).toMatchObject({ id: 4 });
      } finally {
        await s.close();
      }
    },
    TIMEOUT,
  );

  it(
    "input that ends inside a line: the whole lines before it are answered, the partial line is dropped unanswered",
    async () => {
      const root = tempRoot();
      host(root, (w) => typed(w, "我喜欢喝绿茶。"));
      const s = await stdioPair(root);
      s.send(recall(1, "绿茶") + recall(2, "绿茶").slice(0, -1));
      expect(await s.next()).toMatchObject({ id: 1 });
      await s.close();
      await expect(s.next(500)).rejects.toThrow("no answer");
      // Only the whole recall left a trace.
      expect(records(root)).toBe(2);
    },
    TIMEOUT,
  );

  it(
    "the SDK's own client survives a stdio.too_large reply (no id): its transport stays open and the next call is answered",
    async () => {
      const root = tempRoot();
      host(root, (w) => typed(w, "我喜欢喝绿茶。"));
      const s = await overStdio(root);
      let closed = false;
      const errors: Error[] = [];
      s.client.onclose = () => (closed = true);
      s.client.onerror = (e) => errors.push(e);
      try {
        // The reply names no id, so the client cannot match it to the call, which times out on the client's side.
        const big = { name: "recall", arguments: { query: "茶".repeat(STDIO_MAX_MESSAGE_BYTES / 3 + 1) } };
        await expect(s.client.callTool(big, undefined, { timeout: 2000 })).rejects.toThrow(/timed out/i);
        expect(errors.length).toBeGreaterThan(0); // the reply did reach the client
        expect(closed).toBe(false);
        expect((await call(s.client, "recall", { query: "绿茶" })).isError).toBe(false);
      } finally {
        await s.close();
      }
      // The refused recall left no trace; the later one did.
      expect(records(root)).toBe(2);
    },
    TIMEOUT,
  );
});
