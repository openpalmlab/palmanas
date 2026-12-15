// recall (spec/README.md section 3): the agent-facing read of the
// seed store. See ./README.md.
export { Bm25Retriever, MAX_QUERY_TERMS, MAX_TERM_CODE_POINTS, terms } from "./bm25.js";
export type { Candidate, RetrieveInput, Retriever } from "./bm25.js";
export { recall, RecallError } from "./recall.js";
export { fenceMemory, fenceRecallOutput, MEMORY_FENCE_NOTICE, memoryTag } from "./fence.js";
export { SANITIZE_TAIL, SANITIZE_THRESHOLD, sanitizeQuery } from "./sanitize.js";
export type { Sanitized, SanitizeRule } from "./sanitize.js";
export { heldItemLive, MAX_COALESCED_ITEMS, TRACE_RATE_LIMIT, TRACE_RATE_WINDOW_MS, TraceCoalescer, TracedRecall, traceRequest } from "./trace.js";
export type { TraceDecision, TracedRecallOptions, TracedRecallResult, TraceProjection } from "./trace.js";
export type { OtherItem } from "../others/index.js";
export type {
  HabitItem,
  ManasRefItem,
  ObservedItem,
  ObservedMode,
  Realm,
  RecallErrorCode,
  RecallItem,
  RecallKind,
  RecallMode,
  RecallOptions,
  RecallQuery,
  RecallRequestContext,
  RecallResult,
  RecallTrace,
  Status,
  TraceItem,
  TraceOutcome,
} from "./recall.js";
export { DEFAULT_MAX_CACHE_ENTRIES, EMBED_BATCH, EmbeddingCache, EmbeddingError, FusedRetriever, fuse, MAX_EMBED_TEXTS_PER_RECALL, MAX_CACHE_ENTRIES_LIMIT, MAX_EMBEDDING_DIMENSIONS, MAX_RETRIES_PER_RECALL, RRF_K, UNEMBEDDABLE_RETRY_RECALLS } from "./vector.js";
export type { Embedder, EmbeddingCacheOptions, VectorReport } from "./vector.js";
