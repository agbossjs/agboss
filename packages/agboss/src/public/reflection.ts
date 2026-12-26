/** The reflection of an application on its own runs (#1664): the policy of `@Application({ reflection })` and the reads of what it recorded. Re-exported by the root entry. */
export {
  Reflection,
  type ReflectionBucketWindow,
  type ReflectionPolicyConfig,
} from "../reflection/policy.js";
export {
  ReflectionService,
  type NodeSummary,
  type Percentiles,
  type ReflectionAllTenantsRequest,
  type ReflectionAnomalyEntry,
  type ReflectionAnomalyRequest,
  type ReflectionReads,
  type ReflectionScoreReport,
  type ReflectionScoreRequest,
  type ReflectionScoreStop,
  type ReflectionSampleReport,
  type ReflectionSampleRequest,
  type ReflectionSummary,
  type ReflectionSummaryRequest,
  type ReflectionUntrustedPreview,
  type ReflectionWindowRequest,
  type WorkflowSummary,
} from "../reflection/service.js";
export {
  ReflectionScoreKeyError,
  type ReflectionScoreKeyErrorOptions,
} from "../reflection/scoring.js";
export type {
  HotspotEvidence,
  HotspotKind,
  HotspotReport,
  HotspotSeverity,
  HotspotThresholds,
  ReflectionHotspot,
} from "../reflection/hotspot-detector.js";
export {
  judgeCertificateIn,
  JudgeRefusal,
  ReflectionJudgeRefusedError,
  type InvalidJudgeCertificate,
  type JudgeCertificate,
  type ReflectionJudgeRefusedErrorOptions,
  type ReflectionLiveJudge,
} from "../reflection/live-judges.js";
