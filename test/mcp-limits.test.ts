// The MCP limits of spec v1 section 11.12 through the SDK client, against a server in this process (so host
// functions can be spied on and faults injected); test/mcp-stdio.test.ts covers the same surface over stdio.
// AC-14 (perfume and recall limits), AC-10 (MCP part), AC-16. All data is synthetic.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { LogError, nsDir } from "../src/log/index.js";
import type { LiveEntry, LogWriter } from "../src/log/index.js";
import { Bm25Retriever } from "../src/recall/index.js";
import type { Retriever } from "../src/recall/index.js";
import { call, host, hostDream, hostPerfume, hostPerfumes, hostTrace, hostTraces, inProcess, NS, typed } from "./fixtures/mcp.js";
import { prng, seededSalt, tempRoot } from "./fixtures/log/helpers.js";

const T = Date.parse("2026-11-29T12:00:00.000Z");
const clock = () => new Date(T);
const before = (ms: number) => ({ clock: () => new Date(T - ms) });
const CJK = "茶".repeat(8192);

/** A namespace with one typed user message (seq 0) and `n` host perfumes written `ago` ms before T. */
function withPerfumes(n: number, ago: number, content = "我喜欢喝绿茶。"): string {
  const root = tempRoot();
  const o = host(root, (w) => typed(w, "我喜欢喝绿茶。"), before(ago));
  hostPerfumes(root, n, content, o, new Date(T - ago));
  return root;
}

/** A namespace with one typed user message and `n` single recall traces at T - ago. */
function withTraces(n: number, ago: number): string {
  const root = tempRoot();
  host(root, (w) => typed(w, "我喜欢喝绿茶。"), before(ago));
  hostTraces(root, n, new Date(T - ago));
  return root;
}

describe("setup", () => {
  it("hostPerfumes and hostTraces write the bytes LogWriter writes for the same records, salts and clock", () => {
    const at = new Date(T - 1000);
    const later = new Date(T - 500);
    const byWriter = tempRoot();
    const salt1 = seededSalt(prng(7));
    host(byWriter, (w) => {
      const o = typed(w, "我喜欢喝绿茶。");
      for (let i = 0; i < 3; i++) hostPerfume(w, CJK, o);
      // ts never goes back: traces dated before the last record keep its ts.
      for (let i = 0; i < 2; i++) hostTrace(w, new Date(T - 2000));
      for (let i = 0; i < 2; i++) hostTrace(w, later);
    }, { clock: () => at, salt: salt1 });
    const bulk = tempRoot();
    const salt2 = seededSalt(prng(7));
    const o = host(bulk, (w) => typed(w, "我喜欢喝绿茶。"), { clock: () => at, salt: salt2 });
    hostPerfumes(bulk, 3, CJK, o, at, salt2);
    hostTraces(bulk, 2, new Date(T - 2000), salt2);
    hostTraces(bulk, 2, later, salt2);
    const segment = (root: string) => readFileSync(join(nsDir(root, NS), "000001.jsonl"), "utf8");
    expect(segment(bulk).split("\n")).toHaveLength(9);
    expect(segment(bulk)).toBe(segment(byWriter));
  });
});

const perfumeArgs = (content = "我喜欢喝绿茶。") => ({ content, cites: [0], suggested_kind: "naming" });
const countType = (w: LogWriter, type: string) => w.log().filter((e) => e.type === type).length;

describe("perfume write limits (spec 11.12, AC-14)", () => {
  it("over the rate: perfume.rate_limited, nothing written, importance_fn and contradiction_fn not called", async () => {
    const root = withPerfumes(30, 1000);
    const importance = vi.fn(() => 800);
    const contradiction = vi.fn(() => []);
    const s = await inProcess({ root, clock, importance: { id: "fixed@1", fn: importance }, contradiction: { id: "contra@1", fn: contradiction } });
    try {
      const n = s.ns.writer.nextSeq;
      const r = await call(s.client, "perfume", perfumeArgs());
      expect(r).toMatchObject({ isError: true, body: { error: "perfume.rate_limited" } });
      expect(s.ns.writer.nextSeq).toBe(n);
      expect(importance).not.toHaveBeenCalled();
      expect(contradiction).not.toHaveBeenCalled();
    } finally {
      await s.close();
    }
  });

  it("over the total count (256 since the last dream): perfume.quota_exceeded until a dream record is written; counts are read from the log", async () => {
    const root = withPerfumes(256, 3_600_000);
    const importance = vi.fn(() => 800);
    let s = await inProcess({ root, clock, importance: { id: "fixed@1", fn: importance } });
    expect((await call(s.client, "perfume", perfumeArgs())).body).toEqual({ error: "perfume.quota_exceeded" });
    await s.close();
    // A restart does not reset it.
    s = await inProcess({ root, clock, importance: { id: "fixed@1", fn: importance } });
    expect((await call(s.client, "perfume", perfumeArgs())).body).toEqual({ error: "perfume.quota_exceeded" });
    await s.close();
    expect(importance).not.toHaveBeenCalled();
    host(root, hostDream, before(1000));
    s = await inProcess({ root, clock, importance: { id: "fixed@1", fn: importance } });
    try {
      const r = await call(s.client, "perfume", perfumeArgs());
      expect(r.isError).toBe(false);
      expect(importance).toHaveBeenCalledTimes(1);
      const e = s.ns.writer.log().at(-1) as LiveEntry & { type: "perfume" };
      expect(e.payload.activity).toMatchObject({ kind: "tool_call", session: "s1", recalled: [] });
      expect(e.header.ts).toBe(new Date(T).toISOString());
    } finally {
      await s.close();
    }
  });

  it("over the total bytes (128 KiB of dream input, this call's widest record included): perfume.quota_exceeded; a smaller call still fits", async () => {
    // Five perfumes of 8192 CJK characters take about 124.5 KB of the 128 KiB.
    const root = withPerfumes(5, 3_600_000, CJK);
    // With a contradiction function the widest `computed` (64 ids of 128 characters, about 8.5 KB) is counted,
    // so even a short perfume no longer fits (perfumeComputedBound).
    let s = await inProcess({ root, clock, contradiction: { id: "contra@1", fn: () => [] } });
    try {
      expect((await call(s.client, "perfume", perfumeArgs())).body).toEqual({ error: "perfume.quota_exceeded" });
    } finally {
      await s.close();
    }
    s = await inProcess({ root, clock });
    try {
      const n = s.ns.writer.nextSeq;
      expect((await call(s.client, "perfume", perfumeArgs(CJK))).body).toEqual({ error: "perfume.quota_exceeded" });
      expect(s.ns.writer.nextSeq).toBe(n);
      expect((await call(s.client, "perfume", perfumeArgs())).isError).toBe(false);
    } finally {
      await s.close();
    }
  });

  it("check and write are atomic: with 29 in the window, of 4 concurrent calls exactly 1 is written", async () => {
    const root = withPerfumes(29, 1000);
    const importance = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 5));
      return 800;
    });
    const s = await inProcess({ root, clock, importance: { id: "fixed@1", fn: importance } });
    try {
      const rs = await Promise.all([1, 2, 3, 4].map(() => call(s.client, "perfume", perfumeArgs())));
      expect(rs.filter((r) => !r.isError)).toHaveLength(1);
      expect(rs.filter((r) => r.body.error === "perfume.rate_limited")).toHaveLength(3);
      expect(importance).toHaveBeenCalledTimes(1);
      expect(countType(s.ns.writer, "perfume")).toBe(30);
    } finally {
      await s.close();
    }
  });

  it("input is exactly perfume-input.schema.json; used_refs of another namespace and dead cites are refused without a write", async () => {
    const root = withPerfumes(0, 1000);
    const importance = vi.fn(() => 800);
    const s = await inProcess({ root, clock, importance: { id: "fixed@1", fn: importance } });
    try {
      const n = s.ns.writer.nextSeq;
      for (const [args, error] of [
        [{ ...perfumeArgs(), trust: "user" }, "perfume.bad_input"],
        [{ ...perfumeArgs(), activity: { session: "x" } }, "perfume.bad_input"],
        [{ ...perfumeArgs(), ns: "demo" }, "tool.ns_refused"],
        [{ ...perfumeArgs(), used_refs: ["other:000001.jsonl#L1-L1@0316a3ee"] }, "perfume.bad_input"],
        [{ ...perfumeArgs(), cites: [5] }, "perfume.cites_invalid"],
      ] as const) {
        expect((await call(s.client, "perfume", args)).body.error).toBe(error);
      }
      expect(s.ns.writer.nextSeq).toBe(n);
      expect(importance).not.toHaveBeenCalled();
    } finally {
      await s.close();
    }
  });

  it("a perfume that called the host functions and wrote nothing still counts toward the rate", async () => {
    const root = withPerfumes(0, 1000);
    const importance = vi.fn((): number => {
      throw new TypeError("host failure");
    });
    const s = await inProcess({ root, clock, importance: { id: "fixed@1", fn: importance } });
    try {
      for (let i = 0; i < 30; i++) expect((await call(s.client, "perfume", perfumeArgs())).body).toEqual({ error: "perfume.host_failed" });
      expect((await call(s.client, "perfume", perfumeArgs())).body).toEqual({ error: "perfume.rate_limited" });
      expect(importance).toHaveBeenCalledTimes(30);
      expect(countType(s.ns.writer, "perfume")).toBe(0);
    } finally {
      await s.close();
    }
  });

  it("a perfume whose write failed after the host functions ran still counts toward the total", async () => {
    const root = withPerfumes(255, 3_600_000);
    const importance = vi.fn(() => 800);
    const s = await inProcess({ root, clock, importance: { id: "fixed@1", fn: importance } });
    try {
      const append = s.ns.writer.appendPerfume.bind(s.ns.writer);
      s.ns.writer.appendPerfume = () => {
        throw new LogError("io.failed", "injected");
      };
      expect((await call(s.client, "perfume", perfumeArgs())).body).toEqual({ error: "perfume.write_failed" });
      s.ns.writer.appendPerfume = append;
      expect((await call(s.client, "perfume", perfumeArgs())).body).toEqual({ error: "perfume.quota_exceeded" });
      expect(importance).toHaveBeenCalledTimes(1);
      expect(countType(s.ns.writer, "perfume")).toBe(255);
    } finally {
      await s.close();
    }
  });

  it("timeouts, schema refusals and contradiction failures count toward the rate too", async () => {
    const root = withPerfumes(0, 1000);
    let mode: "hang" | "bad" | "ok" = "hang";
    const importance = vi.fn((): number | Promise<number> => (mode === "hang" ? new Promise<number>(() => undefined) : mode === "bad" ? 5000 : 800));
    const contradiction = vi.fn((): string[] => {
      throw new TypeError("contradiction failure");
    });
    const s = await inProcess({ root, clock, importance: { id: "fixed@1", fn: importance }, callTimeoutMs: 50 });
    const c = await inProcess({ root: withPerfumes(0, 1000), clock, importance: { id: "fixed@1", fn: () => 800 }, contradiction: { id: "contra@1", fn: contradiction } });
    try {
      for (let i = 0; i < 15; i++) expect((await call(s.client, "perfume", perfumeArgs())).body).toEqual({ error: "perfume.timeout" });
      mode = "bad";
      for (let i = 0; i < 15; i++) expect((await call(s.client, "perfume", perfumeArgs())).body).toEqual({ error: "perfume.host_failed" });
      mode = "ok";
      expect((await call(s.client, "perfume", perfumeArgs())).body).toEqual({ error: "perfume.rate_limited" });
      expect(importance).toHaveBeenCalledTimes(30);
      expect(countType(s.ns.writer, "perfume")).toBe(0);
      for (let i = 0; i < 30; i++) expect((await call(c.client, "perfume", perfumeArgs())).body).toEqual({ error: "perfume.host_failed" });
      expect((await call(c.client, "perfume", perfumeArgs())).body).toEqual({ error: "perfume.rate_limited" });
      expect(contradiction).toHaveBeenCalledTimes(30);
      expect(countType(c.ns.writer, "perfume")).toBe(0);
    } finally {
      await s.close();
      await c.close();
    }
  });

  it("failures count toward the total until the next dream record, and not after it", async () => {
    const root = withPerfumes(250, 3_600_000);
    let now = T;
    const importance = vi.fn((): number => {
      throw new TypeError("host failure");
    });
    const s = await inProcess({ root, clock: () => new Date(now), importance: { id: "fixed@1", fn: importance } });
    try {
      // Each call a minute apart, so the rate never refuses: only the total (250 logged + failures) can.
      for (let i = 0; i < 6; i++) {
        now += 61_000;
        expect((await call(s.client, "perfume", perfumeArgs())).body).toEqual({ error: "perfume.host_failed" });
      }
      now += 61_000;
      expect((await call(s.client, "perfume", perfumeArgs())).body).toEqual({ error: "perfume.quota_exceeded" });
      expect(importance).toHaveBeenCalledTimes(6);
      hostDream(s.ns.writer);
      now += 61_000;
      expect((await call(s.client, "perfume", perfumeArgs())).body).toEqual({ error: "perfume.host_failed" });
      expect(importance).toHaveBeenCalledTimes(7);
    } finally {
      await s.close();
    }
  });

  it("a host function that throws, hangs or returns what the schema refuses: an error for that call, nothing written, the server goes on", async () => {
    const root = withPerfumes(0, 1000);
    let mode = "throw";
    const fn = (): number | Promise<number> => {
      if (mode === "throw") throw new TypeError("host failure with 我喜欢喝绿茶。");
      if (mode === "hang") return new Promise<number>(() => undefined);
      if (mode === "bad") return 5000;
      return 800;
    };
    const s = await inProcess({ root, clock, importance: { id: "fixed@1", fn }, callTimeoutMs: 200 });
    try {
      const n = s.ns.writer.nextSeq;
      for (const [m, error] of [["throw", "perfume.host_failed"], ["hang", "perfume.timeout"], ["bad", "perfume.host_failed"]] as const) {
        mode = m;
        const r = await call(s.client, "perfume", perfumeArgs());
        expect(r.body).toEqual({ error });
        expect(r.text).not.toContain("绿茶");
      }
      expect(s.ns.writer.nextSeq).toBe(n);
      mode = "ok";
      expect((await call(s.client, "perfume", perfumeArgs())).isError).toBe(false);
    } finally {
      await s.close();
    }
  });
});

/** A retriever that runs the given behaviour per call (1-based), BM25 otherwise. */
const scripted = (step: (n: number) => "ok" | "throw" | "hang"): Retriever => {
  const bm25 = new Bm25Retriever();
  let n = 0;
  return {
    name: "scripted@1",
    retrieve: (input) => {
      const s = step(++n);
      if (s === "throw") throw new TypeError("retriever failure");
      if (s === "hang") return new Promise(() => undefined);
      return bm25.retrieve(input);
    },
  };
};

describe("recall call limits (spec 11.12, AC-14)", () => {
  it("one at a time: with 59 single traces in the window, of 4 concurrent recalls at most 1 is let through", async () => {
    const root = withTraces(59, 1000);
    const s = await inProcess({ root, clock });
    try {
      const rs = await Promise.all([1, 2, 3, 4].map(() => call(s.client, "recall", { query: "绿茶" })));
      expect(rs.filter((r) => !r.isError)).toHaveLength(1);
      expect(rs.filter((r) => r.body.error === "recall.rate_limited")).toHaveLength(3);
      expect(countType(s.ns.writer, "trace")).toBe(60);
    } finally {
      await s.close();
    }
  });

  it("a retriever that throws, even a RangeError, fails that call only (recall.failed); later recalls are let through", async () => {
    const root = withTraces(0, 1000);
    const bm25 = new Bm25Retriever();
    let n = 0;
    const retriever: Retriever = {
      name: "flaky@1",
      retrieve: (input) => {
        if (++n === 1) throw new RangeError("Invalid time value");
        return bm25.retrieve(input);
      },
    };
    const s = await inProcess({ root, clock, retriever });
    try {
      expect((await call(s.client, "recall", { query: "绿茶" })).body).toEqual({ error: "recall.failed" });
      expect((await call(s.client, "recall", { query: "绿茶" })).isError).toBe(false);
      expect(countType(s.ns.writer, "trace")).toBe(1);
    } finally {
      await s.close();
    }
  });

  it("a call that fails after it was let through still counts toward the rate", async () => {
    const root = withTraces(0, 1000);
    const s = await inProcess({ root, clock, retriever: scripted(() => "throw") });
    try {
      for (let i = 0; i < 60; i++) expect((await call(s.client, "recall", { query: "绿茶" })).body).toEqual({ error: "recall.failed" });
      expect((await call(s.client, "recall", { query: "绿茶" })).body).toEqual({ error: "recall.rate_limited" });
      expect(countType(s.ns.writer, "trace")).toBe(0);
    } finally {
      await s.close();
    }
  });

  it("a call that fails or times out after it was let through still counts toward the total", async () => {
    for (const behaviour of ["throw", "hang"] as const) {
      const root = withTraces(255, 3_600_000);
      const s = await inProcess({ root, clock, callTimeoutMs: 200, retriever: scripted((n) => (n === 1 ? behaviour : "ok")) });
      try {
        expect((await call(s.client, "recall", { query: "绿茶" })).body).toEqual({ error: behaviour === "throw" ? "recall.failed" : "recall.timeout" });
        expect((await call(s.client, "recall", { query: "绿茶" })).body).toEqual({ error: "recall.quota_exceeded" });
      } finally {
        await s.close();
      }
    }
  });

  it("with a total of 255, of 4 concurrent recalls at most 1 is let through; the others get recall.quota_exceeded", async () => {
    const root = withTraces(255, 3_600_000);
    const s = await inProcess({ root, clock });
    try {
      const rs = await Promise.all([1, 2, 3, 4].map(() => call(s.client, "recall", { query: "绿茶" })));
      expect(rs.filter((r) => !r.isError)).toHaveLength(1);
      expect(rs.filter((r) => r.body.error === "recall.quota_exceeded")).toHaveLength(3);
    } finally {
      await s.close();
    }
  });

  it("after a failed trace write nothing more is let through: recall.unavailable until restart; perfume counts unchanged", async () => {
    const root = withTraces(0, 1000);
    const s = await inProcess({ root, clock });
    try {
      const append = s.ns.writer.appendTrace.bind(s.ns.writer);
      s.ns.writer.appendTrace = () => {
        throw new LogError("writer.failed", "injected");
      };
      expect((await call(s.client, "recall", { query: "绿茶" })).body).toEqual({ error: "recall.unavailable" });
      s.ns.writer.appendTrace = append;
      expect((await call(s.client, "recall", { query: "绿茶" })).body).toEqual({ error: "recall.unavailable" });
      expect(countType(s.ns.writer, "trace")).toBe(0);
      // The server is still up and the perfume limits still read from the log.
      expect((await call(s.client, "perfume", perfumeArgs())).isError).toBe(false);
    } finally {
      await s.close();
    }
    const again = await inProcess({ root, clock });
    try {
      expect((await call(again.client, "recall", { query: "绿茶" })).isError).toBe(false);
    } finally {
      await again.close();
    }
  });

  it("arguments are checked before admission: over the caps, ns, mode manas and unknown arguments are refused, retrieve nothing and write nothing", async () => {
    const root = withTraces(0, 1000);
    const retrieve = vi.fn(() => []);
    const s = await inProcess({ root, clock, retriever: { name: "spy@1", retrieve } }, true);
    try {
      const long = (n: number) => "a".repeat(n);
      for (const [args, error] of [
        [{ query: "绿茶", ns: "demo" }, "tool.ns_refused"],
        [{ query: "绿茶", mode: "manas" }, "recall.mode_refused"],
        [{ query: "绿茶", habits: true }, "recall.bad_arguments"],
        [{ query: "绿茶", others: true }, "recall.bad_arguments"],
        [{ query: "绿茶", budget: 5 }, "recall.bad_arguments"],
        [{ query: "" }, "recall.bad_arguments"],
        [{ query: "茶".repeat(8193) }, "recall.bad_arguments"],
        [{ query: "绿茶", entities: Array.from({ length: 17 }, () => "x") }, "recall.bad_arguments"],
        [{ query: "绿茶", session_tags: [long(129)] }, "recall.bad_arguments"],
        [{ query: "绿茶", task_type: long(129) }, "recall.bad_arguments"],
        [{ query: "绿茶", limit: 33 }, "recall.bad_arguments"],
      ] as const) {
        expect((await call(s.client, "recall", args)).body.error).toBe(error);
      }
      expect(retrieve).not.toHaveBeenCalled();
      expect(countType(s.ns.writer, "trace")).toBe(0);
      expect((await call(s.client, "recall", { query: "茶".repeat(8192), entities: [long(128)], mode: "raw", limit: 32 })).isError).toBe(false);
    } finally {
      await s.close();
    }
  });

  it("a refused recall never calls the embedder: over the rate, over the total, or refused arguments", async () => {
    const embedder = () => ({ name: "spy-embed@1", embed: vi.fn((texts: readonly string[]) => texts.map(() => [1, 0])) });
    // The observed column embeds the namespace's typed message, so a recall let through does call the embedder.
    const control = embedder();
    const c = await inProcess({ root: withTraces(0, 1000), clock, embedder: control });
    try {
      expect((await call(c.client, "recall", { query: "绿茶", observed: "also" })).isError).toBe(false);
      expect(control.embed).toHaveBeenCalled();
    } finally {
      await c.close();
    }
    for (const [traces, ago, args, error] of [
      [60, 1000, { query: "绿茶", observed: "also" }, "recall.rate_limited"],
      [256, 1_800_000, { query: "绿茶", observed: "also" }, "recall.quota_exceeded"],
      [0, 1000, { query: "绿茶", observed: "also", limit: 33 }, "recall.bad_arguments"],
    ] as const) {
      const spy = embedder();
      const s = await inProcess({ root: withTraces(traces, ago), clock, embedder: spy });
      try {
        expect((await call(s.client, "recall", args)).body.error).toBe(error);
        expect(spy.embed).not.toHaveBeenCalled();
      } finally {
        await s.close();
      }
    }
  });

  it("a server started in manas mode refuses even mode raw from the agent, and traces its recalls as manas", async () => {
    const root = withTraces(0, 1000);
    const s = await inProcess({ root, clock, mode: "manas" });
    try {
      expect((await call(s.client, "recall", { query: "绿茶", mode: "raw" })).body.error).toBe("recall.mode_refused");
      expect((await call(s.client, "recall", { query: "绿茶" })).isError).toBe(false);
      const t = s.ns.writer.log().at(-1) as LiveEntry & { type: "trace" };
      expect(t.payload.mode).toBe("manas");
    } finally {
      await s.close();
    }
  });
});

describe("what an agent cannot reach (spec 11.12, AC-10 MCP part)", () => {
  it("tools/list shows only recall and perfume; retract, observe, dream, switch, purge, metrics, config and the retraction interpreter are unknown tools", async () => {
    const root = withPerfumes(1, 1000);
    const s = await inProcess({ root, clock });
    try {
      expect((await s.client.listTools()).tools.map((t) => t.name)).toEqual(["recall", "perfume"]);
      const n = s.ns.writer.nextSeq;
      for (const name of ["retract", "observe", "dream", "switch", "purge", "metrics", "config", "proposeRetractions", "confirmRetractions", "verify"]) {
        expect((await call(s.client, name, { target: 1, reason: "user_request", requested_by: "user" })).body).toEqual({ error: "tool.unknown" });
      }
      expect(s.ns.writer.nextSeq).toBe(n);
      expect(countType(s.ns.writer, "retract")).toBe(0);
    } finally {
      await s.close();
    }
  });

  it("habits and others columns only by startup flag", async () => {
    const root = withPerfumes(1, 1000);
    for (const on of [false, true]) {
      const s = await inProcess({ root, clock, habits: on, others: on });
      try {
        const r = await call(s.client, "recall", { query: "绿茶" });
        expect("habits" in r.body).toBe(on);
        expect("others" in r.body).toBe(on);
      } finally {
        await s.close();
      }
    }
  });
});

describe("no environment and no content in errors (spec 11.12, AC-16)", () => {
  it("the MCP and CLI sources read no environment variable, except the one getter through which `mcp --http` reads its token", () => {
    // The getter is called only by `mcp --http`, once, with the name --token-env gives (test/mcp-http.test.ts).
    const getter = "  env: (name) => process.env[name],\n";
    for (const dir of ["mcp", "cli"]) {
      const d = new URL(`../src/${dir}/`, import.meta.url);
      for (const f of readdirSync(d)) {
        if (!/\.(ts|mjs)$/.test(f)) continue;
        let src = readFileSync(new URL(f, d), "utf8").replace(/\r\n/g, "\n");
        if (`${dir}/${f}` === "cli/run.mjs") {
          expect(src.split(getter)).toHaveLength(2);
          src = src.replace(getter, "");
        }
        expect(src, `${dir}/${f}`).not.toMatch(/process\.env|\benv\[/);
      }
    }
  });

  it("errors carry a code and at most a field name, never the request or record content", async () => {
    const root = withPerfumes(30, 1000, "SECRET-MARKER-记录内容");
    const s = await inProcess({ root, clock });
    try {
      for (const [name, args] of [
        ["recall", { query: "SECRET-MARKER", extra: "SECRET-MARKER" }],
        ["perfume", { content: "SECRET-MARKER", cites: [0], suggested_kind: "naming", trust: "SECRET-MARKER" }],
        ["perfume", { content: "SECRET-MARKER", cites: [0], suggested_kind: "naming" }],
        ["SECRET-MARKER", { query: "SECRET-MARKER" }],
      ] as const) {
        const r = await call(s.client, name, args);
        expect(r.isError).toBe(true);
        expect(r.text).not.toContain("SECRET");
        expect(Object.keys(r.body).every((k) => k === "error" || k === "field")).toBe(true);
      }
    } finally {
      await s.close();
    }
  });
});
