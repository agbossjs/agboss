export {
  INTENT_CHANGES_DIR,
  INTENT_FILE_SUFFIX,
  intentCovers,
  intentItemIdOf,
  intentSurfaceOf,
  isInvariantCohort,
  parseIntentChange,
  scopeProblemsOf,
  type IntentChange,
  type IntentEvidence,
  type ParsedIntent,
} from "./intent-change.js";
export { isIntentGuarded, semanticMovesOf } from "./intent-semantic.js";
export { renameMovedWhy } from "./intent-rename-check.js";
export { intentFindings, type CurrentIntent, type IntentCheckInput } from "./intent-check.js";
export {
  attributeFailure,
  ExpectationChange,
  FailureAttribution,
  type CaseAttribution,
  type DraftIntent,
  type FailureFacts,
  type IntentDriftSuspected,
} from "./failure-attribution.js";
export { intentDraftOf, intentPathOf, intentTextOf } from "./intent-draft.js";
