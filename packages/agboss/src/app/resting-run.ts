import type { PauseRecord } from "../infrastructure/paused-execution.repository.js";
import type { AgentExecutionOutput } from "../run/types.js";
import { unsealErrorOf } from "./hold-reason.js";
import type { ThreadKey } from "./live-runs.js";
import type { PausedExecution } from "./paused-runs.js";
import { decideResume } from "./resume-gate.js";
import type { AnswerParts } from "./resume.js";

/** What finding a pause's resting run, and judging this build on it, needs. */
type RestingRunParts = Pick<
  AnswerParts,
  "paused" | "ownBuild" | "current" | "policy" | "rootWorkflow" | "pins"
>;

/**
 * The execution whose record says `running` though its checkpoint waits at a pause and the store keeps no paused run of it (#1925):
 * its first pass is about to rest, or a resume died before its answer. `undefined` when it moves, or no key opens its
 * checkpoint: the build is judged under the lease then.
 */
async function waitingRunOf(
  parts: RestingRunParts,
  thread: ThreadKey,
  runId: string,
): Promise<PausedExecution | undefined> {
  try {
    const stored = await parts.paused.find(thread, { runId });
    return stored?.run.runId === runId ? stored : undefined;
  } catch (error) {
    if (unsealErrorOf(error) !== undefined) return undefined;
    throw error;
  }
}

/** The tree's run as it rests, its versions checked against the app's; `undefined` while it moves. */
export async function restingRunOf(
  parts: RestingRunParts,
  pause: PauseRecord,
): Promise<AgentExecutionOutput | undefined> {
  const { tenantId, threadId, rootExecutionId: runId } = pause;
  const thread = { tenantId, threadId };
  const found = await parts.paused.find(thread, { runId, isAtRest: true });
  const resting = found?.run.runId === runId ? found : undefined;
  const stored = resting ?? (await waitingRunOf(parts, thread, runId));
  if (stored === undefined) return undefined;
  const { workflowVersion, configHash } = stored;
  const request = {
    ...{ tenantId, threadId, rootExecutionId: runId },
    paused: { workflowVersion, configHash },
    current: parts.current,
    policy: parts.policy,
    rootWorkflow: parts.rootWorkflow,
    point: () => Promise.resolve({ workflow: pause.workflow, node: pause.nodeId }),
  };
  // one pinned to another build or profile (#1665) is judged by its own build when that moves it;
  // only checked (#1614): the answer may still be refused, and another build may hold the tree, so this one is written on it under the lease
  const isHere = (await parts.pins?.movesHere({ tenantId, rootExecutionId: runId })) ?? true;
  if (isHere) await decideResume(parts.ownBuild, request, { stamps: false });
  return resting?.run;
}
