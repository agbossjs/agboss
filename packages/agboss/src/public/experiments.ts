// The online experiments (#1665, ADR-0048): their store contract, its SQLite store and the types an experiment is made of.
export { SqliteExperimentRepository } from "../infrastructure/sqlite/sqlite-experiment.repository.js";
export {
  ExperimentRepository,
  type ExperimentQuery,
  type ExperimentRecord,
  type ExperimentReplaceOutcome,
  type ExperimentVariantRecord,
  type StickyPin,
  type StickyPinKey,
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
