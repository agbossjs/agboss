import type { ApplicationOptions } from "../../../application/application.js";
import { listedClassesOf } from "../../../application/application-rules.js";
import type {
  HoldEscalationPolicy,
  HoldPolicy,
  HoldReasonPolicy,
} from "../../../application/hold-policy.js";
import { HoldEscalationNotice } from "../../../channels/hold-targets.js";
import { channelTargetOf } from "../../../channels/pause-targets.js";
import type { Class } from "../../../components/injection.js";
import { componentOf } from "../../../components/metadata.js";
import { isBag } from "../../../components/option-keys.js";
import { violation, type RuleViolation } from "../../../graph/rule-error.js";
import { HoldReason } from "../../../infrastructure/execution-hold.js";
import { declarationOf } from "../../decorators/declaration.js";
import type { WorkflowOptions } from "../../decorators/workflow.js";
import type { FlowPath } from "../../ast.js";
import { ComponentKind } from "../../runtime/records.js";
import { flowClassesOf, withChildWorkflows } from "../child-workflow.js";
import {
  askAssigneesProblems,
  askChannelProblems,
  askDurationProblems,
} from "./hold-policy-ask-rules.js";

/**
 * The assembly rules of `holdPolicy` (#1552), on `@Application` and on every `@Workflow` of it (a child's too):
 *
 * - `[hold-policy.ttl-on-unreadable]` — a `ttl` under `checkpoint-unreadable`: its undo cannot be read, so it is never
 *   cancelled on a timer (a TypeScript caller does not compile it);
 * - `[hold-policy.action-on-unrecognised]` — a `ttl` or an `autoLift` under `unrecognised` (#1851): what this build cannot
 *   name it neither lifts nor cancels on its own (a TypeScript caller does not compile it);
 * - `[hold-policy.ttl-without-undo]` — a `ttl` on a workflow whose steps are not all undone by a cancel: a tool that is
 *   not read-only (a tool has no undo), an action that is not read-only and declares no `compensateWith` — in it or in a
 *   child it launches;
 * - `[hold-policy.invalid-channel]` — an escalation channel that is not a listed `@Channel` of `HoldEscalationNotice`;
 *   an ask (#1571) that is on and has no channel, or whose channel is not a listed `@Channel` of `HoldMissingInputTask`;
 * - `[hold-policy.invalid-duration]` — a `ttl` or `escalateAfter` that is no positive duration, a negative `minHoldAge`,
 *   an ask's `timeout` shorter than a second;
 * - `[hold-policy.invalid-assignees]` — an ask's `assignees` that is empty, or names what is no person or group;
 * - `[limits.count-invalid]` — an `autoLift.maxAttempts` that is no whole number from 1.
 *
 * Loaded with the assembly, never by the root import. Messages name classes and fields, never a value.
 */

/** A workflow of the application, as the rules read it. */
interface DeclaredWorkflow {
  readonly cls: Class;
  readonly options: WorkflowOptions;
}

/** Where a policy is declared: the application or a workflow, by name. */
interface Declared {
  readonly owner: string;
  readonly policy: HoldPolicy;
  /** The workflows a `ttl` of it reaches: the workflow itself, or every workflow of the application. */
  readonly workflows: readonly DeclaredWorkflow[];
}

/** One reason's policy at a level, read as JavaScript may have written it. */
const reasonPolicyOf = (policy: HoldPolicy, reason: HoldReason): HoldReasonPolicy | undefined =>
  (policy as Readonly<Record<string, HoldReasonPolicy | undefined>>)[reason];

/** The escalation policies a level sets (its inherited one, each reason's object), with where. */
function escalationsOf(policy: HoldPolicy): readonly [string, HoldEscalationPolicy][] {
  const levels: readonly [string, unknown][] = [
    ["escalation", policy.escalation],
    ...Object.values(HoldReason).map((reason): [string, unknown] => [
      `${reason}.escalation`,
      reasonPolicyOf(policy, reason)?.escalation,
    ]),
  ];
  return levels.filter((level): level is [string, HoldEscalationPolicy] => isBag(level[1]));
}

const isPositive = (value: unknown): boolean => Number.isFinite(value) && Number(value) > 0;

const isAge = (value: unknown): boolean => Number.isFinite(value) && Number(value) >= 0;

/** The durations of one reason's policy that are not durations. */
function reasonDurationProblems(policy: HoldPolicy, reason: HoldReason): readonly string[] {
  const own = reasonPolicyOf(policy, reason);
  const problems: string[] = [];
  if (own?.ttl !== undefined && !isPositive(own.ttl))
    problems.push(`${reason}.ttl is no positive duration`);
  const lift = own?.autoLift;
  if (isBag(lift) && lift.minHoldAge !== undefined && !isAge(lift.minHoldAge))
    problems.push(`${reason}.autoLift.minHoldAge is no duration of 0 or more`);
  return problems;
}

/** The durations of one level that are not durations. */
function durationProblems(policy: HoldPolicy): readonly string[] {
  const escalations = escalationsOf(policy).flatMap(([where, escalation]) =>
    escalation.escalateAfter === undefined || isPositive(escalation.escalateAfter)
      ? []
      : [`${where}.escalateAfter is no positive duration`],
  );
  const reasons = Object.values(HoldReason).flatMap((reason) =>
    reasonDurationProblems(policy, reason),
  );
  return [...escalations, ...reasons, ...askDurationProblems(policy)];
}

/** The `maxAttempts` of one level that are no whole number from 1. */
function countProblems(policy: HoldPolicy): readonly string[] {
  return Object.values(HoldReason).flatMap((reason) => {
    const lift = reasonPolicyOf(policy, reason)?.autoLift;
    if (!isBag(lift) || lift.maxAttempts === undefined) return [];
    const { maxAttempts } = lift;
    return Number.isInteger(maxAttempts) && Number(maxAttempts) >= 1
      ? []
      : [`${reason}.autoLift.maxAttempts is no whole number from 1`];
  });
}

/** The channels of one level that are no listed channel of `HoldEscalationNotice`. */
function channelProblems(policy: HoldPolicy, listed: ReadonlySet<Class>): readonly string[] {
  return escalationsOf(policy).flatMap(([where, escalation]) => {
    const channels: [string, Class | undefined][] = [
      [`${where}.channel`, escalation.channel],
      [`${where}.escalateTo.channel`, escalation.escalateTo?.channel],
    ];
    return channels.flatMap(([field, channel]) => {
      if (channel === undefined) return [];
      const name = channel.name || "(anonymous class)";
      if (channelTargetOf(channel) !== HoldEscalationNotice)
        return [`${field} ${name} is no @Channel({ target: HoldEscalationNotice })`];
      return listed.has(channel)
        ? []
        : [`${field} ${name} is not listed in @Application({ channels })`];
    });
  });
}

/** What one level asks for on its own about a hold whose reason this build does not know (#1851). */
function unrecognisedProblems(policy: HoldPolicy): readonly string[] {
  const own = reasonPolicyOf(policy, HoldReason.Unrecognised);
  return (["autoLift", "ttl"] as const).flatMap((field) =>
    own?.[field] === undefined
      ? []
      : [
          `${HoldReason.Unrecognised}.${field}: this build does not know why the tree is held, so only an operator lifts or cancels it — drop the ${field}`,
        ],
  );
}

/** Whether a reason of the level sets a `ttl`. */
const hasTtl = (policy: HoldPolicy): boolean =>
  Object.values(HoldReason).some((reason) => reasonPolicyOf(policy, reason)?.ttl !== undefined);

/** `@Workflow`'s options of a class; none for any other class (a JavaScript caller may list one). */
function workflowOptionsOf(cls: Class): WorkflowOptions | undefined {
  const declared = declarationOf(cls);
  return declared?.kind === ComponentKind.Workflow ? declared.options : undefined;
}

/** The names of an agent's tools a cancel does not undo: any that is not read-only. */
function toolsNotUndone(tools: readonly Class[] | undefined): readonly string[] {
  if (tools === undefined) return [];
  return tools.flatMap((tool) => {
    const component = componentOf(tool);
    return component?.kind === "tool" && component.meta.effect !== "read-only"
      ? [component.meta.name]
      : [];
  });
}

/** The names of the steps of one flow class whose effect a cancel does not undo. */
function undoneNot(node: Class): readonly string[] {
  const declared = declarationOf(node);
  if (declared?.kind === ComponentKind.Agent) return toolsNotUndone(declared.options.tools);
  if (declared?.kind !== ComponentKind.Action) return [];
  const { effect, compensateWith, name } = declared.options;
  return effect === "read-only" || compensateWith !== undefined ? [] : [name];
}

/** The flow of a class that is no workflow: none. */
// Stryker disable next-line ArrayDeclaration: never read — `withChildWorkflows` of a workflow gives workflows only
const NO_FLOW: readonly FlowPath[] = [];

/** The steps of a workflow and of the children it launches that a cancel does not undo, each once. */
function stepsWithoutUndo(workflow: Class): readonly string[] {
  const flows = withChildWorkflows([workflow]).map(
    // Stryker disable next-line OptionalChaining: `withChildWorkflows` of a workflow gives workflows only, each with its options
    (one) => workflowOptionsOf(one)?.flow ?? NO_FLOW,
  );
  return [...new Set(flows.flatMap((flow) => flowClassesOf(flow).flatMap(undoneNot)))];
}

/** Where a policy is declared in the application: its own, then each workflow's. */
function declaredOf(options: ApplicationOptions): readonly Declared[] {
  const workflows = withChildWorkflows(options.workflows).flatMap((cls) => {
    const declared = workflowOptionsOf(cls);
    return declared === undefined ? [] : [{ cls, options: declared }];
  });
  const own: readonly Declared[] =
    options.holdPolicy === undefined
      ? []
      : [{ owner: options.name, policy: options.holdPolicy, workflows }];
  const each = workflows.flatMap((workflow): Declared[] => {
    const policy = workflow.options.holdPolicy;
    return policy === undefined
      ? []
      : [{ owner: workflow.options.name, policy, workflows: [workflow] }];
  });
  return [...own, ...each];
}

/** The problems of one declared policy. */
function problemsOf(
  declared: Declared,
  listed: ReadonlySet<Class>,
  application: HoldPolicy | undefined,
): RuleViolation[] {
  const { owner, policy } = declared;
  const at = (code: Parameters<typeof violation>[0], problems: readonly string[]) =>
    problems.map((problem) => violation(code, `${owner}: holdPolicy.${problem}`, [owner]));
  const unreadable = reasonPolicyOf(policy, HoldReason.CheckpointUnreadable)?.ttl !== undefined;
  const found = [
    ...at("hold-policy.invalid-duration", durationProblems(policy)),
    ...at("limits.count-invalid", countProblems(policy)),
    ...at("hold-policy.invalid-assignees", askAssigneesProblems(policy)),
    ...at("hold-policy.invalid-channel", [
      ...channelProblems(policy, listed),
      ...askChannelProblems(policy, listed, declared.workflows, application),
    ]),
    ...at(
      "hold-policy.ttl-on-unreadable",
      unreadable
        ? [
            `${HoldReason.CheckpointUnreadable}.ttl: its undo cannot be read, so it is never cancelled on a timer — lift it once the key is back, or stop it (app.stop)`,
          ]
        : [],
    ),
    ...at("hold-policy.action-on-unrecognised", unrecognisedProblems(policy)),
  ];
  if (!hasTtl(policy)) return found;
  for (const workflow of declared.workflows) {
    const missing = stepsWithoutUndo(workflow.cls);
    if (missing.length > 0)
      found.push(
        violation(
          "hold-policy.ttl-without-undo",
          `${owner}: holdPolicy sets a ttl, but a cancel of ${workflow.options.name} does not undo ${missing.join(", ")} — give each action a compensateWith (a tool cannot be undone), or drop the ttl`,
          [owner, ...missing],
        ),
      );
  }
  return found;
}

/** Every `[hold-policy.*]` problem of the application, all at once. */
export function holdPolicyViolations(options: ApplicationOptions): RuleViolation[] {
  const listed = new Set(listedClassesOf(options));
  return declaredOf(options).flatMap((declared) =>
    problemsOf(declared, listed, options.holdPolicy),
  );
}
