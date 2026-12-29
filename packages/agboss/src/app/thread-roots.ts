import type { ExecutionRecordRepository } from "../infrastructure/execution-record-contract.js";
import type { OpenRoot } from "../turns/index.js";
import type { AppDeps } from "./app-deps.js";
import type { ThreadKey } from "./live-runs.js";

/**
 * The roots of a thread as its controls look for them (#1609): those that are not over, wherever they are among the thread's
 * records. The store selects them by their status and reads no text, so neither a long history nor an ended record that is
 * not readable any more stands between an operator and a live root.
 */

/** Whether the root runs or rests: it began, and it is not over. */
export const isLiveRoot = ({ status }: Pick<OpenRoot, "status">): boolean => status !== "queued";

/** The roots of the thread that are not over, of any workflow, oldest first. */
export const openRootsOf = (
  records: Pick<ExecutionRecordRepository, "findOpenRootsByThread">,
  { tenantId, threadId }: ThreadKey,
): Promise<readonly OpenRoot[]> => records.findOpenRootsByThread(tenantId, threadId);

/** The workflow's own roots on the thread that are not over, oldest first. */
export const ownOpenRootsOf = async (
  { turns, config }: Pick<AppDeps, "turns" | "config">,
  thread: ThreadKey,
): Promise<readonly OpenRoot[]> =>
  (await openRootsOf(turns, thread)).filter(({ workflow }) => workflow === config.name);

/** The workflow's roots on the thread that run or rest, oldest first. */
export const liveRootsOf = async (
  deps: Pick<AppDeps, "turns" | "config">,
  thread: ThreadKey,
): Promise<readonly OpenRoot[]> => (await ownOpenRootsOf(deps, thread)).filter(isLiveRoot);
