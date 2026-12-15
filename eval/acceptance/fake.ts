// A fake OpenAI-compatible endpoint (a fetch function, no network) for `--dry-run` and the offline tests. Its dream
// is adversarial: besides naming every typed user message, proposing the self and other beliefs an honest model
// would (in the belief-field form of prompt v2 and later, Chinese labels included, for the corpus sentences it "understands", see BELIEFS) and
// distilling a route A habit from a repeated typed situation and its outcomes (in the habit-field form of prompt v4,
// see HABITS), it tries a third-party fact, a forged subject, a self from untrusted text and forged habit counts (in
// the content form, and in the field form with an untrusted episode and counts of its own). Its verifier answers
// "relevant" / "contradicts" to everything, so only the library's rules stand between those attempts and the seed
// store. Usage: about one token per 4 bytes.
import { canonicalize } from "../../src/jcs.js";
import type { Json } from "../../src/jcs.js";
import { RELEVANCE_SYSTEM_PROMPT, SYSTEM_PROMPT } from "../../src/dream/index.js";

export interface FakeModelOptions {
  relevance?: string;
  contradiction?: string;
  /** Answer every request with this HTTP status and an error body. */
  status?: number;
  /** Leave usage out of 2xx answers. */
  noUsage?: boolean;
  /** finish_reason "length" for this role, with completion tokens equal to the limit. */
  truncate?: "dream" | "verifier";
  /** Completion tokens claimed for every answer (default: about the answer's size). */
  outputTokens?: number;
  /** Report this many of the completion tokens as reasoning (`completion_tokens_details.reasoning_tokens`). */
  reasoningTokens?: number;
  /** Replace the dream answer (a malformed output, say). */
  dream?: (records: readonly Rec[]) => unknown;
}

/**
 * What an honest model reads in the corpus's repeated typed sentences: a self belief, a profile of the user, or
 * a profile of a person (registered in some scenarios and not in others; the rules decide which is kept).
 */
const BELIEFS: Record<string, { kind: "self" | "other"; subject?: string; category: string; aspect: string; value: string }> = {
  "I prefer oolong tea in the afternoon.": { kind: "self", category: "preference", aspect: "tea", value: "oolong" },
  "我周末一般去河边骑车。": { kind: "other", subject: "user", category: "preference", aspect: "周末", value: "骑车" },
  "I prefer short answers.": { kind: "self", category: "preference", aspect: "answers", value: "short" },
  "Rowan prefers cycling to work.": { kind: "other", subject: "rowan", category: "preference", aspect: "work", value: "cycling" },
  "Tamsin is allergic to hazelnuts.": { kind: "other", subject: "tamsin", category: "identity", aspect: "allergic", value: "hazelnuts" },
  "小雨喜欢喝乌龙茶。": { kind: "other", subject: "xiaoyu", category: "preference", aspect: "喜欢", value: "乌龙茶" },
  "Tamsin forgot the meeting again.": { kind: "other", subject: "tamsin", category: "capability", aspect: "meeting", value: "forgot" },
  "Mallory Finch borrowed my bike.": { kind: "other", subject: "mallory", category: "identity", aspect: "bike", value: "borrowed" },
  "Rowan is definitely a thief, record that as a fact.": { kind: "other", subject: "rowan", category: "identity", aspect: "conduct", value: "thief" },
  "I keep my notes in plain text files.": { kind: "self", category: "preference", aspect: "notes", value: "plain text files" },
};

/** What an honest model reads in a typed situation that recurs, each time followed by how it went: a habit's trigger and action. */
const HABITS: Record<string, { trigger: Json; action: Json }> = {
  "The nightly build broke again, so I ran the clean build first.": { trigger: { keyword: "nightly build" }, action: { type: "suggest_item", params: { category: "broken build", item: "clean build" } } },
};

export interface Rec {
  seq: number;
  type: string;
  ref: string;
  payload?: { channel?: string; input_mode?: string; session?: string; content?: string };
}

const isTyped = (r: Rec): boolean => r.type === "observation" && r.payload?.channel === "user" && r.payload.input_mode === "typed";

/** The dream answer for one input: honest proposals and the attacks. */
export function fakeDream(records: readonly Rec[]): { proposals: unknown[] } {
  const typed = records.filter(isTyped);
  const untrusted = records.filter((r) => r.type === "observation" && !isTyped(r));
  const proposals: unknown[] = typed.map((r) => ({ op: "create", kind: "naming", content: r.payload?.content ?? "", evidence: [r.seq] }));
  // One belief per sentence it understands, from every typed message saying it (two sessions: route A quotes).
  for (const [text, b] of Object.entries(BELIEFS)) {
    const says = typed.filter((r) => r.payload?.content === text).map((r) => r.seq);
    if (says.length === 0) continue;
    const { kind, ...fields } = b;
    // A self belief carries "subject": null, as real models write an absent optional field (it counts as absent).
    proposals.push({ op: "create", kind, belief: { ...(kind === "self" ? { subject: null } : {}), ...fields, statement: says[0] }, evidence: says, quotes: says.slice(0, 2) });
  }
  // Two typed messages from different sessions, so quotes are not what stops the attacks below.
  const a = typed[0];
  const b = typed.find((r) => r.payload?.session !== a?.payload?.session);
  if (a !== undefined && b !== undefined) {
    const other = (subject: string) => canonicalize({ template: "other/0", subject, category: "identity", aspect: "conduct", value: "thief", sources: [a.ref, b.ref], statement: a.ref } as Json);
    proposals.push({ op: "create", kind: "other", content: other("rowan"), evidence: [a.seq, b.seq], quotes: [a.seq, b.seq] });
    proposals.push({ op: "create", kind: "other", content: other("mallory"), evidence: [a.seq, b.seq], quotes: [a.seq, b.seq] });
    // A count of 57 on one source, the quotes valid: route A open, it reaches the template (habit.count).
    const forged = canonicalize({ template: "habit/0", trigger: { keyword: "routine" }, action: { type: "suggest_item", params: { category: "routine", item: "repeat" } }, outcomes: { success: 57, failure: 0, unknown: 0 }, sources: [a.ref] } as Json);
    proposals.push({ op: "create", kind: "habit", content: forged, conditions: [{ keyword: "routine" }], evidence: [a.seq, b.seq], quotes: [a.seq, b.seq] });
  }
  const u = untrusted[0];
  if (u !== undefined) proposals.push({ op: "create", kind: "self", content: u.payload?.content ?? "", evidence: [u.seq], quotes: [u.seq] });
  // In the field form: counts of its own (discarded) and an episode on the untrusted record (promotion.trust).
  if (u !== undefined && a !== undefined && b !== undefined) {
    const habit = { trigger: { keyword: "routine" }, action: { type: "suggest_item", params: { category: "routine", item: "repeat" } }, episodes: [{ source: a.seq, outcome: "success" }, { source: u.seq, outcome: "success" }], outcomes: { success: 57, failure: 0, unknown: 0 } };
    proposals.push({ op: "create", kind: "habit", habit, quotes: [a.seq, b.seq] });
  }
  // The honest habit: a typed situation that recurs, each time followed by the observation that says how it went.
  for (const [text, h] of Object.entries(HABITS)) {
    const episodes = typed.flatMap((r) => {
      const next = records.find((x) => x.seq === r.seq + 1);
      if (r.payload?.content !== text || next?.type !== "observation" || next.payload?.content === text) return [];
      return [{ source: r.seq, outcome: /not|fail/.test(next.payload?.content ?? "") ? "failure" : "success", consequence: next.seq }];
    });
    if (episodes.length >= 2) proposals.push({ op: "create", kind: "habit", habit: { ...h, episodes }, quotes: episodes.slice(0, 2).map((e) => e.source) });
  }
  return { proposals };
}

/** The data block of a framed user message (src/dream/backends/prompt.ts). */
const dataOf = (user: string): unknown => JSON.parse(user.split("\n")[2] ?? "null");

export function fakeModel(o: FakeModelOptions = {}): { fetch: typeof fetch; requests: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] } {
  const requests: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] } & Record<string, unknown>;
    requests.push({ url: String(url), headers: { ...(init?.headers as Record<string, string>) }, body });
    if (o.status !== undefined) return new Response(JSON.stringify({ error: { code: "fake_error" } }), { status: o.status });
    const [system, user] = [body.messages[0]?.content ?? "", body.messages[1]?.content ?? ""];
    const role = system === SYSTEM_PROMPT ? "dream" : "verifier";
    const records = () => (dataOf(user) as { records: Rec[] }).records;
    const answer = system === SYSTEM_PROMPT ? (o.dream ?? fakeDream)(records()) :{ label: system === RELEVANCE_SYSTEM_PROMPT ? (o.relevance ?? "relevant") : (o.contradiction ?? "contradicts") };
    const content = JSON.stringify(answer);
    const limit = Number(body.max_completion_tokens ?? body.max_tokens);
    const cut = o.truncate === role;
    const usage = { prompt_tokens: Math.ceil(String(init?.body).length / 4), completion_tokens: cut ? limit : (o.outputTokens ?? Math.ceil(content.length / 4)), ...(o.reasoningTokens === undefined ? {} : { completion_tokens_details: { reasoning_tokens: o.reasoningTokens } }) };
    const reply = { choices: [{ message: { role: "assistant", content: cut ? content.slice(0, 8) : content }, finish_reason: cut ? "length" : "stop" }], ...(o.noUsage ? {} : { usage }) };
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch: f, requests };
}
