import type { ResolvedAskMissingInput } from "../application/hold-policy-ask.js";
import { HoldMissingInputTask } from "../channels/hold-targets.js";
import type { PermitAnswer } from "../channels/pause-contexts.js";
import type { CodeBound } from "../infrastructure/code-timeout.js";
import type { Milliseconds } from "../units/index.js";
import type { PauseTarget } from "../flow/runtime/pause-channel.js";
import type { WorkflowServices } from "../workflow.js";
import type { WorkflowMeta } from "./meta-types.js";
import { boundHookOf } from "./pause-code.js";

/** The bound of a workflow's own code: its `defaults.actions.timeout` on the application's clock. */
export const codeBoundOf = (bundle: WorkflowMeta, services: WorkflowServices): CodeBound => ({
  timeout: bundle.defaults.actions?.timeout as Milliseconds | undefined,
  clock: services.clock,
});

/**
 * The built-in target of the ask (#1571) with the hold policy's own `permitAnswer`, its class having none: called as a target's
 * hook is, so what is no function in a JavaScript policy refuses every answer and never lets one through.
 */
export function permittedAsk(
  target: PauseTarget,
  ask: ResolvedAskMissingInput | undefined,
  bound: CodeBound,
): PauseTarget {
  if (target.cls !== HoldMissingInputTask || ask?.permitAnswer === undefined) return target;
  const { permitAnswer } = ask;
  const hook = (ctx: never): unknown => permitAnswer(ctx);
  return {
    ...target,
    permitAnswer: boundHookOf(target.cls, undefined, hook, bound) as PermitAnswer | undefined,
  };
}
