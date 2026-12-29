/**
 * Public API of the Turns module (run records, threads, scores). Everything outside src/turns
 * imports from here only (lint-enforced); the module depends on nothing else in src.
 */
export { createSqliteTurnStore, sharedTurnStore, type ThreadIds } from "./sqlite-store.js";
/** The Turn database itself (opened and migrated), for stores that share it (paused runs, #201). */
export {
  hasPendingTurnMigration,
  migrateTurnDatabase,
  openTurnDatabase,
  TURN_SCHEMA_VERSION,
} from "./schema.js";
export { pauseAnswerEntryOf } from "./pause-answer-writes.js";
// the status history of a thread (#1341d)
export {
  recordTransitionOf,
  StatusTrigger,
  ThreadStatus,
  transitionOf,
  type NewStatusTransition,
  type StatusContext,
  type ThreadStatusTransition,
} from "./status-transition.js";
export { memoryStatusLog, sqliteStatusLog, type StatusLog } from "./status-log.js";
export { STATUS_TRANSITIONS_SCHEMA } from "./status-transition-schema.js";
export type {
  BuildBeat,
  BuildDrift,
  BuildRef,
  BuildRegistration,
  BuildStamp,
  BuildStore,
  ExecutionBuild,
  ListedBuild,
  LiveBuild,
  RegisteredBuild,
  RestingCount,
  RestingRoot,
  RestingRootPage,
  SnapshotRegistration,
  StampOutcome,
  StoredSnapshot,
  StrandedQuery,
  UnrecordedBuildPage,
  UnrecordedBuildQuery,
  BuildWorkflowConfig,
} from "./build-types.js";
export {
  TURN_STATUSES,
  type NewTurn,
  type ExpectedThread,
  type Turn,
  type TurnStatus,
  type TurnStep,
  type EndedRun,
  type PinnedRun,
  type MemoryStore,
  type NewSummary,
  type NewThread,
  type Summary,
  type TurnOutcome,
  type TurnStore,
  type PauseAnswerEntry,
  type TurnRecords,
  type TurnTree,
  type ErasedWriteGuard,
} from "./types.js";
export {
  NonJsonValueError,
  SHORT_VERSION_LENGTH,
  shortVersion,
  stableJson,
  versionOf,
} from "./versions.js";
export type { StampGuards } from "./builds-stamp.js";
export {
  assertKeptLimits,
  isReadableTurn,
  storedSummaryBytes,
  storedTurnBytes,
  turnsPastLimits,
  type KeptHistoryLimit,
  type KeptSummaries,
  type PrunedTurns,
  type SizedTurn,
} from "./kept-history.js";
export type { OpenRoot } from "./open-roots.js";
export { RecordEnd, type FinishingLease } from "./record-end.js";
