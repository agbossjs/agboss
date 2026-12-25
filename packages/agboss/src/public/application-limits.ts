/** The grouped limits of `@Application({ executionLimits })` (#1286, #1318c). Re-exported by the root entry. */
export type { ApplicationExecutionLimits } from "../application/application.js";

/** The `@Application({ deployment })` options (#1465, ADR-0043): the liveness row's interval and time to live, and the scale-to-zero rules. */
export type { ApplicationDeploymentOptions } from "../application/deployment.js";

/** The `@Application({ holdPolicy })` / `@Workflow({ holdPolicy })` options (#1552): what the framework does on its own about a held tree. */
export type {
  AskMissingInputPolicy,
  HoldAutoLiftPolicy,
  HoldEscalationPolicy,
  HoldPolicy,
  HoldReasonPolicy,
  RequiredInputMissingHoldPolicy,
  UnknownEffectHoldPolicy,
  UnreadableHoldPolicy,
  UnrecognisedHoldPolicy,
} from "../application/hold-policy.js";
/** The `@Application({ recovery })` options (#1878): when an execution taken over again and again is held. */
export type { ApplicationRecoveryOptions } from "../application/recovery-options.js";
export type { ApplicationQueueFairnessOptions } from "../application/queue-fairness.js";
/** Why a tree is held, as this build reads the word the store has (#1851). */
export type { ReadHoldReason } from "../infrastructure/execution-hold.js";
