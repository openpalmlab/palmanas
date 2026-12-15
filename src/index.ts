/** Package version. Must equal package.json "version" (enforced by test/index.test.ts). */
export const VERSION = "0.0.0";

export { canonicalize, CanonicalizationError, citationSha8, headerHash, payloadCommit, sha256Hex } from "./jcs.js";
export type { Json } from "./jcs.js";

export { checkHabitSeed, HABIT_ACTIONS, HABIT_HEADER, HABIT_TEMPLATE, HabitError, parseHabit, renderHabit } from "./habit/index.js";
export type { Habit, HabitAction, HabitRule } from "./habit/index.js";

// Agent-facing recall. The seed store's `activated()` is host-internal and deliberately not exported here.
export { Bm25Retriever, recall, RecallError, TracedRecall } from "./recall/index.js";
export type { Candidate, HabitItem, ManasRefItem, ObservedItem, ObservedMode, OtherItem, RecallItem, RecallOptions, RecallQuery, RecallRequestContext, RecallResult, RecallTrace, RetrieveInput, Retriever, TracedRecallOptions, TracedRecallResult, TraceItem, TraceOutcome } from "./recall/index.js";
export { DEFAULT_MAX_CACHE_ENTRIES, EmbeddingCache, EmbeddingError } from "./recall/index.js";
export type { Embedder, EmbeddingCacheOptions } from "./recall/index.js";

// Profiles of named others (spec v1 sections 11.4, 11.7): the purge preview by subject is host-internal, shown to
// the user before the host writes the purge; recall shows profiles only in its others column.
export { namedInContext, OTHERS_PER_RECALL, OTHERS_PER_SUBJECT, subjectProfile, subjectPurgePreview } from "./others/index.js";
export type { SubjectPurgePreview } from "./others/index.js";

// Host-side dream runner (phase 2a). Host-internal like the writer: never exposed to the agent.
export { DEFAULT_MAX_INPUT_BYTES, DreamError, FakeDreamBackend, MAX_BASE_SEEDS, MAX_PROPOSALS, parseOutput, runDream } from "./dream/index.js";
export type { DreamBackend, DreamErrorCode, DreamInput, DreamInputRecord, DreamReport, DreamRound, DreamRunOptions, ParsedOutput, Proposal } from "./dream/index.js";
export { ANTHROPIC_VERSION, AnthropicDreamBackend, DreamBackendError, MAX_RESPONSE_BYTES, OpenAICompatDreamBackend, PROMPT_VERSION, SYSTEM_PROMPT } from "./dream/index.js";
export type { DreamBackendFailure, DreamCallUsage, HttpBackendConfig } from "./dream/index.js";
// Route B confirmation (host-side): the code goes only to the host UI, never to the agent.
export { CONFIRM_CODE_ALPHABET, CONFIRM_CODE_LENGTH, ConfirmError, generateConfirmCode, MAX_CONFIRM_TEXT, requestConfirmation, submitConfirmation } from "./dream/index.js";
export type { ConfirmationRequest, ConfirmationResult, ConfirmErrorCode, IssuedConfirmation } from "./dream/index.js";

// Host-side projection checkpoints (phase 2a): a disposable cache of the replayed seed store, never a source of truth.
export { CHECKPOINT_FORMAT, MIN_KEY_BYTES, pruneCheckpoints, replayNamespaceCheckpointed } from "./alaya/index.js";
export type { CheckpointOptions, CheckpointReplay, DiscardedCheckpoint } from "./alaya/index.js";

// Host-side verifiers for promotion route A (phase 2a). Host-internal like the dream runner.
export { CONTRADICTION_LABELS, FakeVerifier, HABIT_VERIFY_MAX_MESSAGES, RELEVANCE_LABELS, relevanceSeqs } from "./dream/index.js";
export type { ContradictionInput, ContradictionLabel, RelevanceInput, RelevanceLabel, VerifiedCheck, VerifierBackend, VerifierMessage, VerifySkip } from "./dream/index.js";

// Habit distillation and the host-side retraction interpreter (spec v1 section 11.8, 11.9). Host-internal like
// the dream runner: retract is never exposed to the agent, and the interpreter only proposes candidates.
export { confirmRetractions, FakeRetractInterpreter, habitProposal, MAX_RETRACT_CANDIDATES, proposeRetractions, RetractError } from "./dream/index.js";
export type { HabitEpisode, RetractCandidate, RetractErrorCode, RetractInterpreter, RetractProposal, RetractView, RetractViewRecord, ShownRetractCandidate } from "./dream/index.js";

// Self-bias metrics and the correction detector (spec v1 sections 11.10, 11.11). Host-internal: for the host and
// the user only, never exposed to the agent. The detector's result is logged once; replay never calls it again.
export { CORRECTION_LABELS, detectCorrection, FakeCorrectionDetector, METRIC_NAMES, metrics, metricsOf } from "./metrics/index.js";
export type { ContradictionItem, CorrectionDetector, CorrectionInput, CorrectionLabel, CorrectionResult, CorrectionSkip, MetricName, MetricsOptions, MetricsReport, MetricValue } from "./metrics/index.js";

// MCP server (spec v1 section 11.12): the only agent-facing surface, exactly the tools recall and perfume on one
// namespace bound at startup. The server opens the namespace's writer itself; a host must not share it.
export { createMcpServer, DEFAULT_CALL_TIMEOUT_MS, MAX_CALL_TIMEOUT_MS, McpNamespace, RECALL_LIMITS, SerialTransport, serveStdio } from "./mcp/index.js";
export type { HostFunction, McpNamespaceOptions, ToolOutcome } from "./mcp/index.js";
// The local HTTP transport of the MCP server (spec v1 section 11.12): loopback only, bearer token, Host and Origin
// checks, no CORS; the same namespace, queue and limits as stdio.
export { HTTP_LIMITS, HttpStartError, MCP_PATH, parseListen, readToken, serveHttp } from "./mcp/index.js";
export type { HttpHandle, HttpOptions, HttpTimeouts, LoopbackHost } from "./mcp/index.js";
// Real model verifiers for route A over the dream backends' clients, and the run's verifier call limit. Host-internal.
export { AnthropicVerifierBackend, DEFAULT_MAX_VERIFIER_CALLS, DEFAULT_VERIFIER_MAX_INPUT_BYTES, DEFAULT_VERIFIER_MAX_TOKENS, DEFAULT_VERIFIER_TIMEOUT_MS, MAX_VERIFIER_CALLS, OpenAICompatVerifierBackend, VERIFIER_PROMPT_VERSION } from "./dream/index.js";
export type { HttpVerifierConfig } from "./dream/index.js";
