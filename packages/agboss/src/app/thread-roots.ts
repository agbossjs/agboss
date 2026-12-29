import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import type { ExecutionRecordRepository } from "../infrastructure/execution-record-contract.js";
import type { Turn } from "../turns/index.js";
import type { AppDeps } from "./app-deps.js";
import type { ThreadKey } from "./live-runs.js";

/**
 * The roots of a thread as its controls look for them (#1609): any number of roots may wait or have ended after the one that
 * runs, so no count of last records is sure to hold it. A thread's records are read until there are no more.
 */

/** How many records the first read asks for: all of most threads'. */
const FIRST_PAGE = 100;

/** A root's record: one that names its run. */
export type RootRecord = Turn & { readonly runId: string };

type Records = Pick<ExecutionRecordRepository, "lastTurns">;

/**
 * Every record of the thread, oldest first. Each read starts from the newest again and asks for twice as many, so a record
 * appended or pruned between two reads never hides another one, as it could from a cursor.
 */
async function recordsOf(
  records: Records,
  { tenantId, threadId }: ThreadKey,
): Promise<readonly Turn[]> {
  for (let page = FIRST_PAGE; ; page *= 2) {
    const read = await records.lastTurns(tenantId, threadId, page);
    if (read.length < page) return read;
  }
}

/** A record's status is text: it may be compared with these. */
const LIVE: readonly string[] = [ExecutionRecordStatus.Running, ExecutionRecordStatus.Paused];
const OPEN: readonly string[] = [ExecutionRecordStatus.Queued, ...LIVE];

const isRoot = (record: Turn): record is RootRecord => record.runId !== null;

/** Whether the root runs or rests: it began, and it is not over. */
export const isLiveRoot = (record: Turn): record is RootRecord =>
  isRoot(record) && LIVE.includes(record.status);

/** Whether the root is not over: it runs, rests, or waits in the queue. */
export const isOpenRoot = (record: Turn): record is RootRecord =>
  isRoot(record) && OPEN.includes(record.status);

/** Every record the workflow has on the thread, oldest first. */
export async function ownRecordsOf(
  { turns, config }: Pick<AppDeps, "turns" | "config">,
  thread: ThreadKey,
): Promise<readonly Turn[]> {
  const records = await recordsOf(turns, thread);
  return records.filter((record) => record.workflow === config.name);
}

/** The workflow's roots on the thread that run or rest, oldest first. */
export const liveRootsOf = async (
  deps: Pick<AppDeps, "turns" | "config">,
  thread: ThreadKey,
): Promise<readonly RootRecord[]> => (await ownRecordsOf(deps, thread)).filter(isLiveRoot);

/** The roots of the thread that are not over, of any workflow, oldest first. */
export const openRootsOf = async (
  records: Records,
  thread: ThreadKey,
): Promise<readonly RootRecord[]> => (await recordsOf(records, thread)).filter(isOpenRoot);
