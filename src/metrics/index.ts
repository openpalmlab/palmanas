// Self-bias metrics and the correction detector (phase 2b slice S4; spec/README.md sections 11.10, 11.11).
// Host-internal: for the host and the user only, never exposed to the agent. See ./README.md.
export { METRIC_NAMES, metrics, metricsOf } from "./metrics.js";
export type { BeliefSource, ContradictionItem, ContradictionMetric, CorrectionMetric, MetricName, MetricsOptions, MetricsReport, MetricValue, SelfCitationMetric, StaleBeliefMetric } from "./metrics.js";
export { CORRECTION_LABELS, detectCorrection, ERROR_KEY, FakeCorrectionDetector, readCorrection } from "./detector.js";
export type { CorrectionDetector, CorrectionInput, CorrectionLabel, CorrectionMessage, CorrectionResult, CorrectionSkip } from "./detector.js";
