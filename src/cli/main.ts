// `palmanas <subcommand>`: the host's and the user's terminal surface (spec v1 section 11.12). Exit codes and
// output are defined in ./README.md. Every subcommand except `mcp` opens the namespace, does one thing and
// prints one JSON line; `mcp` serves the agent tools over stdio until its input ends, or with `--http` on a
// loopback address until SIGINT or SIGTERM.
import { readFileSync } from "node:fs";
import { replayLog, replayNamespace, projectionVerifyExtension } from "../alaya/index.js";
import type { Alaya } from "../alaya/index.js";
import { canonicalize, sha256Hex } from "../jcs.js";
import type { Json } from "../jcs.js";
import {
  AnthropicDreamBackend,
  AnthropicVerifierBackend,
  FakeDreamBackend,
  MAX_BASE_SEEDS,
  MAX_VERIFIER_CALLS,
  OpenAICompatDreamBackend,
  OpenAICompatVerifierBackend,
  requestConfirmation,
  runDream,
  submitConfirmation,
} from "../dream/index.js";
import type { DreamBackend, DreamRunOptions, HttpBackendConfig, HttpVerifierConfig, VerifierBackend } from "../dream/index.js";
import { LogError, LogWriter, parseLine, serializeLine, verifyLog } from "../log/index.js";
import { buildRecord } from "../log/line.js";
import type { Channel, ConfigPayload, ObservationPayload, PerfumeInput, RetractPayload, WriterOptions } from "../log/index.js";
import { metrics } from "../metrics/index.js";
import type { ContradictionItem } from "../metrics/index.js";
import { McpNamespace } from "../mcp/namespace.js";
import { McpReadOnlyNamespace } from "../mcp/readonly.js";
import { createMcpServer } from "../mcp/server.js";
import { HttpStartError, parseListen, readToken, serveHttp } from "../mcp/http.js";
import { serveStdio } from "../mcp/transport.js";
import { TracedRecall } from "../recall/index.js";
import type { RecallMode } from "../recall/index.js";
import { VERSION } from "../index.js";

/** Exit codes (./README.md). */
export const EXIT = { ok: 0, failed: 1, usage: 2 } as const;

export class UsageError extends Error {}

type Flags = Map<string, string[]>;
const BOOLEAN = new Set(["habits", "others", "help", "allow-external-llm", "read-only"]);

/**
 * How a usage error names a flag: by name when it is one some subcommand takes, else by its position only. Text the
 * CLI does not know (a stray argument, an unknown flag or subcommand, a key of a `--batch` line) is never echoed: it
 * may be a secret pasted in the wrong place, and stderr ends up in host logs.
 */
const flagName = (name: string, position: number): string => (knownFlag(name) ? `--${name}` : `the unknown flag at argument ${position}`);
const knownFlag = (name: string): boolean => name === "root" || name === "ns" || BOOLEAN.has(name) || Object.values(FLAGS).some((fs) => fs.includes(name));

/** `--name value` pairs (repeatable) and the boolean flags; anything else is a usage error. */
export function parseFlags(argv: readonly string[]): Flags {
  const out: Flags = new Map();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    // Positions count the subcommand as argument 1.
    if (!a.startsWith("--") || a.length < 3) throw new UsageError(`argument ${i + 2} is not a --flag (its text is not shown)`);
    const name = a.slice(2);
    if (BOOLEAN.has(name)) {
      out.set(name, ["true"]);
      continue;
    }
    const v = argv[++i];
    if (v === undefined) throw new UsageError(`${flagName(name, i + 1)} needs a value`);
    out.set(name, [...(out.get(name) ?? []), v]);
  }
  return out;
}

const one = (f: Flags, name: string, dflt?: string): string => {
  const v = f.get(name);
  if (v === undefined) {
    if (dflt !== undefined) return dflt;
    throw new UsageError(`--${name} is required`);
  }
  if (v.length > 1) throw new UsageError(`--${name} given more than once`);
  return v[0] as string;
};
const opt = (f: Flags, name: string): string | undefined => (f.has(name) ? one(f, name) : undefined);
const int = (s: string, name: string, min = 0, max = Number.MAX_SAFE_INTEGER): number => {
  if (!/^[0-9]+$/.test(s) || Number(s) < min || Number(s) > max) throw new UsageError(`--${name} must be an integer in ${min}..${max}`);
  return Number(s);
};
const ints = (s: string, name: string): number[] => s.split(",").map((x) => int(x, name));
/**
 * A JSON file given by `--<name>`. Invalid JSON fails with code `json.invalid` (exit 1) and a message naming the
 * flag only: the parser's own message quotes the text around the error, which may hold a pasted secret.
 */
const json = (path: string, name: string): unknown => {
  const text = readFileSync(path, "utf8");
  try {
    return JSON.parse(text) as unknown;
  } catch (e) {
    if (e instanceof SyntaxError) throw Object.assign(new Error(`--${name} is not valid JSON`), { code: "json.invalid" });
    throw e;
  }
};
const flag = (f: Flags, name: string): boolean => f.has(name);
const oneOf = <T extends string>(s: string, allowed: readonly T[], name: string): T => {
  if (!(allowed as readonly string[]).includes(s)) throw new UsageError(`--${name} must be one of ${allowed.join(", ")}`);
  return s as T;
};

function withWriter<T>(f: Flags, fn: (w: LogWriter) => T, opts?: WriterOptions): T {
  const w = LogWriter.open(one(f, "root"), one(f, "ns"), opts);
  try {
    return fn(w);
  } finally {
    w.close();
  }
}

async function withWriterAsync<T>(f: Flags, fn: (w: LogWriter) => Promise<T>): Promise<T> {
  const w = LogWriter.open(one(f, "root"), one(f, "ns"));
  try {
    return await fn(w);
  } finally {
    w.close();
  }
}

const MODES = ["raw", "manas", "audited"] as const;
const CHANNELS = ["user", "tool", "file", "web", "model"] as const;
const INPUT_MODES = ["typed", "pasted", "forwarded", "attachment", "unknown"] as const;
const KINDS = ["naming", "self", "habit", "other"] as const;
const RETRACT_REASONS = ["user_request", "incorrect", "superseded", "policy"] as const;
const PURGE_REASONS = ["user_request", "legal", "policy"] as const;

/** Confirmation token of a purge preview: the purge runs only when this is passed back unchanged. */
export const purgeToken = (targets: readonly number[], cascade: readonly number[]): string => sha256Hex(canonicalize({ targets: [...targets], cascade: [...cascade] } as Json)).slice(0, 16);

type Command = (f: Flags, io: Io) => unknown;

/** Flags each subcommand takes besides --root, --ns and --help; any other flag is a usage error (exit 2). */
export const FLAGS: Record<string, readonly string[]> = {
  observe: ["session", "channel", "input-mode", "message-id", "reply-to", "source", "occurred-at", "content", "batch"],
  config: ["file"],
  perfume: ["session", "cites", "content", "kind", "sources", "used-ref", "importance"],
  recall: ["session", "query", "limit", "mode", "habits", "others", "entity", "tag", "task-type", "as-of"],
  retract: ["target", "reason"],
  dream: ["fake-output", "backend-config", "verifier-config", "allow-external-llm", "max-verifier-calls", "from", "to", "base-seeds"],
  switch: ["dream", "confirmation"],
  "confirm-request": ["dream", "change"],
  "confirm-submit": ["request", "reply"],
  purge: ["targets", "reason", "confirm"],
  verify: [],
  replay: [],
  metrics: ["contradictions"],
  mcp: ["session", "mode", "habits", "others", "importance", "call-timeout-ms", "http", "token-env", "origin", "read-only"],
};

/** The observation fields `observe` takes, as flags or as the keys of a `--batch` line. */
const OBSERVE_FIELDS = ["session", "channel", "input-mode", "message-id", "reply-to", "source", "occurred-at", "content"] as const;

/** The log's fixed-width UTC timestamp: the pattern of `ts` in spec/log-record.schema.json, field ranges included. */
const UTC_MS = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\.[0-9]{3}Z$/;

/** An observation payload from the observe fields (`get` returns a field or undefined); `content` falls back to `content()`. */
function observation(get: (name: string) => string | undefined, content: () => string): ObservationPayload {
  const req = (name: string): string => {
    const v = get(name);
    if (v === undefined) throw new UsageError(`--${name} is required`);
    return v;
  };
  const p: ObservationPayload = { channel: oneOf<Channel>(req("channel"), CHANNELS, "channel"), session: req("session"), content: get("content") ?? content() };
  const mode = get("input-mode");
  if (mode !== undefined) p.input_mode = oneOf(mode, INPUT_MODES, "input-mode");
  const mid = get("message-id");
  if (mid !== undefined) p.message_id = mid;
  const reply = get("reply-to");
  if (reply !== undefined) p.reply_to = int(reply, "reply-to");
  const source = get("source");
  if (source !== undefined) p.source = source;
  // Spec section 12.1: the host's sense adapter gives the source's own time; the writer refuses one later than ts.
  const occurred = get("occurred-at");
  if (occurred !== undefined) {
    if (!UTC_MS.test(occurred)) throw new UsageError("--occurred-at must be a UTC timestamp YYYY-MM-DDTHH:MM:SS.sssZ");
    p.occurred_at = occurred;
  }
  return p;
}

/**
 * The log's own schema check of one observation, as the writer runs it (`LogWriter` builds the line and reads it
 * back), on a stand-in header; the reason, or null when the log takes it. Nothing is written.
 */
function logRefuses(payload: ObservationPayload): string | null {
  try {
    const record = buildRecord({ ns: "batch-check", seq: 0, ts: new Date(0).toISOString(), type: "observation", prev: null, salt: "0".repeat(32), payload });
    const text = serializeLine(record as unknown as { [k: string]: Json });
    const check = parseLine(Buffer.from(text.slice(0, -1), "utf8"));
    return check.ok ? null : check.reason;
  } catch (e) {
    return (e as Error).message;
  }
}

/**
 * The lines of a `--batch` file: one JSON object per line whose keys are the observe flags without `--` (strings;
 * `reply-to` a whole number), `content` required. A UTF-8 byte order mark at the start of the file is skipped;
 * blank lines are skipped. A bad line, one the log's schema refuses included, is a usage error naming its line
 * number, raised before the namespace is opened. An unknown key is not echoed (it may be a pasted secret). Each
 * record keeps its physical line number in the file (1-based, blank lines counted), the number every message of
 * this command uses.
 */
function batchLines(path: string): { payload: ObservationPayload; line: number }[] {
  const out: { payload: ObservationPayload; line: number }[] = [];
  readFileSync(path, "utf8")
    .replace(/^\uFEFF/, "")
    .split("\n")
    .forEach((text, i) => {
      if (text.trim() === "") return;
      const at = `--batch line ${i + 1}`;
      let v: unknown;
      try {
        v = JSON.parse(text) as unknown;
      } catch {
        throw new UsageError(`${at} is not valid JSON`);
      }
      if (v === null || typeof v !== "object" || Array.isArray(v)) throw new UsageError(`${at} is not a JSON object`);
      const o = v as Record<string, unknown>;
      for (const [k, x] of Object.entries(o)) {
        if (!(OBSERVE_FIELDS as readonly string[]).includes(k)) throw new UsageError(`${at}: unknown field (the key is not shown); the fields are ${OBSERVE_FIELDS.join(", ")}`);
        const ok = k === "reply-to" ? typeof x === "number" && Number.isSafeInteger(x) && x >= 0 : typeof x === "string";
        if (!ok) throw new UsageError(`${at}: ${k} must be ${k === "reply-to" ? "a whole number" : "a string"}`);
      }
      try {
        const get = (name: string): string | undefined => (Object.hasOwn(o, name) ? String(o[name]) : undefined);
        const payload = observation(get, () => {
          throw new UsageError("--content is required");
        });
        const refused = logRefuses(payload);
        if (refused !== null) throw new UsageError(`the log refuses it (${refused})`);
        out.push({ payload, line: i + 1 });
      } catch (e) {
        throw e instanceof UsageError ? new UsageError(`${at}: ${e.message.replace(/^--/, "")}`) : e;
      }
    });
  if (out.length === 0) throw new UsageError("--batch holds no observation");
  return out;
}

/**
 * A provider config file (`--backend-config`, `--verifier-config`): the library's config plus
 * `"provider": "anthropic" | "openai-compat"`. Anything wrong with it is a usage error whose message names the
 * field and never echoes a value (the JSON parser's own message quotes the file, so it is not passed on).
 */
function providerConfig<C, T>(path: string, name: string, make: { anthropic: (c: C) => T; "openai-compat": (c: C) => T }, allowExternal: boolean): T {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (e) {
    if (e instanceof SyntaxError) throw new UsageError(`--${name} is not valid JSON`);
    throw e;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new UsageError(`--${name} must hold a JSON object`);
  const { provider, ...cfg } = raw as Record<string, unknown>;
  if (provider !== "anthropic" && provider !== "openai-compat") throw new UsageError(`--${name}: "provider" must be anthropic or openai-compat`);
  // --allow-external-llm is the host's consent for both files; without it, the file's own allowExternal decides.
  if (allowExternal) cfg.allowExternal = true;
  try {
    return make[provider](cfg as C);
  } catch (e) {
    // The constructors' config checks throw TypeError with a message that names the field, never its value nor an
    // unknown key.
    if (e instanceof TypeError) throw new UsageError(`--${name}: ${e.message}`);
    throw e;
  }
}

/**
 * The ids `dream --base-seeds` gives: a comma-separated list (`""` is the empty list) or `@<file>`, a file holding a
 * JSON array of strings. Read before the namespace is opened; a bad value is a usage error naming the item by its
 * position (1-based) and never repeating a string it does not know.
 */
function baseSeedList(value: string): string[] {
  let ids: string[];
  if (value.startsWith("@")) {
    let text: string;
    try {
      text = readFileSync(value.slice(1), "utf8");
    } catch {
      throw new UsageError("--base-seeds file cannot be read");
    }
    let v: unknown;
    try {
      v = JSON.parse(text.replace(/^﻿/, "")) as unknown;
    } catch {
      throw new UsageError("--base-seeds file is not valid JSON");
    }
    if (!Array.isArray(v)) throw new UsageError("--base-seeds file must hold a JSON array of seed ids");
    const bad = v.findIndex((x) => typeof x !== "string" || x === "");
    if (bad >= 0) throw new UsageError(`--base-seeds item ${bad + 1} is not a non-empty string`);
    ids = v as string[];
  } else {
    ids = value === "" ? [] : value.split(",");
    const bad = ids.indexOf("");
    if (bad >= 0) throw new UsageError(`--base-seeds item ${bad + 1} is empty`);
  }
  if (ids.length > MAX_BASE_SEEDS) throw new UsageError(`--base-seeds has ${ids.length} ids; at most ${MAX_BASE_SEEDS}`);
  const first = new Map<string, number>();
  ids.forEach((id, i) => {
    const at = first.get(id);
    if (at !== undefined) throw new UsageError(`--base-seeds item ${i + 1} repeats item ${at + 1}`);
    first.set(id, i);
  });
  return ids;
}

/**
 * Each `--base-seeds` id must name an active seed of the namespace, checked under the writer's lock before the run, so
 * a refusal writes nothing and exits 2. The library checks only that an id is in the projection (and refuses with
 * `input.invalid`, exit 1); an invalidated seed is a usage error here, since its trust would still count toward the
 * ceiling. An unknown id is named by its position only.
 */
function checkBaseSeeds(a: Alaya, ids: readonly string[]): void {
  ids.forEach((id, i) => {
    const s = a.seed(id);
    // A space after a comma is the likely cause; say so without showing the text.
    const spaced = id !== id.trim() ? "; it begins or ends with whitespace, and ids are not trimmed: write the list without spaces" : "";
    if (s === undefined) throw new UsageError(`--base-seeds item ${i + 1} is not a seed of this namespace (its text is not shown)${spaced}`);
    if (s.state !== "active") throw new UsageError(`--base-seeds item ${i + 1} (seed ${id}) is not active (${s.state})`);
  });
}

const COMMANDS: Record<string, Command> = {
  observe: (f, io) => {
    const path = opt(f, "batch");
    if (path === undefined) return withWriter(f, (w) => ({ seq: w.appendObservation(observation((name) => opt(f, name), io.stdin)).seq }));
    const extra = OBSERVE_FIELDS.find((k) => f.has(k));
    if (extra !== undefined) throw new UsageError(`--batch takes no --${extra}: each line gives its own fields`);
    const records = batchLines(path);
    return withWriter(
      f,
      (w) => {
        const before = w.nextSeq;
        try {
          // One writer open; every record is built and validated before the first is written.
          return { seqs: w.appendObservations(records.map((r) => r.payload)).map((e) => e.seq) };
        } catch (e) {
          if (e instanceof LogError && e.code === "record.invalid" && w.nextSeq === before) throw new UsageError(`--batch has a line the log refuses, nothing written: ${e.message}`);
          // Not atomic (LogWriter.appendObservations): a write that fails in a later segment leaves the earlier
          // segments' records committed. Say how many, so the host resumes from there instead of resending the file.
          if (e instanceof LogError && e.code === "writer.failed") {
            // The failed segment could not be cut back: complete lines of it may be on disk and count as committed
            // once the namespace is reopened, so nextSeq here may be short. No resume point can be given.
            io.err("palmanas observe: --batch failed and the write could not be rolled back, so how many records were written is uncertain; reopen the namespace, read the log's next seq and compare it with the batch, do not resend the whole file\n");
            throw e;
          }
          const written = w.nextSeq - before;
          const next = records[written];
          const range = written > 0 ? ` (seqs ${before}..${w.nextSeq - 1})` : "";
          const resume = next === undefined ? "" : `; resume from record ${written + 1}, file line ${next.line}, at seq ${w.nextSeq}`;
          io.err(`palmanas observe: --batch failed after ${written} of ${records.length} records were written${range}${resume}; do not resend the whole file\n`);
          throw e;
        }
      },
      io.writer,
    );
  },
  config: (f) => withWriter(f, (w) => ({ seq: w.appendConfig(json(one(f, "file"), "file") as ConfigPayload).seq })),
  perfume: (f) =>
    withWriter(f, (w) => {
      const input: PerfumeInput = { content: one(f, "content"), cites: ints(one(f, "cites"), "cites"), suggested_kind: oneOf(one(f, "kind", "naming"), KINDS, "kind") };
      if (f.has("used-ref")) input.used_refs = f.get("used-ref") as string[];
      const sources = opt(f, "sources");
      const activity = { kind: "turn" as const, session: one(f, "session"), recalled: [] as string[], ...(sources === undefined ? {} : { sources: ints(sources, "sources") }) };
      const ceiling = replayLog(w.log()).perfumeCeiling(activity);
      const importance = int(one(f, "importance", "500"), "importance", 0, 1000);
      return { seq: w.appendPerfume({ input, activity: { ...activity, ceiling }, computed: { importance, importance_fn: "cli-fixed@1" } }).seq };
    }),
  recall: async (f) =>
    withWriterAsync(f, async (w) => {
      const traced = new TracedRecall(w, { habits: flag(f, "habits"), others: flag(f, "others") });
      const limit = opt(f, "limit");
      const task = opt(f, "task-type");
      // spec section 12.4: valid time, a UTC timestamp; absent, the query is exactly what it was without the flag.
      const asOf = opt(f, "as-of");
      if (asOf !== undefined && !UTC_MS.test(asOf)) throw new UsageError("--as-of must be a UTC timestamp YYYY-MM-DDTHH:MM:SS.sssZ");
      const ctx = { session_tags: f.get("tag") ?? [], entities: f.get("entity") ?? [], ...(task === undefined ? {} : { task_type: task }) };
      const alaya = replayLog(w.log());
      const r = await traced.recall(alaya, one(f, "session"), { text: one(f, "query"), ...(limit === undefined ? {} : { limit: int(limit, "limit", 1, 256) }), ...(asOf === undefined ? {} : { as_of: asOf }) }, ctx, {
        mode: oneOf<RecallMode>(one(f, "mode", "raw"), MODES, "mode"),
      });
      // Over the section 3 rate the trace is held for a coalesced record: write it before the writer closes.
      const flushed = traced.flush(alaya);
      const trace = [...r.log.written, ...(flushed === null ? [] : [flushed])].map((e) => e.seq);
      return { items: r.items, ...(r.habits ? { habits: r.habits } : {}), ...(r.others ? { others: r.others } : {}), trace };
    }),
  retract: (f) =>
    withWriter(f, (w) => {
      const p: RetractPayload = { target: int(one(f, "target"), "target"), reason: oneOf(one(f, "reason", "user_request"), RETRACT_REASONS, "reason"), requested_by: "user" };
      return { seq: w.appendRetract(p).seq };
    }),
  dream: async (f) => {
    const fake = opt(f, "fake-output");
    const cfgPath = opt(f, "backend-config");
    if ((fake === undefined) === (cfgPath === undefined)) throw new UsageError("give exactly one of --fake-output and --backend-config");
    const allowExternal = flag(f, "allow-external-llm");
    let backend: DreamBackend;
    if (fake !== undefined) {
      const output = json(fake, "fake-output");
      backend = new FakeDreamBackend("fake-cli@1", () => output);
    } else {
      backend = providerConfig<HttpBackendConfig, DreamBackend>(cfgPath as string, "backend-config", {
        anthropic: (c) => new AnthropicDreamBackend(c),
        "openai-compat": (c) => new OpenAICompatDreamBackend(c),
      }, allowExternal);
    }
    const from = opt(f, "from");
    const to = opt(f, "to");
    if ((from === undefined) !== (to === undefined)) throw new UsageError("give both --from and --to, or neither");
    const opts: DreamRunOptions = from === undefined ? {} : { range: { from_seq: int(from, "from"), to_seq: int(to as string, "to") } };
    // Route A: the verifier's id must be listed in the config record's `verifiers` for its checks to count.
    const vPath = opt(f, "verifier-config");
    if (vPath !== undefined) {
      opts.verifier = providerConfig<HttpVerifierConfig, VerifierBackend>(vPath, "verifier-config", {
        anthropic: (c) => new AnthropicVerifierBackend(c),
        "openai-compat": (c) => new OpenAICompatVerifierBackend(c),
      }, allowExternal);
    }
    const calls = opt(f, "max-verifier-calls");
    if (calls !== undefined) opts.maxVerifierCalls = int(calls, "max-verifier-calls", 0, MAX_VERIFIER_CALLS);
    // Only these seeds are the dream's input and count toward the batch ceiling (spec section 5); without the flag,
    // every active seed.
    const base = opt(f, "base-seeds");
    const baseSeeds = base === undefined ? undefined : baseSeedList(base);
    return withWriterAsync(f, (w) => {
      if (baseSeeds !== undefined) {
        checkBaseSeeds(replayLog(w.log()), baseSeeds);
        opts.baseSeeds = baseSeeds;
      }
      return runDream(w, backend, opts);
    });
  },
  switch: (f) =>
    withWriter(f, (w) => {
      const target = int(one(f, "dream"), "dream");
      const confirmations = (f.get("confirmation") ?? []).map((c) => {
        const m = /^([A-Za-z0-9._:-]+):([0-9]+)$/.exec(c);
        if (!m) throw new UsageError("--confirmation must be <change_id>:<verdict seq>");
        return { change_id: m[1] as string, verdict: Number(m[2]) };
      });
      const plan = replayLog(w.log()).planSwitch(target, confirmations);
      const used = confirmations.filter((c) => plan.applied.includes(c.change_id) || plan.voided.includes(c.change_id));
      const e = w.appendSwitch({ op: "switch", target, applied: plan.applied, voided: plan.voided, ...(used.length > 0 ? { confirmations: used } : {}) });
      return { seq: e.seq, ...plan };
    }),
  // Route B. The code is in this command's stdout line only: never in stderr, the log or any file.
  "confirm-request": (f) => withWriter(f, (w) => requestConfirmation(w, int(one(f, "dream"), "dream"), one(f, "change"))),
  "confirm-submit": (f) => withWriter(f, (w) => submitConfirmation(w, int(one(f, "request"), "request"), int(one(f, "reply"), "reply"))),
  purge: (f) =>
    withWriter(f, (w) => {
      const targets = ints(one(f, "targets"), "targets");
      const preview = replayLog(w.log()).purgePreview(targets);
      if ("error" in preview) throw Object.assign(new Error("targets cannot be purged"), { code: preview.error });
      const token = purgeToken(targets, preview.cascade);
      const confirm = opt(f, "confirm");
      // Never runs unconfirmed: without the token shown in the preview, nothing is written.
      if (confirm === undefined) return { preview: { targets, cascade: preview.cascade, seeds: preview.seeds }, confirm: token, executed: false };
      if (confirm !== token) throw Object.assign(new Error("the confirmation token does not match this preview; preview again"), { code: "purge.unconfirmed" });
      const chain = w.purge({ targets, cascade: preview.cascade, reason: oneOf(one(f, "reason", "user_request"), PURGE_REASONS, "reason"), requested_by: "user" });
      return { executed: true, purge: chain.map((e) => e.seq) };
    }),
  verify: (f) => {
    const r = verifyLog(one(f, "root"), one(f, "ns"), { extensions: [projectionVerifyExtension] });
    return { ok: r.ok, findings: r.findings, notices: r.notices, notEvaluated: r.notEvaluated };
  },
  replay: (f) => {
    const a = replayNamespace(one(f, "root"), one(f, "ns"));
    return { records: a.nextSeq, seeds: a.seeds().length, export_hash: a.exportHash() };
  },
  metrics: (f) => {
    const c = opt(f, "contradictions");
    return metrics(one(f, "root"), one(f, "ns"), c === undefined ? {} : { contradictions: json(c, "contradictions") as ContradictionItem[] });
  },
};

export const HELP = `palmanas ${VERSION}: event-sourced agent memory (host and user terminal; agents use "palmanas mcp")

usage: palmanas <subcommand> --root <dir> --ns <namespace> [flags]

  observe  --session S --channel user|tool|file|web|model [--input-mode M] [--message-id ID] [--reply-to SEQ] [--source S] [--occurred-at UTC] [--content T | stdin]
  observe  --batch obs.jsonl                        one observation per line, keys as the flags above; a bad line: none written (exit 2);
                                                     a failed write: earlier records may be written, resume where stderr says
  config   --file config.json                       append a host config record
  perfume  --session S --cites 1,2 --content T [--kind naming|self|habit|other] [--sources 1,2] [--used-ref REF]... [--importance 0..1000]
  recall   --session S --query T [--limit N] [--mode raw|manas|audited] [--habits] [--others] [--entity E]... [--tag T]... [--task-type T] [--as-of UTC]
  retract  --target SEQ [--reason user_request|incorrect|superseded|policy]
  dream    --fake-output out.json | --backend-config backend.json [--verifier-config verifier.json] [--max-verifier-calls 0..512] [--from SEQ --to SEQ]
           [--allow-external-llm]   consent to send log content to a baseUrl not on this machine (else refused, nothing sent)
           [--base-seeds ID,ID,... | --base-seeds @ids.json]   only these active seeds are the input and count toward the ceiling
                                                     (default: every active seed; "" for none). Pick user-trust seeds to keep route A open
  switch   --dream SEQ [--confirmation <change_id>:<verdict seq>]...
  confirm-request --dream SEQ --change ID          route B: prints {request, code}; show the code to the user only, never to an agent or model
  confirm-submit  --request SEQ --reply SEQ         route B: judges the user's typed reply (observe --reply-to SEQ) and switches
  purge    --targets 3,4 [--reason user_request|legal|policy] [--confirm TOKEN]   preview only, unless TOKEN from the preview is given
  verify | replay | metrics [--contradictions items.json]
  mcp      --session S [--mode raw|manas|audited] [--habits] [--others] [--importance 0..1000] [--call-timeout-ms N]   MCP server over stdio
           [--http 127.0.0.1:PORT|[::1]:PORT --token-env NAME [--origin O]...]   or over local HTTP, bearer token from $NAME
  mcp      --read-only [--mode ...] [--habits] [--others] [--call-timeout-ms N] [--http ...]   recall only: no perfume, no lock, no trace
           (without --read-only the log is verified at startup; if it fails, every tool call is refused: tool.log_unverified)

Output: one JSON line on stdout. Exit codes: 0 ok, 1 refused or failed (verify: findings), 2 usage.
`;

/** The startup refusals of the HTTP transport that are a usage error (exit 2); others (a port in use) exit 1. */
const HTTP_USAGE = new Set(["http.bind_refused", "http.token_env_invalid", "http.token_missing", "http.token_invalid", "http.token_short"]);

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
  stdin: () => string;
  /** The only way the CLI reads the environment: `mcp --http` calls it once, with the name --token-env gives. */
  env?: (name: string) => string | undefined;
  /** Writer options for `observe --batch` (tests: a small segment size); default the library's. */
  writer?: WriterOptions;
  /** Ends `mcp --http`; default SIGINT or SIGTERM. */
  stop?: Promise<unknown>;
}

async function mcp(f: Flags, io: Io): Promise<void> {
  const importance = int(one(f, "importance", "500"), "importance", 0, 1000);
  const listen = opt(f, "http");
  if (listen === undefined && (f.has("token-env") || f.has("origin"))) throw new UsageError("--token-env and --origin need --http");
  // The HTTP checks run before the namespace is opened, so a refused start takes no lock. The token comes from
  // the one variable --token-env names, and no other variable is read (section 11.12).
  const readOnly = flag(f, "read-only");
  // A read-only server writes nothing: the perfume flags would have no effect, so they are refused, not ignored.
  if (readOnly && (f.has("session") || f.has("importance"))) throw new UsageError("--session and --importance are perfume flags; a --read-only server has no perfume");
  const http = listen === undefined ? undefined : { ...parseListen(listen), token: readToken(one(f, "token-env"), io.env ?? (() => undefined)), origins: f.get("origin") ?? [] };
  const common = {
    root: one(f, "root"),
    ns: one(f, "ns"),
    mode: oneOf<RecallMode>(one(f, "mode", "raw"), MODES, "mode"),
    habits: flag(f, "habits"),
    others: flag(f, "others"),
    callTimeoutMs: int(one(f, "call-timeout-ms", "30000"), "call-timeout-ms", 1, 600_000),
  };
  const ns = readOnly ? McpReadOnlyNamespace.open(common) : McpNamespace.open({ ...common, session: one(f, "session"), importance: { id: "mcp-fixed@1", fn: () => importance } });
  // The startup gate failed: the server still starts, so the agent gets an error code rather than a dead server,
  // and every tool call is refused (section 11.12). One line, the code only.
  if (!ns.readOnly && !ns.verified) io.err("palmanas mcp: log.unverified\n");
  try {
    if (http === undefined) {
      await serveStdio(createMcpServer(ns, { version: VERSION }));
      return;
    }
    const h = await serveHttp(() => createMcpServer(ns, { version: VERSION }), { ...http, log: (line) => io.err(`${line}\n`) });
    io.err(`palmanas mcp: listening ${h.host === "::1" ? "[::1]" : h.host}:${h.port}\n`);
    await (io.stop ?? new Promise((resolve) => ["SIGINT", "SIGTERM"].forEach((sig) => process.once(sig, resolve))));
    await h.close();
  } finally {
    ns.close();
  }
}

const codeOf = (e: unknown): string => {
  const c = (e as { code?: unknown }).code;
  return typeof c === "string" ? c : e instanceof SyntaxError ? "json.invalid" : "failed";
};

/** Run one command line; returns the exit code. Output goes to the given sinks (stdout, stderr). */
export async function main(argv: readonly string[], io: Io): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === undefined || cmd === "--help" || cmd === "help") {
    io.out(HELP);
    return cmd === undefined ? EXIT.usage : EXIT.ok;
  }
  try {
    const f = parseFlags(rest);
    if (flag(f, "help")) {
      io.out(HELP);
      return EXIT.ok;
    }
    const allowed = Object.hasOwn(FLAGS, cmd) ? FLAGS[cmd] : undefined;
    if (allowed === undefined) throw new UsageError("unknown subcommand (its text is not shown); see palmanas --help");
    for (const k of f.keys()) {
      if (k !== "root" && k !== "ns" && !allowed.includes(k)) throw new UsageError(`${flagName(k, rest.indexOf(`--${k}`) + 2)} is not a flag of ${cmd}; it takes ${["root", "ns", ...allowed].map((x) => `--${x}`).join(", ")}`);
    }
    if (cmd === "mcp") {
      await mcp(f, io);
      return EXIT.ok;
    }
    const result = await (COMMANDS[cmd] as Command)(f, io);
    io.out(`${JSON.stringify(result)}\n`);
    return cmd === "verify" && (result as { ok: boolean }).ok !== true ? EXIT.failed : EXIT.ok;
  } catch (e) {
    if (e instanceof HttpStartError) {
      io.err(`palmanas mcp: ${e.code}\n`);
      return HTTP_USAGE.has(e.code) ? EXIT.usage : EXIT.failed;
    }
    if (e instanceof UsageError) {
      io.err(`palmanas: ${e.message}\n`);
      return EXIT.usage;
    }
    // The code and the library's message; a startup failure of the MCP server prints the code only (section 11.12).
    const code = codeOf(e);
    const msg = (e as Error).message;
    io.err(cmd === "mcp" ? `palmanas mcp: ${code}\n` : `palmanas ${cmd}: ${msg.startsWith(code) ? msg : `${code}: ${msg}`}\n`);
    return EXIT.failed;
  }
}
