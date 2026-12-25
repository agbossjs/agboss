import { HoldReason } from "../infrastructure/execution-hold.js";

/**
 * What an operator does about a tree held for each reason (#1552): the runbook in one line and the command that
 * starts it — a dry run, so a copy-paste changes nothing. The hold policy's notices carry them; the CLI's
 * `agboss holds list` prints the same advice.
 */
export interface HoldRemedy {
  readonly action: string;
  readonly command: string;
}

const REMEDIES: Readonly<Record<HoldReason, HoldRemedy>> = {
  [HoldReason.NoCompatibleBuild]: {
    action:
      "deploy a build that can continue it, or roll back to one (agboss snapshots activate); a compatible build lifts it on its own",
    command: "agboss holds lift --reason no-compatible-build --dry-run",
  },
  [HoldReason.RestoredValueInvalid]: {
    action:
      "deploy a build whose DTOs read the stored values again (a backward-compatible DTO or a migration); a compatible build lifts it on its own",
    command: "agboss holds lift --reason restored-value-invalid --dry-run",
  },
  [HoldReason.CheckpointUnreadable]: {
    action:
      "restore the PII secret that sealed its checkpoint (piiSecret / previousPiiSecret), then lift it; when the log's execution.held names an outbound call that was stored unsealed, no secret helps: look up in the other system what the call did, then stop the execution (app.stop)",
    command: "agboss holds lift --reason checkpoint-unreadable --dry-run",
  },
  [HoldReason.RequiredInputMissing]: {
    action: "deploy the fix of the graph that produces the missing input, then lift it",
    command: "agboss holds lift --reason required-input-missing --dry-run",
  },
  [HoldReason.ModelSnapshotMismatch]: {
    action:
      "re-attest the build so that it seals the model snapshot the provider serves (agboss build), or roll the provider back, then lift it",
    command: "agboss holds lift --reason model-snapshot-mismatch --dry-run",
  },
  [HoldReason.VariantUnavailable]: {
    action:
      "start an instance of the build or with the profile its experiment pinned it to (the log names it); that instance lifts it on its own, else cancel it",
    command: "agboss holds lift --reason variant-unavailable --dry-run",
  },
  [HoldReason.EffectOutcomeUnknown]: {
    action:
      "the named calls or actions may have taken effect, and nobody knows. A call: ask the other system, then settle it (agboss executions settle-outbound <id>), and the hold ends by itself. An action (a workflow when it is not known which of its actions ran): the instance that ran it was lost, and it did not succeed in a run after that. One named with effects of its own beside another execution's did take effect, and its undo would have undone both: undo its own only. Look, undo by hand what is there, then lift it: nothing runs or undoes them after that. A step held before its failure was taken runs once more after the lift, so what it did before must be undone, or be safe to repeat. The execution then goes on, or ends if it was cancelled",
    command: "agboss holds lift --reason effect-outcome-unknown --dry-run",
  },
  [HoldReason.AnswerNotTaken]: {
    action:
      "look at the pauses it waits at (app.listPauses; the log's pause.answer-not-taken names the answer that reached no step), deploy the fix and lift it: the recorded answer is given once more, and no new one is accepted while it is held; or cancel it (agboss holds cancel)",
    command: "agboss holds lift --reason answer-not-taken --dry-run",
  },
  [HoldReason.TakeoverLimit]: {
    action:
      "find why its process died (out of memory, a blocked event loop) and whether its last step took effect, deploy the fix, then lift it",
    command: "agboss holds lift --reason takeover-limit --dry-run",
  },
  [HoldReason.TakeoverCeiling]: {
    action:
      "find why the stores could not be reached (the log's store errors) and whether its last step brings them down or took effect, then lift it",
    command: "agboss holds lift --reason takeover-ceiling --dry-run",
  },
  [HoldReason.Unrecognised]: {
    action:
      "a newer build held it for a reason this one does not know (agboss holds list shows the word): act on it with that build's agboss, or lift it once you know that its cause is gone: this build cannot check that, and the execution goes on from its checkpoint as after any lift",
    command: "agboss holds lift --reason unrecognised --dry-run",
  },
};

/** The remedy of a reason. */
export const holdRemedyOf = (reason: HoldReason): HoldRemedy => REMEDIES[reason];
