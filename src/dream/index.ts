// Host-side dream runner (phase 2a, first slice): injectable backend, deterministic fake, runner. See ./README.md.
export { FakeDreamBackend } from "./backend.js";
export type { DreamBackend, DreamInput, DreamInputRecord } from "./backend.js";
export { DreamError, SCHEMA_REASONS } from "./errors.js";
export type { DreamErrorCode, SchemaDiagnostic, SchemaReason } from "./errors.js";
export { MAX_PROPOSALS, parseOutput } from "./proposal.js";
export type { ParsedOutput, Proposal, RefOf } from "./proposal.js";
export { DEFAULT_MAX_INPUT_BYTES, DEFAULT_MAX_VERIFIER_CALLS, HABIT_VERIFY_MAX_MESSAGES, MAX_BASE_SEEDS, MAX_VERIFIER_CALLS, runDream } from "./runner.js";
export type { DreamReport, DreamRound, DreamRunOptions } from "./runner.js";
export { CONTRADICTION_LABELS, FakeVerifier, readLabel, RELEVANCE_LABELS, subjectNames, typedUserMessages } from "./verify.js";
export type { ContradictionInput, ContradictionLabel, RelevanceInput, RelevanceLabel, SubjectNames, VerifierBackend, VerifierMessage } from "./verify.js";
export { relevanceSeqs } from "./verify-round.js";
export type { VerifiedCheck, VerifySkip } from "./verify-round.js";
export { ANTHROPIC_VERSION, AnthropicDreamBackend, DreamBackendError, MAX_RESPONSE_BYTES, OpenAICompatDreamBackend, PROMPT_VERSION, SYSTEM_PROMPT } from "./backends/index.js";
export type { DreamBackendFailure, DreamCallUsage, HttpBackendConfig } from "./backends/index.js";
export { CONFIRM_CODE_ALPHABET, CONFIRM_CODE_LENGTH, ConfirmError, generateConfirmCode, MAX_CONFIRM_TEXT, requestConfirmation, submitConfirmation } from "./confirm.js";
export type { ConfirmationRequest, ConfirmationResult, ConfirmErrorCode, IssuedConfirmation } from "./confirm.js";
export { habitProposal } from "./habit.js";
export type { HabitEpisode } from "./habit.js";
export { confirmRetractions, FakeRetractInterpreter, MAX_RETRACT_CANDIDATES, MAX_RETRACT_REASON, MAX_RETRACT_REQUEST, proposeRetractions, RetractError } from "./retract.js";
export type { RetractCandidate, RetractErrorCode, RetractInterpreter, RetractProposal, RetractView, RetractViewRecord, ShownRetractCandidate } from "./retract.js";
export {
  AnthropicVerifierBackend,
  CONTRADICTION_SYSTEM_PROMPT,
  DEFAULT_VERIFIER_MAX_INPUT_BYTES,
  DEFAULT_VERIFIER_MAX_TOKENS,
  DEFAULT_VERIFIER_TIMEOUT_MS,
  HttpVerifierBackend,
  MAX_VERIFIER_MAX_TOKENS,
  OpenAICompatVerifierBackend,
  RELEVANCE_SYSTEM_PROMPT,
  VERIFIER_PROMPT_VERSION,
} from "./backends/index.js";
export type { HttpVerifierConfig } from "./backends/index.js";
