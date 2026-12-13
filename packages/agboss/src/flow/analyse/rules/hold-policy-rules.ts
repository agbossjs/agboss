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
import { violation, type RuleViolation } from "../../../graph/rule-error.js";
import { HoldReason } from "../../../infrastructure/execution-hold.js";
import { declarationOf } from "../../decorators/declaration.js";
import { ComponentKind } from "../../runtime/records.js";
import { flowClassesOf, withChildWorkflows } from "../child-workflow.js";

/**
 * The assembly rules of `holdPolicy` (#1552), on `@Application` and on every `@Workflow` of it (a child's too):
 *
 * - `[hold-policy.ttl-on-unreadable]` — a `ttl` under `checkpoint-unreadable`: its undo cannot be read, so it is never
 *   cancelled on a timer (a TypeScript caller does not compile it);
 * - `[hold-policy.ttl-without-undo]` — a `ttl` on a workflow whose steps are not all undone by a cancel: a tool that is
 *   not read-only (a tool has no undo), an action that is not read-only and declares no `compensateWith` — in it or in a
 *   child it launches;
 * - `[hold-policy.invalid-channel]` — an escalation channel that is not a listed `@Channel` of `HoldEscalationNotice`;
 * - `[hold-policy.invalid-duration]` — a `ttl` or `escalateAfter` that is no positive duration, a negative `minHoldAge`;
 * - `[limits.count-invalid]` — an `autoLift.maxAttempts` that is no whole number from 1.
 *
 * Loaded with the assembly, never by the root import. Messages name classes and fields, never a value.
 */

/** Where a policy is declared: the application or a workflow, by name. */
interface Declared {
  readonly owner: string;
  readonly policy: HoldPolicy;
  /** The workflows a `ttl` of it reaches: the workflow itself, or every workflow of the application. */
  readonly workflows: readonly Class[];
}

/** One reason's policy at a level, read as JavaScript may have written it. */
const reasonPolicyOf = (policy: HoldPolicy, reason: HoldReason): HoldReasonPolicy | undefined =>
  (policy as Readonly<Record<string, HoldReasonPolicy | undefined>>)[reason];

/** The escalation policies a level sets (its inherited one, each reason's object), with where. */
function escalationsOf(policy: HoldPolicy): readonly [string, HoldEscalationPolicy][] {
  const found: [string, HoldEscalationPolicy][] = [];
  if (policy.escalation !== undefined) found.push(["escalation", policy.escalation]);
  for (const reason of Object.values(HoldReason)) {
    const escalation = reasonPolicyOf(policy, reason)?.escalation;
    if (typeof escalation === "object") found.push([`${reason}.escalation`, escalation]);
  }
  return found;
}

const isPositive = (value: unknown): boolean =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

const isAge = (value: unknown): boolean =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

/** The durations of one reason's policy that are not durations. */
function reasonDurationProblems(policy: HoldPolicy, reason: HoldReason): readonly string[] {
  const own = reasonPolicyOf(policy, reason);
  const problems: string[] = [];
  if (own?.ttl !== undefined && !isPositive(own.ttl))
    problems.push(`${reason}.ttl is no positive duration`);
  const lift = own?.autoLift;
  if (typeof lift === "object" && lift.minHoldAge !== undefined && !isAge(lift.minHoldAge))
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
  return [...escalations, ...reasons];
}

/** The `maxAttempts` of one level that are no whole number from 1. */
function countProblems(policy: HoldPolicy): readonly string[] {
  return Object.values(HoldReason).flatMap((reason) => {
    const lift = reasonPolicyOf(policy, reason)?.autoLift;
    if (typeof lift !== "object" || lift.maxAttempts === undefined) return [];
    const { maxAttempts } = lift;
    return Number.isInteger(maxAttempts) && maxAttempts >= 1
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

/** Whether a reason of the level sets a `ttl`. */
const hasTtl = (policy: HoldPolicy): boolean =>
  Object.values(HoldReason).some((reason) => reasonPolicyOf(policy, reason)?.ttl !== undefined);

/** The name a step is told by. */
function stepNameOf(cls: Class): string {
  const tool = componentOf(cls);
  return (tool?.kind === "tool" ? tool.meta.name : declarationOf(cls)?.options.name) ?? cls.name;
}

/** The steps of one flow class whose effect a cancel does not undo. */
function undoneNot(node: Class): readonly Class[] {
  const declared = declarationOf(node);
  if (declared?.kind === ComponentKind.Action)
    return declared.options.effect === "read-only" || declared.options.compensateWith !== undefined
      ? []
      : [node];
  if (declared?.kind !== ComponentKind.Agent) return [];
  return (declared.options.tools ?? []).filter((tool) => {
    const component = componentOf(tool);
    return component?.kind === "tool" && component.meta.effect !== "read-only";
  });
}

/** The steps of a workflow and of the children it launches that a cancel does not undo, each once. */
function stepsWithoutUndo(workflow: Class): readonly Class[] {
  const steps = new Set<Class>();
  for (const one of withChildWorkflows([workflow])) {
    const declared = declarationOf(one);
    if (declared?.kind !== ComponentKind.Workflow) continue;
    for (const node of flowClassesOf(declared.options.flow))
      for (const step of undoneNot(node)) steps.add(step);
  }
  return [...steps];
}

/** Where a policy is declared in the application: its own, then each workflow's. */
function declaredOf(options: ApplicationOptions): readonly Declared[] {
  const workflows = withChildWorkflows(options.workflows).filter(
    (one) => declarationOf(one)?.kind === ComponentKind.Workflow,
  );
  const found: Declared[] =
    options.holdPolicy === undefined
      ? []
      : [{ owner: options.name, policy: options.holdPolicy, workflows }];
  for (const workflow of workflows) {
    const declared = declarationOf(workflow);
    const policy =
      declared?.kind === ComponentKind.Workflow ? declared.options.holdPolicy : undefined;
    if (policy !== undefined)
      found.push({ owner: declared?.options.name ?? workflow.name, policy, workflows: [workflow] });
  }
  return found;
}

/** The problems of one declared policy. */
function problemsOf(declared: Declared, listed: ReadonlySet<Class>): RuleViolation[] {
  const { owner, policy } = declared;
  const at = (code: Parameters<typeof violation>[0], problems: readonly string[]) =>
    problems.map((problem) => violation(code, `${owner}: holdPolicy.${problem}`, [owner]));
  const unreadable = reasonPolicyOf(policy, HoldReason.CheckpointUnreadable)?.ttl !== undefined;
  const found = [
    ...at("hold-policy.invalid-duration", durationProblems(policy)),
    ...at("limits.count-invalid", countProblems(policy)),
    ...at("hold-policy.invalid-channel", channelProblems(policy, listed)),
    ...at(
      "hold-policy.ttl-on-unreadable",
      unreadable
        ? [
            `${HoldReason.CheckpointUnreadable}.ttl: its undo cannot be read, so it is never cancelled on a timer — lift it once the key is back, or stop it (app.stop)`,
          ]
        : [],
    ),
  ];
  if (!hasTtl(policy)) return found;
  for (const workflow of declared.workflows) {
    const missing = stepsWithoutUndo(workflow).map(stepNameOf);
    if (missing.length > 0)
      found.push(
        violation(
          "hold-policy.ttl-without-undo",
          `${owner}: holdPolicy sets a ttl, but a cancel of ${declarationOf(workflow)?.options.name ?? workflow.name} does not undo ${missing.join(", ")} — give each action a compensateWith (a tool cannot be undone), or drop the ttl`,
          [owner, ...missing],
        ),
      );
  }
  return found;
}

/** Every `[hold-policy.*]` problem of the application, all at once. */
export function holdPolicyViolations(options: ApplicationOptions): RuleViolation[] {
  const listed = new Set(listedClassesOf(options));
  return declaredOf(options).flatMap((declared) => problemsOf(declared, listed));
}
