import { checkedCallerId } from "../flow/context/context-values.js";
import { DEFAULT_TENANT_ID } from "../flow/context/tenant-context.js";
import { treeRead } from "../flow/context/context-values.js";
import { invalidDto } from "../dto/errors.js";
import type { ExecutionStreamView } from "../infrastructure/execution-stream.repository.js";
import { refuseUnknownFields } from "../app/query-fields.js";
import type { AnyTenantApp } from "../app/types.js";
import type { WatchExecutionOptions } from "../app/watch-types.js";
import { watchedExecution, type WatchedIdentity } from "../app/watch-execution.js";
import type { InstanceSurface } from "./compose-app.js";

/** The options `app.watchExecution` knows: a field outside them is a typo, never ignored. */
const WATCH_FIELDS: ReadonlySet<string> = new Set([
  "tenantId",
  "ownerId",
  "afterSequence",
  "view",
  "follow",
  "signal",
]);

/** What is wrong with the options, as `validation.dto-invalid` naming the field — never its value. */
function checkedWatchOptions(options: WatchExecutionOptions): void {
  const dto = "WatchExecutionOptions";
  const views: readonly ExecutionStreamView[] = ["client", "operator"];
  refuseUnknownFields(dto, options, WATCH_FIELDS);
  const issue = (path: string, reason: string) => invalidDto({ dto, issues: [{ path, reason }] });
  const { afterSequence, view, follow } = options;
  if (afterSequence !== undefined && !(Number.isSafeInteger(afterSequence) && afterSequence >= 0))
    throw issue("afterSequence", "a cursor is a whole number of 0 or more");
  if (view !== undefined && !views.includes(view))
    throw issue("view", `a view is one of ${views.join(", ")}`);
  if (follow !== undefined && typeof follow !== "boolean")
    throw issue("follow", "follow is true or false");
  checkedCallerId(dto, "ownerId", options.ownerId);
}

/**
 * `app.watchExecution(rootExecutionId, options?)` (#1613): the tree's stream from `afterSequence`, read from the stream
 * store, so on any instance. Who the execution belongs to is read from the execution records: the root's record and
 * its thread's owner (`ExecutionError.ThreadOwnerMismatch` for a `"client"` view that is not the owner's).
 */
export const watchExecutionOf = ({
  executionStreams: streams,
  records,
  clock,
}: Pick<
  InstanceSurface,
  "executionStreams" | "records" | "clock"
>): AnyTenantApp["watchExecution"] =>
  async function* watchExecution(rootExecutionId, options = {}) {
    checkedWatchOptions(options);
    const tree = { tenantId: options.tenantId ?? DEFAULT_TENANT_ID, rootExecutionId };
    const checked = await treeRead(tree, () => Promise.resolve(tree));
    const identityOf = async (): Promise<WatchedIdentity | undefined> => {
      const turn = await records.findByTenantIdAndRunId(checked.tenantId, checked.rootExecutionId);
      if (turn === undefined) return undefined;
      const thread = await records.threadOwner(turn.workflow, checked.tenantId, turn.threadId);
      return thread?.owner === undefined ? {} : { ownerId: thread.owner };
    };
    yield* watchedExecution(
      { streams, clock, identityOf },
      {
        tree: checked,
        ownerId: options.ownerId,
        afterSequence: options.afterSequence ?? 0,
        view: options.view ?? "operator",
        isFollowing: options.follow !== false,
        signal: options.signal,
      },
    );
  };
