import { HOLD_MISSING_INPUT_TARGET } from "./hold-targets.js";
import { droppedKeysOf, wholeValueOf } from "../dto/dropped-keys.js";
import { pathOf, invalidDto } from "../dto/errors.js";
import { validate } from "../dto/schema.js";
import { ToolCallApprovalDecisionDto } from "../dto/standard/framework.js";
import type { UsageRecord } from "../finops/usage.js";
import type { AnyTool } from "../tools/index.js";
import type { DtoClass } from "../dto/types.js";
import { isApprovalPause, type PauseRecord } from "../infrastructure/pause-record.js";

/**
 * A decision on a tool call, validated on the way in (#267 AC7) — from `app.resume` or a channel's
 * `ChannelOutcome.decided(…)`: a `ToolCallApprovalDecisionDto` (`overrideInput` only with
 * `approved: true`), its `overrideInput` a valid input of the tool.
 */

/** A validated decision and who gave it, as the agent's loop takes it. */
export interface ApprovalDecision {
  readonly approved: boolean;
  readonly reason?: string;
  readonly overrideInput?: Readonly<Record<string, unknown>>;
  /** Who answered, as a label that names no person (`"an approver"`, the thread's owner, or the channel that decided; #1471). */
  readonly by: string;
  /** What reading the reply cost (its interpreter's model calls, #267 PR 3): the step's spend. */
  readonly usage: readonly UsageRecord[];
}

/** The decision, validated, with who gave it and what reading it cost. */
export function approvalDecisionOf(
  decision: unknown,
  tool: AnyTool,
  by: string,
  usage: readonly UsageRecord[],
): ApprovalDecision {
  const { approved, reason, overrideInput } = validDecisionOf(decision, tool);
  return {
    approved,
    by,
    usage,
    ...(reason === undefined ? {} : { reason }),
    ...(overrideInput === undefined ? {} : { overrideInput }),
  };
}

/**
 * A decision on a tool call as it comes from outside (`app.resume`, a channel, a reply's interpreter): `validDecisionOf`, and a
 * key no decision has is refused — dropped, a misspelt `overrideInput` would approve the call uncorrected (#1520).
 */
export function givenDecisionOf(
  decision: unknown,
  tool: Pick<AnyTool, "input">,
): ToolCallApprovalDecisionDto {
  wholeValueOf(ToolCallApprovalDecisionDto, decision);
  return validDecisionOf(decision, tool);
}

/** The decision as a `ToolCallApprovalDecisionDto`, its `overrideInput` checked by the tool's input. */
export function validDecisionOf(
  decision: unknown,
  tool: Pick<AnyTool, "input">,
): ToolCallApprovalDecisionDto {
  const valid = validate(ToolCallApprovalDecisionDto, decision);
  if (valid.overrideInput === undefined) return valid;
  const checked = tool.input.safeParse(valid.overrideInput);
  if (checked.success) {
    // strict (#688): a key the tool's input does not have, at any depth, is refused — never dropped
    const dropped = droppedKeysOf(valid.overrideInput, checked.data);
    if (dropped.length > 0)
      throw invalidDto({
        dto: ToolCallApprovalDecisionDto.name,
        issues: dropped.map((path) => ({
          path: pathOf(["overrideInput", ...path]),
          reason: "is no field of the tool's input",
        })),
      });
    return valid;
  }
  throw invalidDto({
    dto: ToolCallApprovalDecisionDto.name,
    issues: checked.error.issues.map((issue) => ({
      path: pathOf(["overrideInput", ...issue.path]),
      reason: issue.message,
    })),
  });
}

/** Where a pause's answer is checked: its tool, or its question's answer DTO (#659). */
export interface AnswerChecks {
  readonly tools: (name: string) => AnyTool;
  readonly questions?: (workflow: string, node: string) => DtoClass | undefined;
  /**
   * The validator of a missing input's ask (#1571), by the workflow and node it waits in and the fields it names: the
   * answer is `{ [field]: value }`, each value as the running build's shape of that field says; `undefined` when the
   * tree has no such node or one of the fields is not its.
   */
  readonly missingInputs?: (
    workflow: string,
    node: string,
    fields: readonly string[],
  ) => ((decision: unknown) => unknown) | undefined;
}

/**
 * How a pause's answer is validated: a tool call's decision against the tool (#267 AC7); a question
 * role's (#659) as the role's `answer` DTO — a question step's, or the question tool of the agent
 * that asked it (#712), by the role's name on the pause's component. Whole or not at all: a key the answer does not have is
 * refused (`wholeValueOf`), whoever gives it — a call, a poll, a reply's interpreter, an expiry handler.
 */
export function answerValidatorOf(
  pause: PauseRecord,
  checks: AnswerChecks,
): (decision: unknown) => unknown {
  if (isApprovalPause(pause)) {
    const tool = checks.tools(pause.toolCall.tool);
    return (decision) => givenDecisionOf(decision, tool);
  }
  if (pause.target === HOLD_MISSING_INPUT_TARGET) {
    const { fields } = pause.input;
    const check =
      Array.isArray(fields) && fields.every((field) => typeof field === "string")
        ? checks.missingInputs?.(pause.workflow, pause.nodeId, fields)
        : undefined;
    if (check === undefined)
      throw new TypeError(`pause ${pause.pauseId}: ${pause.step} has no such input in this tree`);
    return check;
  }
  const answer = checks.questions?.(pause.workflow, pause.step) ?? askedByAgent(pause, checks);
  if (answer === undefined)
    throw new TypeError(`pause ${pause.pauseId}: ${pause.step} is no question of this tree`);
  return (decision) => wholeValueOf(answer, decision);
}

/** The answer of a question role an agent asked through its tool loop (#712): its tool's. */
function askedByAgent(pause: PauseRecord, checks: AnswerChecks): DtoClass | undefined {
  const role = pause.component?.name;
  return role === undefined ? undefined : checks.tools(role).question?.answer;
}

/**
 * Why a free-text reply did not answer its pause (#267 PR 3). Both leave the pause `Pending`: the
 * webhook may ask for a clearer answer, or answer with a typed `decision`.
 */
