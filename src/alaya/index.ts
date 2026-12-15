// Seed store (ālaya, P1b): the deterministic projection of the log. See
// ./README.md and spec/README.md sections 4-7.
export { Alaya, MAX_EDGES, ProjectionError, replay, StaleListenerError } from "./projection.js";
export type { AlayaOptions, ConditionOrder, Contradicting, ErasedRec, LiveObservation, Segment, SelfBelief, SwitchPlan, Timeline, Unverifiable, ValidSeed, VerdictCheck } from "./projection.js";
export { replayLog, replayNamespace, toReplayRecord } from "./log.js";
export { projectionVerifyExtension, verifyProjection } from "./verify.js";
export type { CeilingFinding, NotEvaluated, ProjectionFinding, ProjectionReport, ProjectionResult } from "./verify.js";
export type { Anomaly, CeilingExcess, Edge, ReplayRecord, Seed, SeedKind } from "./types.js";
export type { AlayaState } from "./projection.js";
export { CHECKPOINT_FORMAT, MIN_KEY_BYTES, pruneCheckpoints, replayNamespaceCheckpointed } from "./checkpoint.js";
export type { CheckpointOptions, CheckpointReplay, DiscardedCheckpoint } from "./checkpoint.js";
