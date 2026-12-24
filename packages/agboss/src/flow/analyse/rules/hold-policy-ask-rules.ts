import { assigneesProblemOf } from "../../../channels/pause-assignment.js";
import type { AskMissingInputPolicy, HoldPolicy } from "../../../application/hold-policy.js";
import { mergedAskMissingInput } from "../../../application/hold-policy-ask.js";
import { HoldMissingInputTask } from "../../../channels/hold-targets.js";
import { channelTargetOf } from "../../../channels/pause-targets.js";
import type { Class } from "../../../components/injection.js";
import { isBag } from "../../../components/option-keys.js";
import { HoldReason } from "../../../infrastructure/execution-hold.js";
import type { WorkflowOptions } from "../../decorators/workflow.js";

/**
 * The rules of `holdPolicy["required-input-missing"].ask` (#1571), part of `hold-policy-rules.ts`:
 * `[hold-policy.invalid-channel]` for an ask that is on with no channel at any level its workflow reads, or whose channel
 * is no listed `@Channel({ target: HoldMissingInputTask })`; `[hold-policy.invalid-duration]` for a `timeout` shorter
 * than `seconds(1)`; `[hold-policy.invalid-assignees]` for an `assignees` that is empty or names no person or group. Messages name classes and fields, never a value.
 */

/** A workflow the policy reaches, as the rules read it. */
interface AskedWorkflow {
  readonly options: Pick<WorkflowOptions, "holdPolicy">;
}

/** The ask of one level as JavaScript may have written it: the flag or the policy. */
const askOf = (policy: HoldPolicy): unknown =>
  (policy as Readonly<Record<string, { readonly ask?: unknown } | undefined>>)[
    HoldReason.RequiredInputMissing
  ]?.ask;

/** The ask of a level as an object; none for a flag or an absent one. */
const askBagOf = (policy: HoldPolicy): AskMissingInputPolicy | undefined => {
  const ask = askOf(policy);
  return isBag(ask) ? ask : undefined;
};

/** The ask's `timeout` of a level when it is shorter than a second. */
export function askDurationProblems(policy: HoldPolicy): readonly string[] {
  const timeout: unknown = askBagOf(policy)?.timeout;
  const isDuration = Number.isFinite(timeout) && Number(timeout) >= 1000;
  return timeout === undefined || isDuration
    ? []
    : [`${HoldReason.RequiredInputMissing}.ask.timeout is no duration of at least seconds(1)`];
}

/** What is wrong with the ask's `assignees` of a level: an empty list would let nobody answer, never everybody. */
export function askAssigneesProblems(policy: HoldPolicy): readonly string[] {
  const assignees: unknown = askBagOf(policy)?.assignees;
  const problem = assignees === undefined ? undefined : assigneesProblemOf(assignees);
  return problem === undefined
    ? []
    : [
        `${HoldReason.RequiredInputMissing}.ask.assignees: ${problem.reason} — leave it out when whoever the channel lets answer may`,
      ];
}

/** Whether the level turns the ask on. */
const isOn = (policy: HoldPolicy): boolean => {
  const ask = askOf(policy);
  return ask === true || askBagOf(policy)?.enabled === true;
};

/** The ask of a level turned on that no level its workflows read gives a channel. */
function withoutChannel(
  policy: HoldPolicy,
  workflows: readonly AskedWorkflow[],
  application: HoldPolicy | undefined,
): boolean {
  // only the level that turns it on is told: a level that says nothing of it repeats nobody's problem
  if (!isOn(policy)) return false;
  // an application with no workflow listed is read on its own
  const levels = workflows.map((workflow) => workflow.options.holdPolicy);
  return (levels.length === 0 ? [undefined] : levels).some((own) => {
    const told = mergedAskMissingInput(application, own);
    return told.enabled === true && told.channel === undefined;
  });
}

/** The ask's channel problems of a level: no channel where one is needed, a channel that is no listed `@Channel` of the task. */
export function askChannelProblems(
  policy: HoldPolicy,
  listed: ReadonlySet<Class>,
  workflows: readonly AskedWorkflow[],
  application: HoldPolicy | undefined,
): readonly string[] {
  const where = `${HoldReason.RequiredInputMissing}.ask`;
  const missing = withoutChannel(policy, workflows, application)
    ? [
        `${where} is on but names no channel — name a listed @Channel({ target: HoldMissingInputTask }) in ask.channel`,
      ]
    : [];
  const channel = askBagOf(policy)?.channel;
  if (channel === undefined) return missing;
  const name = channel.name || "(anonymous class)";
  if (channelTargetOf(channel) !== HoldMissingInputTask)
    return [
      ...missing,
      `${where}.channel ${name} is no @Channel({ target: HoldMissingInputTask })`,
    ];
  return listed.has(channel)
    ? missing
    : [...missing, `${where}.channel ${name} is not listed in @Application({ channels })`];
}
