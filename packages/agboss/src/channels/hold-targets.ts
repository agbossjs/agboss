import { Enum, Integer, List, Text } from "../dto/decorators.js";
import { HoldReason } from "../infrastructure/execution-hold.js";
import { days, hours } from "../units/index.js";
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

/**
 * The built-in target of the hold policy's ask (#1571): `holdPolicy["required-input-missing"].ask` opens a pause of it
 * when a node's required input has no value, so an operator or a `@Channel({ target: HoldMissingInputTask })`
 * respondent supplies the missing value and the visit goes on. The ask names the node and the field — ids, never a
 * value of the run.
 */

/** The name of the ask's target: what a pause record names as its `target`. */
export const HOLD_MISSING_INPUT_TARGET = "agboss-hold-missing-input";

/** Who is recorded as the producer of a value a person supplied through the ask (its scope record's `producer`). */
export const HOLD_MISSING_INPUT_PRODUCER = `ask:${HOLD_MISSING_INPUT_TARGET}`;

/** One missing field as the ask tells it: what is expected and who was expected to write it — told, never compared. */
export class HoldMissingInputFieldDto {
  @Text({ prompt: "the input field name on the node" })
  field!: string;

  @Text({ prompt: "the canonical path-scope slot identifier" })
  slot!: string;

  @Text({ prompt: "the expected DTO or wrapper shape name" })
  dtoName!: string;

  @Text({ prompt: "what the field means: its DTO's fields with their prompts" })
  description!: string;

  @List(Text, { prompt: "the upstream node ids expected to produce this slot" })
  producers!: string[];
}

/**
 * What the ask tells: where inputs are missing and what is expected, never a value of the run. `workflow`, `node` and
 * `fields` are the ask's identity — a re-entry, a takeover or a resume on another build finds the same pause by them;
 * `expected` and `expectedReply` are told only, so a build that adds a producer edge still takes the answer.
 */
export class HoldMissingInputAskDto {
  @Text({ prompt: "the workflow whose node lacks required inputs" })
  workflow!: string;

  @Text({ prompt: "the node id waiting for its required inputs" })
  node!: string;

  @List(Text, { prompt: "the missing input field names on the node, in its declaration order" })
  fields!: string[];

  @List(HoldMissingInputFieldDto, {
    prompt: "each missing field: its slot, its shape and its producers",
  })
  expected!: HoldMissingInputFieldDto[];

  /** For the card: `a plain value: <whole number>` for one plain field, else `a JSON object: {"order": …}`. */
  @Text({ prompt: "what a free-text reply must look like" })
  expectedReply!: string;
}

/**
 * The placeholder answer of the ask: the real answer is an object keyed by the missing fields' names, each value
 * validated against the shape of that field of the node in the running build (a DTO, a list, a history).
 */
export class HoldMissingInputSuppliedDto {
  /** Never set: the answer is `{ [field]: value }`, each value the node's field itself, whatever its shape. */
  declare readonly value?: never;
}

/** The target of the hold policy's ask: list a `@Channel({ target: HoldMissingInputTask })` and name it in `holdPolicy["required-input-missing"].ask.channel`. */
@ExternalTask({
  name: HOLD_MISSING_INPUT_TARGET,
  description:
    "Asks an operator or a channel respondent to supply a missing required node input so the visit can continue",
  input: HoldMissingInputAskDto,
  output: HoldMissingInputSuppliedDto,
  respondent: PauseRespondent.Delegate,
  timeout: hours(24),
})
export class HoldMissingInputTask {}
