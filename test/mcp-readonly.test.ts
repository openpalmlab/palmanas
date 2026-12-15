// The MCP read-only mode and the startup verify gate (spec v1 section 11.12, "Read-only mode" and "Startup
// verify"). All data is synthetic; the HTTP server listens on a free loopback port.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { projectionVerifyExtension, replayLog } from "../src/alaya/index.js";
import { main } from "../src/cli/main.js";
import { FakeDreamBackend, runDream } from "../src/dream/index.js";
import { LogWriter, nsDir, readLog, verifyLog } from "../src/log/index.js";
import { createMcpServer, McpNamespace, McpReadOnlyNamespace, toolList } from "../src/mcp/index.js";
import type { McpReadOnlyOptions } from "../src/mcp/index.js";
import { Bm25Retriever } from "../src/recall/index.js";
import type { Retriever } from "../src/recall/index.js";
import { call, cli, host, hostPerfume, hostTraces, NS, overStdio, TIMEOUT, typed } from "./fixtures/mcp.js";
import { tempRoot } from "./fixtures/log/helpers.js";

const TOKEN = "t".repeat(40);
const T = Date.parse("2026-11-29T12:00:00.000Z");
const perfumeArgs = { content: "我喜欢喝绿茶。", cites: [0], suggested_kind: "naming" };

/** Every file of the namespace directory with its bytes: equal snapshots mean nothing was written, no lock taken. */
function snapshot(root: string): Record<string, string> {
  const dir = nsDir(root, NS);
  return Object.fromEntries(readdirSync(dir).map((f) => [f, readFileSync(join(dir, f)).toString("base64")]));
}

/** A tampered log that the writer still opens: one character of record 0 written as a JSON escape (non_canonical_line). */
function tamper(root: string): void {
  const f = join(nsDir(root, NS), "000001.jsonl");
  const text = readFileSync(f, "utf8");
  const changed = text.replace("绿", "\\u7eff");
  expect(changed).not.toBe(text);
  writeFileSync(f, changed);
}

async function readOnlyInProcess(opts: Partial<McpReadOnlyOptions> & { root: string }): Promise<{ client: Client; close: () => Promise<void> }> {
  const ns = McpReadOnlyNamespace.open({ ns: NS, ...opts });
  const server = createMcpServer(ns, { version: "0.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "test-agent", version: "0.0.0" });
  await client.connect(ct);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
      ns.close();
    },
  };
}

describe("read-only mode (section 11.12)", () => {
  it("toolList lists recall alone when read-only, both tools otherwise", () => {
    expect(toolList({ mode: "raw", readOnly: true }).map((t) => t.name)).toEqual(["recall"]);
    expect(toolList({ mode: "raw" }).map((t) => t.name)).toEqual(["recall", "perfume"]);
  });

  it("lists recall only; perfume and other names are tool.unknown; recall answers and leaves every file byte for byte; no lock is held", async () => {
    const root = tempRoot();
    host(root, (w) => typed(w, "我喜欢喝绿茶。"));
    const before = snapshot(root);
    const s = await readOnlyInProcess({ root });
    try {
      expect((await s.client.listTools()).tools.map((t) => t.name)).toEqual(["recall"]);
      expect((await call(s.client, "perfume", perfumeArgs)).body).toEqual({ error: "tool.unknown" });
      expect((await call(s.client, "retract", { target: 0 })).body).toEqual({ error: "tool.unknown" });
      expect((await call(s.client, "recall", { query: "绿茶", ns: NS })).body).toEqual({ error: "tool.ns_refused", field: "ns" });
      const r = await call(s.client, "recall", { query: "绿茶", observed: "only" });
      expect(r.isError).toBe(false);
      expect(r.text).toContain("我喜欢喝绿茶。");
      expect(snapshot(root)).toEqual(before);
      // No lock: the host can write while the read-only server runs, and the next recall reads what it wrote.
      host(root, (w) => typed(w, "我住在一座合成的城市。"));
      expect((await call(s.client, "recall", { query: "城市", observed: "only" })).text).toContain("我住在一座合成的城市。");
      // A retract the host writes meanwhile drops the observation from the next recall.
      host(root, (w) => w.appendRetract({ target: 1, reason: "user_request", requested_by: "user" }));
      expect((await call(s.client, "recall", { query: "城市", observed: "only" })).text).not.toContain("合成的城市");
    } finally {
      await s.close();
    }
    expect(readLog(root, NS).filter((e) => e.type === "trace")).toHaveLength(0);
  });

  it("the recall limits still hold: with 60 single traces in the window, recall.rate_limited", async () => {
    const root = tempRoot();
    host(root, (w) => typed(w, "我喜欢喝绿茶。"), { clock: () => new Date(T - 1000) });
    hostTraces(root, 60, new Date(T - 1000));
    const s = await readOnlyInProcess({ root, clock: () => new Date(T) });
    try {
      expect((await call(s.client, "recall", { query: "绿茶" })).body).toEqual({ error: "recall.rate_limited" });
    } finally {
      await s.close();
    }
  });

  it("a host purge while a recall is running fails that recall (recall.failed); a plain host write meanwhile does not", async () => {
    const root = tempRoot();
    const other = host(root, (w) => {
      hostPerfume(w, "用户喜欢喝绿茶", typed(w, "我喜欢喝绿茶。"));
      return typed(w, "我住在一座合成的城市。");
    });
    const bm25 = new Bm25Retriever();
    let during: (() => void) | undefined;
    let wrote = 0;
    const retriever: Retriever = {
      name: "host-writes@1",
      retrieve: (input) => {
        if (during) wrote++;
        during?.();
        during = undefined;
        return bm25.retrieve(input);
      },
    };
    const s = await readOnlyInProcess({ root, retriever });
    try {
      during = () => host(root, (w) => typed(w, "又一条合成的消息。"));
      expect((await call(s.client, "recall", { query: "绿茶" })).isError).toBe(false);
      during = () => host(root, (w) => w.purge({ targets: [other], cascade: [], reason: "user_request", requested_by: "user" }));
      expect((await call(s.client, "recall", { query: "绿茶" })).body).toEqual({ error: "recall.failed" });
      expect(wrote).toBe(2); // both host writes happened inside a running recall
      // The next recall reads the purged log and answers.
      expect((await call(s.client, "recall", { query: "绿茶" })).isError).toBe(false);
    } finally {
      await s.close();
    }
  });

  it(
    "palmanas mcp --read-only over stdio: tools/list is recall alone, perfume is tool.unknown, the log is unchanged",
    async () => {
      const root = tempRoot();
      host(root, (w) => typed(w, "我喜欢喝绿茶。"));
      const before = snapshot(root);
      const s = await overStdio(root, ["--read-only"]);
      try {
        expect((await s.client.listTools()).tools.map((t) => t.name)).toEqual(["recall"]);
        expect((await call(s.client, "perfume", perfumeArgs)).body).toEqual({ error: "tool.unknown" });
        expect((await call(s.client, "recall", { query: "绿茶" })).isError).toBe(false);
        // A writer can open the namespace while the server runs.
        LogWriter.open(root, NS).close();
      } finally {
        await s.close();
      }
      expect(snapshot(root)).toEqual(before);
    },
    TIMEOUT,
  );

  it("palmanas mcp --read-only --http: tools/list is recall alone, perfume is tool.unknown, the log is unchanged", async () => {
    const root = tempRoot();
    host(root, (w) => typed(w, "我喜欢喝绿茶。"));
    const before = snapshot(root);
    let err = "";
    let stop: () => void = () => undefined;
    const done = main(["mcp", "--root", root, "--ns", NS, "--read-only", "--http", "127.0.0.1:0", "--token-env", "PALMANAS_TEST_TOKEN"], {
      out: () => undefined,
      err: (x) => (err += x),
      stdin: () => "",
      env: () => TOKEN,
      stop: new Promise<void>((r) => (stop = r)),
    });
    for (let i = 0; i < 200 && !/listening 127\.0\.0\.1:\d+\n/.test(err); i++) await new Promise((r) => setTimeout(r, 25));
    const port = Number(/listening 127\.0\.0\.1:(\d+)/.exec(err)?.[1]);
    const client = new Client({ name: "test-agent", version: "0.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["recall"]);
      expect((await call(client, "perfume", perfumeArgs)).body).toEqual({ error: "tool.unknown" });
      expect((await call(client, "recall", { query: "绿茶" })).isError).toBe(false);
    } finally {
      await client.close();
      stop();
    }
    expect(await done).toBe(0);
    expect(snapshot(root)).toEqual(before);
  });

  it(
    "--read-only refuses the perfume flags --session and --importance (exit 2), before touching the namespace",
    () => {
      const root = tempRoot();
      for (const extra of [["--session", "s1"], ["--importance", "500"]]) {
        const r = cli(["mcp", "--root", root, "--ns", NS, "--read-only", ...extra], "");
        expect([r.status, r.out]).toEqual([2, ""]);
        expect(r.err).toContain("--read-only");
      }
    },
    TIMEOUT,
  );
});

/**
 * Spec section 6, P2, as a real log written through the library: a dream rewrites a seed, a later perfume restates
 * the seed's old content and a trace uses the rewritten version; then the user purges the dream's evidence with the
 * vector's stored cascade (the dream). Verify reports only `cascade_unverifiable`, at the perfume and the trace.
 * Returns the seq of a live typed message a perfume can cite.
 */
async function p2(root: string): Promise<number> {
  const w = LogWriter.open(root, NS);
  try {
    w.appendConfig({ verifiers: ["relevance-check@1"], detectors: ["code-match@1"], importance_threshold: 500 });
    const perfume = (content: string, cite: number): number => {
      const activity = { kind: "turn" as const, session: "s1", sources: [cite], recalled: [] };
      const ceiling = replayLog(w.log()).perfumeCeiling(activity);
      return w.appendPerfume({ input: { content, cites: [cite], suggested_kind: "naming" }, activity: { ...activity, ceiling }, computed: { importance: 800, importance_fn: "fixed@1" } }).seq;
    };
    const u1 = typed(w, "我喜欢喝绿茶");
    const p = perfume("用户偏好绿茶", u1);
    const u2 = typed(w, "我住在北京");
    const report = await runDream(w, new FakeDreamBackend("fake-model@1", () => ({ proposals: [{ op: "update", target: `p${p}`, content: "用户住在北京", evidence: [u1, u2] }] })));
    const dream = report.rounds[0]?.dream as number;
    expect(report.rounds[0]?.applied).toEqual(["c1"]);
    perfume("用户偏好绿茶", u1);
    const version = replayLog(w.log()).seed(`p${p}`)?.version as number;
    w.appendTrace({ op: "recall", session: "s1", mode: "raw", items: [{ seed_id: `p${p}`, version, outcome: "activated" }] }, { mode: "raw", query: "绿茶", session_tags: [], entities: [] });
    w.purge({ targets: [u2], cascade: [dream], reason: "user_request", requested_by: "user" });
    return u1;
  } finally {
    w.close();
  }
}

describe("startup verify gate (section 11.12)", () => {
  it("a lawful purge history that leaves cascade_unverifiable (spec 6, P2): still verified, perfume and recall serve", async () => {
    const root = tempRoot();
    const u1 = await p2(root);
    const found = verifyLog(root, NS, { extensions: [projectionVerifyExtension] }).findings.map((f) => f.result);
    expect(found.length).toBeGreaterThan(0);
    expect(new Set(found)).toEqual(new Set(["cascade_unverifiable"]));
    const ns = McpNamespace.open({ root, ns: NS, session: "s1", importance: { id: "fixed@1", fn: () => 800 } });
    try {
      expect(ns.verified).toBe(true);
      expect((await ns.perfume({ content: "我喜欢喝绿茶", cites: [u1], suggested_kind: "naming" })).ok).toBe(true);
      expect((await ns.recall({ query: "绿茶" })).ok).toBe(true);
    } finally {
      ns.close();
    }
  });

  it("cascade_unverifiable beside cascade_mismatch: the informational one does not let the error through, not verified", async () => {
    const root = tempRoot();
    const u1 = await p2(root);
    // A purge whose stored cascade leaves out a perfume citing the purged message: cascade_mismatch.
    host(root, (w) => {
      const o = typed(w, "我的电话是 555-0100。");
      hostPerfume(w, "用户的电话", o);
      w.purge({ targets: [o], cascade: [], reason: "user_request", requested_by: "user" });
    });
    const found = new Set(verifyLog(root, NS, { extensions: [projectionVerifyExtension] }).findings.map((f) => f.result));
    expect(found).toEqual(new Set(["cascade_unverifiable", "cascade_mismatch"]));
    const ns = McpNamespace.open({ root, ns: NS, session: "s1", importance: { id: "fixed@1", fn: () => 800 } });
    try {
      expect(ns.verified).toBe(false);
      expect(await ns.perfume({ content: "我喜欢喝绿茶", cites: [u1], suggested_kind: "naming" })).toEqual({ ok: false, error: "tool.log_unverified" });
      expect(await ns.recall({ query: "绿茶" })).toEqual({ ok: false, error: "tool.log_unverified" });
    } finally {
      ns.close();
    }
  });

  it(
    "a broken chain the reader refuses: palmanas mcp exits 1 with log.corrupt only and never serves",
    () => {
      const root = tempRoot();
      host(root, (w) => {
        typed(w, "第一条");
        typed(w, "SECRET-第二条");
        typed(w, "第三条");
      });
      const f = join(nsDir(root, NS), "000001.jsonl");
      const lines = readFileSync(f, "utf8").split("\n");
      writeFileSync(f, [lines[0], lines[2], ""].join("\n"));
      const before = snapshot(root);
      const r = cli(["mcp", "--root", root, "--ns", NS, "--session", "s1"], "");
      expect([r.status, r.err, r.out]).toEqual([1, "palmanas mcp: log.corrupt\n", ""]);
      expect(snapshot(root)).toEqual(before);
    },
    TIMEOUT,
  );

  it("a log that passes verify: verified, both tools serve as before", async () => {
    const root = tempRoot();
    host(root, (w) => typed(w, "我喜欢喝绿茶。"));
    const ns = McpNamespace.open({ root, ns: NS, session: "s1", importance: { id: "fixed@1", fn: () => 800 } });
    try {
      expect(ns.verified).toBe(true);
      expect((await ns.perfume(perfumeArgs)).ok).toBe(true);
      expect((await ns.recall({ query: "绿茶" })).ok).toBe(true);
    } finally {
      ns.close();
    }
  });

  it("a tampered log the writer still opens: not verified, perfume and recall refused with tool.log_unverified, nothing written", async () => {
    const root = tempRoot();
    host(root, (w) => typed(w, "我喜欢喝绿茶。"));
    tamper(root);
    const before = readFileSync(join(nsDir(root, NS), "000001.jsonl"));
    const ns = McpNamespace.open({ root, ns: NS, session: "s1", importance: { id: "fixed@1", fn: () => 800 } });
    try {
      expect(ns.verified).toBe(false);
      expect(await ns.perfume(perfumeArgs)).toEqual({ ok: false, error: "tool.log_unverified" });
      expect(await ns.recall({ query: "绿茶" })).toEqual({ ok: false, error: "tool.log_unverified" });
    } finally {
      ns.close();
    }
    expect(readFileSync(join(nsDir(root, NS), "000001.jsonl"))).toEqual(before);
  });

  it(
    "palmanas mcp on a tampered log: one stderr line with the code, tools listed, perfume refused, the log unchanged",
    async () => {
      const root = tempRoot();
      host(root, (w) => typed(w, "SECRET-我喜欢喝绿茶。"));
      tamper(root);
      const before = snapshot(root);
      const s = await overStdio(root);
      try {
        expect((await s.client.listTools()).tools.map((t) => t.name)).toEqual(["recall", "perfume"]);
        expect((await call(s.client, "perfume", perfumeArgs)).body).toEqual({ error: "tool.log_unverified" });
        expect((await call(s.client, "recall", { query: "绿茶" })).body).toEqual({ error: "tool.log_unverified" });
        expect(s.stderr()).toBe("palmanas mcp: log.unverified\n");
      } finally {
        await s.close();
      }
      // The lock file comes and goes with the server; the segment is byte for byte the same.
      expect(snapshot(root)["000001.jsonl"]).toBe(before["000001.jsonl"]);
    },
    TIMEOUT,
  );
});
