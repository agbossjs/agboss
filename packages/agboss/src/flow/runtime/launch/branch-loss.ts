import type { FrameSpec } from "../../context/frame.js";
import { lossBehind } from "../compensation/lost-step.js";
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
