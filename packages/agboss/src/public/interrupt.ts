/** Stopping and interrupting an execution (#1341b): `app.stop`, `app.pause`, `app.unpause`, `InterruptMode`, `InterruptReason`. */
export {
  InterruptMode,
  InterruptReason,
  PauseRequestState,
  StopRequestState,
  type PauseExecutionOptions,
  type PauseOutput,
  type StopOptions,
  type StopOutput,
  type QueuedUnpauseOutput,
  type UnpauseExecutionOptions,
  type UnpauseOutput,
} from "../app/interrupt-types.js";
export type { InterruptCleanup } from "../flow/context/interrupt-cleanup.js";
export type { CancelledErrorCode } from "../core/cancelled-error-code.js";
// the executions the framework holds (#1458)
export {
  HeldChangeOutcome,
  type HeldChange,
  type HeldChangeOutput,
  type HeldCommand,
  type HeldExecution,
  type HeldSelection,
  type HoldCommands,
  type ListHeldQuery,
} from "../app/hold-types.js";
// an effect of a held execution whose outcome nobody knows (#1850)
export type { UnknownEffect } from "../flow/runtime/compensation/unknown-effects.js";
export type { OnHoldLift } from "../flow/runtime/compensation/unknown-effects-text.js";
// an operator's directive to a paused or running execution (#1529)
export type { SteerArgs, SteerCommands, SteerOptions, SteerOutput } from "../app/steer-types.js";
// the operator's calls over the builds (#1465)
export type {
  ActivateBuildCommand,
  BuildActivation,
  BuildCommands,
  ExportedBuild,
  ExportedSnapshot,
  LiveSnapshotsExport,
  RestingCountAt,
} from "../app/build-types.js";
// an operator's word on a call of unknown outcome (#1843)
export type { SettleCommands, SettleOutboundCallRequest } from "../app/settle-types.js";
// erasure by key (#1471)
export {
  EraseStatus,
  type ActorSelection,
  type EraseCommands,
  type EraseCounts,
  type EraseOptions,
  type EraseReport,
  type EraseSelection,
  type ForkErasure,
  type KeptReport,
  type ProvenanceEntry,
  type ProvenanceSink,
  type StoreReport,
} from "../app/erase-types.js";
