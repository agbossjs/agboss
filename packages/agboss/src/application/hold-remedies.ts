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
      "restore the PII secret that sealed its checkpoint (piiSecret / previousPiiSecret), then lift it",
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
  [HoldReason.AnswerNotTaken]: {
    action:
      "look at the warning pause.answer-not-taken in the log and deploy a build that gives the answer to its step, then lift it: the answer is kept and tried once more",
    command: "agboss holds lift --reason answer-not-taken --dry-run",
  },
};

/** The remedy of a reason. */
export const holdRemedyOf = (reason: HoldReason): HoldRemedy => REMEDIES[reason];
