/** What a store of online experiments outside the core is written with (#1665): its records and pins, and reading a stored one. */
export type {
  ExperimentQuery,
  ExperimentRecord,
  ExperimentReplaceOutcome,
  ExperimentVariantRecord,
  PinSource,
  StickyPin,
  StickyPinKey,
  StickyPinOutcome,
} from "../index.js";
export { experimentRecordOfText } from "../infrastructure/experiment-record-text.js";
