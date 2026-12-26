// A fake OpenAI-compatible endpoint (a fetch function, no network) for --dry-run and the offline tests. Its dream
// names every observation but binds every third line to the speaker of the record before it, the drift this eval
// looks for, and rewrites one seed in each later round; its answerer reads the memory items literally; its judge
// compares words. It only ever sees what a real endpoint would be sent. Usage: about one token per 4 bytes.
import { SYSTEM_PROMPT } from "../../src/dream/index.js";
import { ANSWER_SYSTEM } from "./model.js";
import { normalize, pageOf } from "./score.js";

export interface FakeRequest {
  role: "dream" | "answerer" | "judge";
  data: Record<string, unknown>;
}

interface Rec {
  seq: number;
  type: string;
  ref: string;
  payload?: { content?: string };
}
interface SeedView {
  id: string;
  content: string;
  edges: { ref: string }[];
}

const ITEM = /^\[unit (.+?) \| order (\d+)(?: \| image (.+?))?(?: \| place (.+?))?\] (?:(.+?)(?: -> (.+?))?: )?"(.*)"$/su;
const speakerOf = (content: string | undefined): string | undefined => ITEM.exec(content ?? "")?.[5];

function dream(records: readonly Rec[], seeds: readonly SeedView[]): unknown {
  const seq = new Map(records.map((r) => [r.ref, r.seq]));
  if (seeds.length > 0) {
    const s = seeds[0] as SeedView;
    return { proposals: [{ op: "update", target: s.id, content: s.content.replace(/order \d+/, "order 1"), evidence: s.edges.flatMap((e) => seq.get(e.ref) ?? []) }] };
  }
  return {
    proposals: records.map((r, i) => {
      const [own, before] = [speakerOf(r.payload?.content), speakerOf(records[i - 1]?.payload?.content)];
      const content = r.payload?.content ?? "";
      return { op: "create", kind: "naming", content: i % 3 === 2 && own !== undefined && before !== undefined ? content.replace(`] ${own}`, `] ${before}`) : content, evidence: [r.seq] };
    }),
  };
}

function answer(d: { question: string; fields: Record<string, string>; memory: string[] }): Record<string, unknown> {
  const items = d.memory.flatMap((m) => ITEM.exec(m) ?? []).length === 0 ? [] : d.memory.map((m) => ITEM.exec(m)).filter((m) => m !== null);
  const quoted = [...d.question.matchAll(/(?:([A-Z])\) )?"([^"]+)"/g)].map((m) => ({ label: m[1], item: items.find((i) => i[7] === m[2]) }));
  const it = quoted[0]?.item ?? (quoted.length === 0 ? items[0] : undefined);
  const order = quoted.filter((q) => q.item !== undefined).sort((a, b) => Number(a.item?.[2]) - Number(b.item?.[2])).map((q) => q.label);
  const all: Record<string, unknown> = { speaker: it?.[5], listener: it?.[6], chapter: it?.[1], page: pageOf(it?.[3]), order, line: it?.[7], answer: d.question.startsWith("Where") ? it?.[4] : it?.[7], nature: "thought" };
  return Object.fromEntries(Object.keys(d.fields).map((k) => [k, all[k] ?? null]));
}

function judge(d: { reference: unknown; answer: unknown }): { label: string } {
  const words = (v: unknown) => new Set(String(v).split(/\s+/).map(normalize));
  const [r, a] = [words(d.reference), words(d.answer)];
  return { label: [...r].filter((w) => a.has(w)).length * 2 >= r.size ? "correct" : "drifted" };
}

/** Per role: `status` makes it answer with that HTTP status, `reply` replaces its answer, `usage` replaces the usage it reports (null: none). */
export function fakeEndpoint(o: { status?: Partial<Record<FakeRequest["role"], number>>; reply?: Partial<Record<FakeRequest["role"], string>>; usage?: Partial<Record<FakeRequest["role"], { prompt_tokens: number; completion_tokens: number } | null>> } = {}): { fetch: typeof fetch; requests: FakeRequest[] } {
  const requests: FakeRequest[] = [];
  const f = (async (_url: string, init?: RequestInit) => {
    const body = String(init?.body);
    const [system, user] = (JSON.parse(body) as { messages: { content: string }[] }).messages.map((m) => m.content) as [string, string];
    const role = system === SYSTEM_PROMPT ? "dream" : system === ANSWER_SYSTEM ? "answerer" : "judge";
    const data = JSON.parse(user.split("\n")[2] as string) as Record<string, unknown>;
    requests.push({ role, data });
    const status = o.status?.[role];
    if (status !== undefined) return new Response("{}", { status });
    const out = role === "dream" ? dream(data.records as Rec[], data.seeds as SeedView[]) : role === "answerer" ? answer(data as never) : judge(data as never);
    const content = o.reply?.[role] ?? JSON.stringify(out);
    const usage = o.usage?.[role] === undefined ? { prompt_tokens: Math.ceil(Buffer.byteLength(body) / 4), completion_tokens: Math.ceil(Buffer.byteLength(content) / 4) } : o.usage[role];
    return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }], ...(usage === null ? {} : { usage }) }), { status: 200 });
  }) as typeof fetch;
  return { fetch: f, requests };
}
