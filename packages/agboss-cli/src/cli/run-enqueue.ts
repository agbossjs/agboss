import { ExecutionRole, type AnyTenantApp, type ExecutionRecordStatus } from "@agboss/core";
import type { ApplicationStart } from "@agboss/core/internal";
import { flagOption, textOption, type CommandContext } from "./context.js";
import { usageError } from "./errors.js";
import { mapRunError, type RunExecutionContextOptions } from "./run-context.js";

/**
 * `agboss run --enqueue` (#1614, ADR-0045): the run is queued for a worker and the command answers at once — it runs no
 * step, asks no model and never prompts. The instance that queues it has the role `ingress`: it registers the build
 * (so a worker's build gate sees where the root came from) and takes no lease.
 */

/** The role the instance of `agboss run --enqueue` runs with. */
export const ENQUEUE_ROLE = ExecutionRole.Ingress;

/** Whether the call asked to queue the run. */
export const isEnqueue = (context: CommandContext): boolean =>
  flagOption(context.values, "enqueue");

/** `--enqueue` queues a new run: it cannot resume a pause (`--pause`), which is answered with `app.resume`. */
export function assertEnqueueStarts(context: CommandContext): void {
  if (isEnqueue(context) && textOption(context.values, "pause") !== undefined)
    throw usageError(
      "run",
      "usage.option-value",
      "--enqueue queues a new run: it cannot be given with --pause (a pause is answered with agboss run --pause)",
    );
}

/** The `--json` result of a queued run, and what its line says. */
export interface QueuedRun {
  readonly start: string;
  readonly executionId: string;
  readonly threadId: string;
  readonly tenantId: string;
  readonly status: ExecutionRecordStatus;
  readonly deduplicated: boolean;
}

/** Queues the start with its checked input; the run's ids. A refused call is a usage or runtime error as `agboss run`'s. */
export async function enqueueStart(
  context: CommandContext,
  app: AnyTenantApp,
  start: ApplicationStart,
  input: unknown,
  runCtx: RunExecutionContextOptions,
): Promise<QueuedRun> {
  const thread = textOption(context.values, "thread");
  const options = {
    ...(thread === undefined ? {} : { threadId: thread }),
    ...(runCtx.ownerId === undefined ? {} : { ownerId: runCtx.ownerId }),
    ...(runCtx.tenant === undefined ? {} : { tenant: runCtx.tenant }),
    ...(runCtx.execution === undefined ? {} : { execution: runCtx.execution }),
  };
  // the generated `ExecutionInputOf<Start>` is not known here: the app checks the input at run time, as `execute` does
  const queued = await app
    .enqueue(start.component, input as never, ...([options] as [never]))
    .catch((error: unknown) => {
      throw mapRunError(error, false);
    });
  const { executionId, threadId, tenantId, status, deduplicated } = queued;
  context.say(`queued: execution ${executionId} on thread ${threadId} (${status})`);
  return { start: start.name, executionId, threadId, tenantId, status, deduplicated };
}
