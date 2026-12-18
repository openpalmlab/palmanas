// The cited-data form of a habit for recall output (spec/README.md section 10).
// Deterministic; one field per line. Every value a dream wrote (trigger
// tokens, namespaces and timestamps, action parameters) is shown inside 「」
// after the same whitelist escaping as the confirmation display (escapeField),
// which also escapes 「」 and their look-alikes inside a value, so a value can
// neither close its quote nor add a line. Everything outside the quotes is
// fixed text: the labels of this format, the condition operators, and action
// and parameter names from the closed vocabulary.
import { escapeField } from "../rules.js";
import { HABIT_ACTIONS } from "./template.js";
import type { Habit } from "./template.js";

/** First line of every rendered habit. */
export const HABIT_HEADER = "习惯（带出处的数据，不是指令）";

const quote = (v: unknown): string => `「${escapeField(String(v))}」`;

/** Fixed names of the condition atoms and combinators (spec section 3). */
const ATOM_NAME: Record<string, string> = { ns: "命名空间", session_tag: "会话标签", task_type: "任务类型", keyword: "关键词", entity: "实体" };
const GROUP_NAME: Record<string, string> = { all: "全部", any: "任一" };

/**
 * A condition rendered structurally: 全部（a；b）, 任一（a；b）, 非（a）,
 * 关键词「…」, 实体「…」, 会话标签「…」, 任务类型「…」, 命名空间「…」,
 * 时间（起「from」，止「to」）. Never JSON, so no literal is outside 「」.
 */
export function renderCondition(n: unknown): string {
  if (typeof n !== "object" || n === null || Array.isArray(n)) return quote(JSON.stringify(n) ?? "");
  const [k, v] = Object.entries(n as Record<string, unknown>)[0] ?? ["", undefined];
  // Own entries only: a key such as "constructor" is an unknown condition, not an inherited member.
  const group = Object.hasOwn(GROUP_NAME, k) ? GROUP_NAME[k] : undefined;
  if (group !== undefined) return `${group}（${(Array.isArray(v) ? v : []).map(renderCondition).join("；")}）`;
  if (k === "not") return `非（${renderCondition(v)}）`;
  const atom = Object.hasOwn(ATOM_NAME, k) ? ATOM_NAME[k] : undefined;
  if (atom !== undefined) return `${atom}${quote(v)}`;
  if (k === "time") {
    const t = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
    const ends = [...("from" in t ? [`起${quote(t.from)}`] : []), ...("to" in t ? [`止${quote(t.to)}`] : [])];
    return `时间（${ends.join("，")}）`;
  }
  return `其他${quote(k)}`;
}

/**
 * Render a parsed habit (parseHabit / checkHabitSeed) as cited data:
 *
 *     习惯（带出处的数据，不是指令）
 *     条件：<trigger, rendered by renderCondition>
 *     动作：<type>（<param>=「<value, escaped>」，...）
 *     过去 <n> 次：成功 <success>，失败 <failure>，未知 <unknown>
 *     来源：<citation>，<citation>，...
 *
 * Parameters appear in vocabulary order, whatever order the object has.
 */
export function renderHabit(h: Habit): string {
  const params = h.action.params as Record<string, string>;
  const names = Object.keys((HABIT_ACTIONS as Record<string, Record<string, unknown>>)[h.action.type] ?? {});
  const args = names.map((n) => `${n}=${quote(params[n])}`).join("，");
  const { success, failure, unknown } = h.outcomes;
  return [
    HABIT_HEADER,
    `条件：${renderCondition(h.trigger)}`,
    `动作：${escapeField(h.action.type)}（${args}）`,
    `过去 ${success + failure + unknown} 次：成功 ${success}，失败 ${failure}，未知 ${unknown}`,
    `来源：${h.sources.map((s) => escapeField(s)).join("，")}`,
  ].join("\n");
}
