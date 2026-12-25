import type { PauseRecord } from "../infrastructure/pause-record.js";
import { mayContinue } from "./resume-gate.js";
import type { AnswerParts } from "./resume.js";

/**
 * Whether this build may continue the tree of a pause its channel's poll is about to ask after (#1492, ADR-0043): the
 * resume gate's decision without its stamp, over the tree's resting run — so an older or incompatible instance of a rolling
 * deployment never polls a channel for a pause it could not continue, and the build that can does. A tree that does not rest
 * yet (its first pass still moves it) has nothing to compare: the poll goes on, as an answer would be recorded.
 */
export const pollGateOf =
  (
    parts: Pick<AnswerParts, "paused" | "ownBuild" | "current" | "policy" | "rootWorkflow">,
  ): ((pause: PauseRecord) => Promise<boolean>) =>
  async (pause) => {
    const { tenantId, threadId, rootExecutionId: runId } = pause;
    const stored = await parts.paused.find({ tenantId, threadId }, { runId, isAtRest: true });
    if (stored?.run.runId !== pause.rootExecutionId) return true;
    return mayContinue(parts.ownBuild, {
      tenantId: pause.tenantId,
      rootExecutionId: pause.rootExecutionId,
      threadId: pause.threadId,
      paused: { workflowVersion: stored.workflowVersion, configHash: stored.configHash },
      current: parts.current,
      policy: parts.policy,
      rootWorkflow: parts.rootWorkflow,
      point: () => Promise.resolve({ workflow: pause.workflow, node: pause.nodeId }),
    });
  };
