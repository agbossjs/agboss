import { inTenant } from "../flow/context/tenant-scope.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import { storedStartLine } from "../pii/final-output-mask.js";
import { checkThreadAccess } from "../run/thread.js";
import { executionVersions } from "../run/versions.js";
import type { NewTurn, Turn } from "../turns/index.js";
import { usd } from "../units/index.js";
import type { AppDeps } from "./app-deps.js";
import { isUndecodable, openedQueuedPayload } from "./root-queue-payload.js";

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
    task: await inTenant(root.tenantId, () => storedStartLine(deps, root.start, root.input)),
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

/** The input of a queued row's start, for the task line of a record its ingress never wrote; empty when the payload cannot be read. */
export async function queuedInputOf(deps: AppDeps, row: QueuedRootExecution): Promise<unknown> {
  try {
    const opened =
      row.payload === null
        ? undefined
        : await openedQueuedPayload(deps.steering.seal, row, row.payload, deps.steering.codec);
    return opened?.input ?? {};
  } catch (error) {
    // a codec this build has no decoder for: only the task line of the record needs the input
    if (isUndecodable(error)) return {};
    throw error;
  }
}

/** What names a root's thread: its tree, its owner. */
type RootThread = Pick<
  Parameters<typeof queuedTurnOf>[1],
  "executionId" | "threadId" | "tenantId"
> & {
  readonly ownerId?: string | undefined;
};

/**
 * The thread of a queued root, there and its owner's: created for the root's tree, or the one that exists — never adopted from
 * another owner (`ExecutionError.ThreadOwnerMismatch`) or another workflow of the tenant (`ExecutionError.UnknownThread`, as
 * `execute` refuses it: no word of whose it is), never brought back for a tree an erasure finished
 * (`ExecutionError.Erased`, checked in the write's own transaction).
 */
export async function ensuredThread(deps: AppDeps, root: RootThread): Promise<void> {
  const { tenantId, threadId, ownerId, executionId } = root;
  const workflow = deps.config.name;
  await deps.turns.createThread({
    workflow,
    tenantId,
    threadId,
    ownerId,
    rootExecutionId: executionId,
  });
  await checkThreadAccess(deps.turns, workflow, { tenantId, threadId, ownerId });
}

/**
 * The thread and the `queued` record of a root the queue holds (#1614), as the worker that claimed its row ensures them: the
 * thread (`ensuredThread`), then the record once by `(tenantId, runId)`, refused for an erased tree as the thread is.
 */
export async function ensuredQueuedRecord(
  deps: AppDeps,
  root: Parameters<typeof queuedTurnOf>[1] & { readonly ownerId: string | undefined },
): Promise<Turn> {
  await ensuredThread(deps, root);
  return (await deps.turns.appendIfRunAbsent(await queuedTurnOf(deps, root))).turn;
}
