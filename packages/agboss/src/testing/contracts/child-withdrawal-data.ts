import { expect } from "vitest";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import type {
  ChildExecutionQueueRepository,
  WithdrawalLease,
} from "../../infrastructure/child-execution-queue.repository.js";
import type { ExecutionLease } from "../../infrastructure/execution-lease-contract.js";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { leaseOf } from "./fenced-effect-data.js";
import { queuedChild } from "./queued-child.js";

/** What the cases of a child's withdrawal under its parent's lease (#1897) do with the stores. */

/** One instance's child queue and the lease store of the same database. */
export interface ChildWithdrawalTarget {
  /** The store under test. */
  readonly childQueue: ChildExecutionQueueRepository;
  /** The lease store of the same database: the cases take and release leases in it. */
  readonly leases: ExecutionLeaseRepository;
}

const TENANT = "default";
export const ROOT = "execution-1";
const { Queued } = ExecutionRecordStatus;

export const saved = (
  { childQueue }: ChildWithdrawalTarget,
  executionId = "child-1",
): Promise<boolean> =>
  childQueue.saveIfAbsent(
    queuedChild(executionId, {
      tenantId: TENANT,
      rootExecutionId: ROOT,
      parentExecutionId: ROOT,
      depth: 2,
    }),
  );

export const under = ({ rootExecutionId, token }: ExecutionLease): WithdrawalLease => ({
  leaseExecutionId: rootExecutionId,
  token,
});

export const withdrawn = (
  { childQueue }: ChildWithdrawalTarget,
  lease?: WithdrawalLease,
  executionId = "child-1",
): Promise<boolean> =>
  childQueue.withdrawByTenantIdAndExecutionIdIfQueued(TENANT, executionId, lease);

export const statusOf = async (
  { childQueue }: ChildWithdrawalTarget,
  executionId = "child-1",
): Promise<ExecutionRecordStatus | undefined> =>
  (await childQueue.findByTenantIdAndExecutionId(TENANT, executionId))?.status;

export const ROUNDS = 12;

/** The former holder withdraws as the tree changes hands; whether the new holder found the child queued, and what is left of it. */
export async function raced(
  first: ChildWithdrawalTarget,
  second: ChildWithdrawalTarget,
  round: number,
): Promise<{ readonly isSeen: boolean; readonly isLeft: boolean; readonly isWithdrawn: boolean }> {
  const child = `child-${String(round)}`;
  const root = `execution-${String(round)}`;
  await saved(first, child);
  const lease = await leaseOf(first, root);
  const takeOver = async (): Promise<boolean> => {
    await second.leases.release(lease);
    await leaseOf(second, root);
    return (await statusOf(second, child)) === Queued;
  };
  const withdraw = (): Promise<boolean> =>
    withdrawn(first, under(lease), child).catch((error: unknown) => {
      expect(error).toBeInstanceOf(ExecutionError.Fenced);
      return false;
    });
  // both orders of the two calls
  const [isSeen, isWithdrawn] =
    round % 2 === 0
      ? await Promise.all([takeOver(), withdraw()])
      : await Promise.all([withdraw(), takeOver()]).then(([done, seen]) => [seen, done] as const);
  return { isSeen, isWithdrawn, isLeft: (await statusOf(second, child)) === Queued };
}
