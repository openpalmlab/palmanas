// Habit content template v0 (spec/habit.schema.json, spec/README.md section 10):
// strict parsing of a habit seed's content and its cited-data rendering.
export {
  checkHabitSeed,
  HABIT_ACTIONS,
  HABIT_TEMPLATE,
  HabitError,
  isLabel,
  MAX_HABIT_SOURCES,
  MAX_HABIT_TEXT_BYTES,
  MAX_LABEL_BYTES,
  MAX_LABEL_SPACES,
  MAX_TRIGGER_NODES,
  parseHabit,
} from "./template.js";
export type { Habit, HabitAction, HabitActionType, HabitOutcomes, HabitRule, ParamType } from "./template.js";
export { HABIT_HEADER, renderCondition, renderHabit } from "./render.js";
