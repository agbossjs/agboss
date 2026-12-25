import type { ExecutionLease } from "../infrastructure/execution-lease.repository.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { LeaseTake, LeaseTaking } from "./execution-leases.js";
import { GivenUpWhy } from "./lease-abandon.js";
import type { ReadingNote } from "./takeover-reading.js";

/** What a take has of a holder that was lost before it. */
export interface NotedLoss {
  /** For a take that reads the tree next (`LeaseTake.isReading`). */
  readonly reading?: ReadingNote | undefined;
}

/** The loss told to the take that found it, else to the instance's own part. */
const tellLoss = (
  taking: LeaseTaking,
  tree: ExecutionTree,
  take: LeaseTake,
  isUnreadable: boolean,
): Promise<void> => take.onLost?.(isUnreadable) ?? taking.onLost(tree, isUnreadable);

/**
 * What a take does about a holder that was lost before it, before the lease is used: what that holder had under way is written down (#1850).
 * That reads the tree, and a process may die of it, so the note that the tree is read comes first (#1878); once too many died so, the loss
 * is written down without another look at the tree. The loss is told to one take only: when it cannot be written down the lease is not given
 * back but runs out, and the next take is told again. This process lives, and says so: its take is no death to count.
 * `undefined`: there is no lease to use.
 */
export async function lossNoted(
  taking: LeaseTaking,
  tree: ExecutionTree,
  lease: ExecutionLease,
  take: LeaseTake,
): Promise<NotedLoss | undefined> {
  if (lease.takenOverFrom === undefined) return {};
  const lives = async (): Promise<void> => {
    const root = { ...tree, rootExecutionId: take.rootExecutionId ?? tree.rootExecutionId };
    const own = { tree: root, executionId: tree.rootExecutionId, token: lease.token };
    await taking.keepGivenUp?.(own, GivenUpWhy.Unreached);
  };
  let reading: ReadingNote | undefined;
  try {
    reading = await taking.noteReading?.(lease, take);
  } catch (error) {
    await lives();
    throw error;
  }
  try {
    await tellLoss(taking, tree, take, reading?.isAtLimit === true);
    if (take.isReading === true) return { reading };
    await reading?.read();
    return {};
  } catch {
    await reading?.read().catch(() => undefined);
    await lives();
    return undefined;
  }
}
