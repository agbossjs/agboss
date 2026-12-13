import { Enum, Integer, List, Text } from "../dto/decorators.js";
import { HoldReason } from "../infrastructure/execution-hold.js";
import { days } from "../units/index.js";
import { ExternalTask, PauseRespondent } from "./pause-targets.js";

/**
 * The built-in target of the hold policy's notices (#1552): a `@Channel({ target: HoldEscalationNotice })` — Slack,
 * a ticket, a pager, a webhook — is told about a tree the framework holds, once when it is held (`initial`) and once
 * more when it is still held after `escalateAfter` (`escalated`), on one instance of the cluster. The notice carries
 * ids, the reason and what to do — never a value of the run.
 */

/** Which notice of one hold it is. */
export enum HoldEscalationStage {
  /** The first notice of a hold. */
  Initial = "initial",
  /** The tree is still held `escalateAfter` after the first notice, or its timed cancel could not undo it. */
  Escalated = "escalated",
}

/** What a hold notice tells: ids, the reason and the command to run, never a value of the run. */
export class HoldEscalationNoticeDto {
  @Text({ prompt: "the held execution's root execution id" })
  executionId!: string;

  @Text({ prompt: "its thread; empty when its record is gone" })
  threadId!: string;

  @Text({ prompt: "its tenant" })
  tenantId!: string;

  @Text({ prompt: "the workflow of its root; empty when its record is gone" })
  workflow!: string;

  @Enum(Object.values(HoldReason) as [HoldReason, ...HoldReason[]], {
    prompt: "why the framework holds it",
  })
  reason!: HoldReason;

  @Text({ prompt: "the build that held it; empty when unknown" })
  heldByBuildId!: string;

  @Text({ prompt: "when it was held, ISO 8601" })
  heldAt!: string;

  @Integer({ prompt: "how long it has been held, in milliseconds", min: 0 })
  holdAge!: number;

  @Integer({ prompt: "how many holds its tree has had", min: 1 })
  holdEpoch!: number;

  @Enum(Object.values(HoldEscalationStage) as [HoldEscalationStage, ...HoldEscalationStage[]], {
    prompt: "the first notice of this hold, or the second",
  })
  stage!: HoldEscalationStage;

  @Text({ prompt: "what an operator does about it" })
  recommendedAction!: string;

  @Text({ prompt: "the command that does it" })
  recommendedCommand!: string;

  @List(Text, { prompt: "who the notice is for" })
  assignees!: string[];
}

/** What a channel answers a notice with: whatever it decides, the notice counts as told. */
export class HoldEscalationAckDto {
  @Text({
    prompt: "the channel's own reference of the notice (a message id, a ticket); empty when none",
  })
  reference!: string;
}

/** The target of the hold policy's notices: list a `@Channel({ target: HoldEscalationNotice })` and name it in `holdPolicy.escalation.channel`. */
@ExternalTask({
  name: "hold-escalation-external-task",
  description: "Tells an operator about an execution the framework holds and what to do about it",
  input: HoldEscalationNoticeDto,
  output: HoldEscalationAckDto,
  respondent: PauseRespondent.Delegate,
  timeout: days(1),
})
export class HoldEscalationNotice {}
