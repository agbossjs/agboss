import { currentFrame } from "../flow/context/frame.js";
import { isApprovalPause, type PauseRecord } from "../infrastructure/pause-record.js";
import type { DryRunScope } from "./dry-run-scope.js";

/**
 * What a dry run does where a pause would ask its channel (#1620, ADR-0046): no channel is called.
 * The pause is listed as one the run `wouldPause`; the run's `pausePolicy` then decides — `"pause-ephemeral"`
 * (the default): the pause waits in memory and the run ends `Paused`, with its report; `"auto-approve"`:
 * a `@ToolApproval` is answered `{ approved: true }` at once, an `@ExternalTask` still waits (nothing
 * could invent its answer); `{ answers }`: a pause whose target has a scripted answer takes it.
 */
export function dryRunSent(
  run: DryRunScope,
  channel: { readonly name: string } | undefined,
  pause: PauseRecord,
): { readonly decision: unknown } | Record<string, never> {
  const { pausePolicy } = run.options;
  const step = currentFrame()?.step;
  const answer = answerOf(pausePolicy, pause);
  if (step !== undefined)
    run.recordPause({
      step,
      target: pause.target,
      ...(channel === undefined ? {} : { channel: channel.name }),
      autoApproved: answer !== undefined && pausePolicy === "auto-approve",
    });
  return answer === undefined ? {} : { decision: answer.value };
}

function answerOf(
  policy: DryRunScope["options"]["pausePolicy"],
  pause: PauseRecord,
): { readonly value: unknown } | undefined {
  if (policy === "auto-approve")
    return isApprovalPause(pause) ? { value: { approved: true } } : undefined;
  if (typeof policy === "object" && Object.hasOwn(policy.answers, pause.target))
    return { value: policy.answers[pause.target] };
  return undefined;
}
