import { expect } from "vitest";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import type { WithdrawalLease } from "../../infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { hours, seconds } from "../../units/index.js";
import {
  raced,
  ROOT,
  ROUNDS,
  saved,
  statusOf,
  under,
  withdrawn,
  type ChildWithdrawalTarget,
} from "./child-withdrawal-data.js";
import { registerContract, type ContractCase } from "./define.js";
import { leaseOf, rejectionOf } from "./fenced-effect-data.js";
import type { ContractTarget } from "./instance-context.js";

/**
 * What the child queue reads of the leases (#1897): a parent that gives its child up names the lease it holds, and the store checks it
 * in the withdrawal's own transaction. A parent that froze after its last look at the lease, and whose tree another instance took
 * over, must not take away the child that instance waits for.
 */

export type { ChildWithdrawalTarget };

type Case = ContractCase<ChildWithdrawalTarget>;

/** The withdrawal under `lease` is refused as a lost lease, and the child still waits. */
async function refused(stores: ChildWithdrawalTarget, lease: WithdrawalLease): Promise<unknown> {
  const refusal = await rejectionOf(withdrawn(stores, lease));
  expect(refusal).toBeInstanceOf(ExecutionError.Fenced);
  expect(await statusOf(stores)).toBe(ExecutionRecordStatus.Queued);
  return refusal;
}

const HELD_CASES: readonly Case[] = [
  {
    name: "#1897: the holder of the lease withdraws its queued child once",
    run: async ({ first, second }) => {
      await saved(first);
      const lease = under(await leaseOf(first));

      expect(await withdrawn(first, lease)).toBe(true);
      expect(await statusOf(second)).toBeUndefined();
      expect(await withdrawn(first, lease)).toBe(false);
    },
  },
  {
    name: "#1897: a holder that yielded its lease while it waits for the child still withdraws it",
    run: async ({ first }) => {
      await saved(first);
      const lease = await leaseOf(first);
      expect(await first.leases.yield(lease)).toBeDefined();

      expect(await withdrawn(first, under(lease))).toBe(true);
    },
  },
  {
    name: "#1897: a child a worker claimed is not withdrawn by the holder either: false, and it keeps running",
    run: async ({ first, second }) => {
      await saved(first);
      const lease = under(await leaseOf(first));
      expect(await second.childQueue.claimFirstByStatusQueuedOrderByDepthDesc()).toBeDefined();

      expect(await withdrawn(first, lease)).toBe(false);
      expect(await statusOf(first)).toBe(ExecutionRecordStatus.Running);
    },
  },
  {
    name: "#1897: without a lease the withdrawal asks for none",
    run: async ({ first }) => {
      await saved(first);

      expect(await withdrawn(first)).toBe(true);
    },
  },
];

const LOST_CASES: readonly Case[] = [
  {
    name: "#1897: a holder whose tree was taken over withdraws nothing: ExecutionError.Fenced, and the new holder's child waits on",
    run: async ({ clock, first, second }) => {
      await saved(first);
      const stale = await leaseOf(first, ROOT, seconds(30));
      await clock.advance(hours(1));
      const lease = await leaseOf(second);

      const refusal = await refused(first, under(stale));

      expect(refusal).toMatchObject({ token: stale.token, observedToken: lease.token });
      expect(await withdrawn(second, under(lease))).toBe(true);
    },
  },
  {
    name: "#1897: a lease that expired withdraws nothing, though nobody took it over",
    run: async ({ clock, first }) => {
      await saved(first);
      const lease = await leaseOf(first, ROOT, seconds(30));
      await clock.advance(seconds(30));

      await refused(first, under(lease));
    },
  },
  {
    name: "#1897: a lease that was released withdraws nothing",
    run: async ({ first }) => {
      await saved(first);
      const lease = await leaseOf(first);
      await first.leases.release(lease);

      await refused(first, under(lease));
    },
  },
  {
    name: "#1897: a tree with no lease row withdraws nothing",
    run: async ({ first }) => {
      await saved(first);

      await refused(first, { leaseExecutionId: ROOT, token: 1 });
    },
  },
  {
    name: "#1897: a token above the row's withdraws nothing",
    run: async ({ first }) => {
      await saved(first);
      const { leaseExecutionId, token } = under(await leaseOf(first));

      await refused(first, { leaseExecutionId, token: token + 1 });
    },
  },
  {
    name: "#1897: the lease of another execution or another tenant proves nothing",
    run: async ({ first }) => {
      await saved(first);
      const other = await leaseOf(first, "execution-2");
      const foreign = await leaseOf(first, ROOT, hours(1), "other");

      await refused(first, { leaseExecutionId: ROOT, token: other.token });
      await refused(first, under(foreign));
    },
  },
  {
    name: "#1897: a lost lease is said before what became of the child: a claimed or a missing one is refused too",
    run: async ({ first, second }) => {
      const lease = await leaseOf(first);
      await first.leases.release(lease);
      expect(await rejectionOf(withdrawn(first, under(lease)))).toBeInstanceOf(
        ExecutionError.Fenced,
      );

      await saved(first);
      await second.childQueue.claimFirstByStatusQueuedOrderByDepthDesc();
      expect(await rejectionOf(withdrawn(first, under(lease)))).toBeInstanceOf(
        ExecutionError.Fenced,
      );
    },
  },
];

const RACE_CASES: readonly Case[] = [
  {
    name: "#1897: a withdrawal as the tree changes hands: a child its new holder found queued is never taken away by the former one",
    run: async ({ first, second }) => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const { isSeen, isLeft, isWithdrawn } = await raced(first, second, round);

        expect(isLeft, `round ${String(round)}`).toBe(isSeen);
        expect(isWithdrawn, `round ${String(round)}`).toBe(!isSeen);
      }
    },
  },
];

/** Every case of the suite below. */
export const CHILD_WITHDRAWAL_CASES = [...HELD_CASES, ...LOST_CASES, ...RACE_CASES];

/**
 * The child queue beside its leases (#1897): `withdrawByTenantIdAndExecutionIdIfQueued` with a `lease` the lease row does not hold —
 * taken over, expired, released, no row — is refused with `ExecutionError.Fenced` and changes nothing. For a child queue on the database of
 * the lease store; one on another database has no lease to read, is never given one, and does not claim this contract.
 */
export function childWithdrawalContract(target: ContractTarget<ChildWithdrawalTarget>): void {
  registerContract(
    "child withdrawal contract",
    target,
    [{ cases: CHILD_WITHDRAWAL_CASES }],
    ({ childQueue }) => childQueue.ping(),
  );
}
