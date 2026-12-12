import { SteerOutcome } from "../../core/observability.js";
import { currentFrame } from "../../flow/context/frame.js";
import { nodeEventOf } from "../../flow/observers/execution-event.js";
import type { ExecutionTree } from "../../infrastructure/execution-tree.repository.js";
import type { PendingSteer } from "../../infrastructure/execution-steer.js";
import { openedInstructionOf } from "../../app/steer-seal.js";
import { steerReported } from "../../app/steer-report.js";
import type { SteerSeam } from "./steer-seam.js";

/**
 * A claimed directive's text and its consumption (#1529): the raw instruction when the application seals and
 * its key opens the seal, else the masked text the fence row keeps — a seal no key opens (a lost or rotated
 * `piiSecret`) is a warning and the masked text, never an unverified one.
 */

/** The instruction an agent reads. */
export function instructionOf(seam: SteerSeam, tree: ExecutionTree, steer: PendingSteer): string {
  if (seam.seal === undefined || steer.sealedInstruction === undefined)
    return steer.maskedInstruction;
  const site = { ...tree, steerId: steer.steerId };
  const opened = openedInstructionOf(seam.seal, site, steer.sealedInstruction);
  if (opened !== undefined) return opened;
  seam.log.warn(
    "steer.unsealable",
    `operator directive ${steer.steerId} is sealed under a key this instance does not hold: its masked text is read`,
    { executionId: tree.rootExecutionId, tenantId: tree.tenantId },
  );
  return steer.maskedInstruction;
}

/** The first claim of a directive told: the history, the observers of the step's execution, the log. */
export async function consumedSteerReported(
  seam: SteerSeam,
  site: { readonly tree: ExecutionTree; readonly executionId: string },
  steer: PendingSteer,
  agent: string,
): Promise<void> {
  const frame = currentFrame();
  const report = {
    tenantId: site.tree.tenantId,
    rootExecutionId: site.tree.rootExecutionId,
    steerId: steer.steerId,
    outcome: SteerOutcome.Consumed,
    targetAgent: steer.targetAgent,
    consumedBy: agent,
    consumedByExecutionId: site.executionId,
  };
  if (frame === undefined) return;
  await steerReported(seam, frame.execution.observer, nodeEventOf(frame), report);
}
