import { storedStartLine } from "../pii/final-output-mask.js";
import { checkThreadOwner } from "../run/thread.js";
import { executionVersions } from "../run/versions.js";
import type { NewTurn, Turn } from "../turns/index.js";
import { usd } from "../units/index.js";
import type { AppDeps } from "./app-deps.js";

/**
 * The `queued` record of a root accepted into the durable queue (#1614): written once by whoever of the ingress and the
 * worker that claimed the row comes first (`appendIfRunAbsent`), so both build it the same way, from the same inputs.
 */
export async function queuedTurnOf(
  deps: AppDeps,
  root: {
    readonly executionId: string;
    readonly threadId: string;
    readonly tenantId: string;
    readonly start: string;
    /** The start's validated input. */
    readonly input: unknown;
  },
): Promise<NewTurn> {
  return {
    runId: root.executionId,
    threadId: root.threadId,
    tenantId: root.tenantId,
    workflow: deps.config.name,
    task: await storedStartLine(deps, root.start, root.input),
    replayOf: null,
    ...executionVersions(deps),
    replyWith: "",
    status: "queued",
    stopReason: "",
    route: [],
    steps: [],
    costUsd: usd(0),
  };
}

/**
 * The thread and the `queued` record of a root the queue holds (#1614), as the ingress and the worker that claimed its row both
 * ensure them: the thread created for the root's tree, never adopted from another owner (`ExecutionError.ThreadOwnerMismatch`),
 * then the record once by `(tenantId, runId)`. Both writes refuse a tree an erasure finished (`ExecutionError.Erased`, checked
 * in each write's own transaction): a late writer never brings back the thread or the record of an erased root.
 */
export async function ensuredQueuedRecord(
  deps: AppDeps,
  root: Parameters<typeof queuedTurnOf>[1] & { readonly ownerId: string | undefined },
): Promise<Turn> {
  const { tenantId, threadId, ownerId, executionId } = root;
  const workflow = deps.config.name;
  await deps.turns.createThread({
    workflow,
    tenantId,
    threadId,
    ownerId,
    rootExecutionId: executionId,
  });
  await checkThreadOwner(deps.turns, workflow, { tenantId, threadId, ownerId });
  return (await deps.turns.appendIfRunAbsent(await queuedTurnOf(deps, root))).turn;
}
