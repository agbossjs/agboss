import type { BuiltApp } from "../app/create-app.js";
import { keyTextRuleOf } from "../core/errors.js";
import { DEFAULT_TENANT_ID } from "../flow/context/tenant-context.js";
import type { RootExecutionQueueRepository } from "../infrastructure/root-execution-queue.repository.js";

/** Who asks for a thread: whose queued roots may tell its workflow. */
interface ThreadCaller {
  readonly ownerId?: string | undefined;
  readonly anyOwner?: boolean | undefined;
}

/** The workflow of a tenant's thread — not there yet, of the caller's root that waits for it. */
export type OfThread = (
  thread: string,
  tenantId?: string,
  caller?: ThreadCaller,
) => Promise<BuiltApp>;

/** Which workflow a tenant's thread and a tenant's pause belong to: the first for what no workflow knows. */
export function routesOf(
  workflows: readonly BuiltApp[],
  first: BuiltApp,
  rootQueue: Pick<RootExecutionQueueRepository, "findOpenByThread">,
): {
  readonly ofThread: OfThread;
  readonly ofPause: (pauseId: string, tenantId?: string) => Promise<BuiltApp>;
} {
  /**
   * The workflow whose queued root of the caller waits on a thread that is not there yet (#1609): its `app.enqueue` was refused,
   * or died, between the row and the thread. Only a route: the workflow checks the caller and the thread itself.
   */
  const ofQueuedRoot = async (
    { tenantId, threadId }: { readonly tenantId: string; readonly threadId: string },
    { ownerId, anyOwner }: ThreadCaller,
  ): Promise<BuiltApp | undefined> => {
    // refused by the workflow: a caller key that is no key's text names no row
    if (ownerId !== undefined && keyTextRuleOf(ownerId) !== undefined) return undefined;
    const roots = { tenantId, threadId, ownerId, ...(anyOwner === true ? { anyOwner } : {}) };
    for (const workflow of workflows) {
      const open = await rootQueue.findOpenByThread({
        ...roots,
        workflow: workflow.deps.config.name,
      });
      if (open.length > 0) return workflow;
    }
    return undefined;
  };
  /** The workflow a tenant's thread belongs to; an unknown thread goes to the first, which rejects it. */
  const ofThread: OfThread = async (thread, tenantId = DEFAULT_TENANT_ID, caller) => {
    // refused by the workflow, whichever it is: no store is asked under a tenant or a thread that is no key's text
    if ([tenantId, thread].some((id) => keyTextRuleOf(id) !== undefined)) return first;
    for (const workflow of workflows) {
      const { turns, config } = workflow.deps;
      if (await turns.hasThread(config.name, tenantId, thread)) return workflow;
    }
    if (caller === undefined || workflows.length === 1) return first;
    return (await ofQueuedRoot({ tenantId, threadId: thread }, caller)) ?? first;
  };
  /** The workflow a tenant's pause waits in (a child's: its root's); an unknown one goes to the first. */
  const ofPause = async (pauseId: string, tenantId = DEFAULT_TENANT_ID): Promise<BuiltApp> => {
    if (keyTextRuleOf(tenantId) !== undefined) return first;
    const pause = await first.deps.pause?.pauses.findByTenantIdAndPauseId(tenantId, pauseId);
    // a pause inside a child workflow (#263) is resumed by its root's workflow: the thread's
    if (pause !== undefined && pause.executionId !== pause.rootExecutionId)
      return ofThread(pause.threadId, tenantId);
    return workflows.find((workflow) => workflow.deps.config.name === pause?.workflow) ?? first;
  };
  return { ofThread, ofPause };
}
