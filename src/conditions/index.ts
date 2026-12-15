// Activation-condition predicate language v0 (spec/condition.schema.json,
// spec/README.md section 3). See ./README.md for matching rules and cost bounds.
export {
  CONDITION_ATOMS,
  CONDITION_COMBINATORS,
  CONDITION_ERROR_CODES,
  ConditionError,
  isParsedCondition,
  isParsedConditions,
  MAX_CHILDREN,
  MAX_CONDITIONS,
  MAX_DEPTH,
  MAX_NODES,
  MAX_TOKEN_CODE_POINTS,
  parseCondition,
  parseConditions,
  toJson,
} from "./parse.js";
export type { Condition, ConditionErrorCode, ConditionJson } from "./parse.js";
export { isPreparedContext, prepareContext } from "./context.js";
export type { PreparedContext, RecallContext } from "./context.js";
export { createRecallBudget, evaluate, evaluateConditions, evaluateSeed, MAX_RECALL_BUDGET, MIN_SEED_CAP, SEED_CAP_DIVISOR } from "./evaluate.js";
export type { Meter, RecallBudget, SeedOutcome } from "./evaluate.js";
export { MAX_EXPANSION, MAX_QUERY_CODE_POINTS, matchForm } from "./text.js";
