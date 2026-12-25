import type { HoldPolicy } from "../../application/hold-policy.js";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import { optionKeys } from "../option-keys.js";

/** The keys of `holdPolicy` (#1552): the escalation every reason inherits, and one policy per reason. */
export const HOLD_POLICY_KEYS = optionKeys<HoldPolicy>()([
  "escalation",
  HoldReason.RestoredValueInvalid,
  HoldReason.NoCompatibleBuild,
  HoldReason.CheckpointUnreadable,
  HoldReason.RequiredInputMissing,
  HoldReason.ModelSnapshotMismatch,
  HoldReason.VariantUnavailable,
  HoldReason.EffectOutcomeUnknown,
  HoldReason.AnswerNotTaken,
  HoldReason.TakeoverLimit,
  HoldReason.TakeoverCeiling,
  HoldReason.Unrecognised,
]);
