// The online experiments (#1665, ADR-0048): their store contract, its SQLite store and the types an experiment is made of.
export type {
  CreatedExperiment,
  ExperimentCommands,
  ExperimentGateVerdict,
  ExperimentsOfApp,
  ExperimentStatusReport,
} from "../app/experiment-types.js";
export type { NotComparedShadows } from "../experiments/rollup-hours.js";
export type { QueuedOfVariant } from "../infrastructure/root-queue-results.js";
export { ExperimentError, type ExperimentErrorCode } from "../experiments/errors.js";
export type { ExperimentReweight } from "../experiments/create-schema.js";
export { SqliteExperimentRepository } from "../infrastructure/sqlite/sqlite-experiment.repository.js";
export {
  ExperimentRepository,
  type ExperimentQuery,
  type ExperimentRecord,
  type ExperimentReplaceOutcome,
  type ExperimentVariantRecord,
  type PinSource,
  type StickyPin,
  type StickyPinKey,
  type StickyPinOutcome,
} from "../infrastructure/experiment.repository.js";
export {
  BPS_PER_SLOT,
  CONTROL,
  ExperimentMode,
  FULL_BPS,
  MAX_VARIANTS,
  PromotionMode,
  SLOT_COUNT,
  type CreateExperimentInput,
  type ExperimentCriteria,
  type ExperimentGuardrails,
  type ExperimentStatus,
  type ExperimentVariantSpec,
  type PromotionVerdictKind,
  type StickyBy,
  type VariantStatus,
} from "../experiments/types.js";
