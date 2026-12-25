import type { FrameSpec } from "../../context/frame.js";
import { lossBehind } from "../compensation/lost-step.js";
import { keptUnknownCallsOf, routedUnknownOf } from "../unknown-calls.js";
import { risenFromStep } from "../visit-failure.js";
import { passThroughRefused } from "./branch-end.js";
import type { BranchRun } from "./branch-runner.js";

/**
 * A branch whose failure its launch must not take: refused by the runtime, or cut off with its instance before and failed in
 * its run after that, so that nobody knows what the first one did (#1850).
 */
export async function passThroughUnsettled(
  run: BranchRun,
  error: unknown,
  frame: FrameSpec | undefined,
): Promise<void> {
  passThroughRefused(run.live, error);
  // given up by a sibling's failure: the tree's end tells of it
  if (frame === undefined || run.live.controller.signal.aborted) return;
  const { node, config, deps, owner, ticket } = run;
  const branch = { launchId: owner.ticket.launchId, index: ticket.index };
  const site = { node, frame, parts: deps.compensation, signal: config?.signal, branch };
  const loss = await lossBehind(site, error);
  if (loss !== undefined) throw risenFromStep(frame, error, loss);
}

/**
 * What a branch failed with (#1843): a call of unknown outcome is a failure of it only where its own `.onError(E, skip())`
 * or its launch's `.onError(E, …)` names exactly that error. Else it holds the tree, whatever became of its siblings, and
 * the held tree names the call.
 */
export async function failureWithCallsKept(
  { deps, owner, ticket }: BranchRun,
  thrown: unknown,
  frame: FrameSpec | undefined,
): Promise<unknown> {
  const error = routedUnknownOf({ errors: owner.launch.joinErrors, skip: ticket.skip }, thrown);
  if (error !== undefined || frame === undefined) return error ?? thrown;
  await keptUnknownCallsOf(deps.compensation, frame, thrown);
  return thrown;
}
