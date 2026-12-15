// Real model backends for dream (phase 2a): Anthropic Messages and OpenAI-compatible chat completions; and route A verifiers over the same clients. See ../README.md.
export { ANTHROPIC_VERSION, AnthropicDreamBackend } from "./anthropic.js";
export { DreamBackendError, failureOf, failureSummary, HttpDreamBackend, MAX_RESPONSE_BYTES } from "./http.js";
export type { DreamBackendFailure, DreamCallUsage, HttpBackendConfig, ProviderAdapter, ProviderResult } from "./http.js";
export { OpenAICompatDreamBackend } from "./openai.js";
export type { MaxTokensParam, OpenAICompatOptions } from "./openai.js";
export { PROMPT_VERSION, SYSTEM_PROMPT, newBoundary, userMessage } from "./prompt.js";
export {
  AnthropicVerifierBackend,
  CONTRADICTION_SYSTEM_PROMPT,
  contradictionMessage,
  DEFAULT_VERIFIER_MAX_INPUT_BYTES,
  DEFAULT_VERIFIER_MAX_TOKENS,
  DEFAULT_VERIFIER_TIMEOUT_MS,
  HttpVerifierBackend,
  MAX_VERIFIER_MAX_TOKENS,
  OpenAICompatVerifierBackend,
  RELEVANCE_SYSTEM_PROMPT,
  relevanceMessage,
  VERIFIER_PROMPT_VERSION,
} from "./verifier.js";
export type { HttpVerifierConfig } from "./verifier.js";
