import { ComponentKind } from "../runtime/records.js";
import { PAUSE_TIMERS_EVERY } from "../../application/pause-timers.js";
import { isRemindBefore } from "../../channels/channel-rules.js";
import { pauseTargetOf, type PauseTargetOptions } from "../../channels/pause-targets.js";
import type { Class } from "../../components/injection.js";
import { componentOf } from "../../components/metadata.js";
import { violation, type RuleViolation } from "../../graph/rule-error.js";
import type { AnalysisContext } from "./rules/context.js";

/**
 * The warning `[pause.remind-before-below-tick]` (#1099): a target's `remindBefore` shorter than the
 * pause timers' tick (`PAUSE_TIMERS_EVERY`, 5 s) — the reminder's window `[deadline − remindBefore,
 * deadline)` is then shorter than the look's period, so a tick can fall on none of it and the
 * reminder is skipped without a trace. A warning, an error under `language: { warnings: error }`.
 */

const belowTickMessage = (target: string, remindBefore: number): string =>
  `${target}: remindBefore (${String(remindBefore)} ms) is shorter than the pause timers' tick (${String(PAUSE_TIMERS_EVERY)} ms) — its reminder can be skipped; use at least ${String(PAUSE_TIMERS_EVERY)} ms`;

/** A class that is no pause target: what a tool with no approval is asked about. */
class NoTarget {
  readonly noTarget = 0;
}

/** The tools of the agents of the workflow, each class once. */
function toolsOf(context: AnalysisContext): readonly Class[] {
  const tools = new Set<Class>();
  for (const { declaration } of context.graph.nodes.values())
    if (declaration.kind === ComponentKind.Agent)
      declaration.options.tools?.forEach((tool) => tools.add(tool));
  return [...tools];
}

/** The targets of the workflow's external-task steps and of its tools' approvals, each once. */
function targetsOf(context: AnalysisContext): readonly PauseTargetOptions[] {
  const found = new Map<string, PauseTargetOptions>();
  const add = (options: PauseTargetOptions | undefined): void => {
    if (options !== undefined) found.set(options.name, options);
  };
  for (const node of context.graph.nodes.values())
    if (node.kind === ComponentKind.ExternalTask) add(pauseTargetOf(node.component)?.options);
  for (const tool of toolsOf(context)) {
    const component = componentOf(tool);
    const approval = component?.kind === "tool" ? component.meta.approval : undefined;
    add(pauseTargetOf(approval ?? NoTarget)?.options);
  }
  return [...found.values()];
}

/** `[pause.remind-before-below-tick]` over the targets a workflow's pauses use. */
export const remindBeforeWarnings = (context: AnalysisContext): readonly RuleViolation[] =>
  targetsOf(context).flatMap(({ name, remindBefore }) =>
    typeof remindBefore === "number" &&
    isRemindBefore(remindBefore) &&
    remindBefore < PAUSE_TIMERS_EVERY
      ? [violation("pause.remind-before-below-tick", belowTickMessage(name, remindBefore), [name])]
      : [],
  );
