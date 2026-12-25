import { expect } from "vitest";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import type { ExecutionRecordRepository } from "../../infrastructure/execution-record.repository.js";
import type { BuildRef, StampOutcome } from "../../turns/index.js";
import { backendOf } from "../../application/implementations.js";
import type { Class } from "../../components/injection.js";
import { hours, seconds } from "../../units/index.js";
import { registerContract, type ContractCase } from "./define.js";
import { leaseOf, rejectionOf } from "./fenced-effect-data.js";
import type { ContractTarget } from "./instance-context.js";

/**
 * What the execution records read of the leases (#1614): the stamp of a build names the lease its holder has, and the
 * store checks it in the stamp's own transaction. A holder that stalled past its lease, or was taken over, writes no
 * build on the execution — whatever its rank: a check before the write leaves the gap a fencing token exists to close.
 */

/** One instance's records and the lease store of the same database. */
export interface ExecutionRecordLeaseTarget {
  /** The store under test. */
  readonly records: ExecutionRecordRepository;
  /** The lease store of the same database: the cases take and release leases in it. */
  readonly leases: ExecutionLeaseRepository;
}

type Case = ContractCase<ExecutionRecordLeaseTarget>;

const TREE = { tenantId: "default", rootExecutionId: "execution-1" };

const OLD: BuildRef = { buildId: "build-1", snapshotHash: "snap-a", buildSequence: 1 };
const NEXT: BuildRef = { buildId: "build-2", snapshotHash: "snap-b", buildSequence: 2 };

/** `build` takes the tree at lease `token`, on `stores`' records. */
const stamped = (
  stores: ExecutionRecordLeaseTarget,
  build: BuildRef,
  leaseToken: number,
): Promise<StampOutcome> =>
  stores.records.builds.stampExecution({
    ...TREE,
    application: "desk-application",
    build,
    leaseToken,
  });

/** The build that took the tree last, as `stores` reads it. */
const latestOn = async (stores: ExecutionRecordLeaseTarget): Promise<BuildRef | undefined> =>
  (await stores.records.builds.executionBuild(TREE.tenantId, TREE.rootExecutionId))?.latest;

const CASES: readonly Case[] = [
  {
    name: "#1614: the records declare the backend of their lease store (static store): only then an application gives them the token",
    run: ({ first }) => {
      const backend = backendOf(first.leases.constructor as Class);
      expect(backend).toBeTypeOf("string");
      expect(backendOf(first.records.constructor as Class)).toBe(backend);
      return Promise.resolve();
    },
  },
  {
    name: "#1614: the holder of the lease stamps its build at its token",
    run: async ({ first, second }) => {
      const lease = await leaseOf(first);

      expect(await stamped(first, OLD, lease.token)).toEqual({ isStamped: true, latest: OLD });
      expect(await latestOn(second)).toEqual(OLD);
    },
  },
  {
    name: "#1614: of two holders only the later one stamps: the first, past its lease, is refused with ExecutionError.Fenced though its build has the higher rank, and nothing is written",
    run: async ({ clock, first, second }) => {
      const stale = await leaseOf(first, TREE.rootExecutionId, seconds(30));
      await clock.advance(hours(1));
      const lease = await leaseOf(second);

      const refusal = await rejectionOf(stamped(first, NEXT, stale.token));

      expect(refusal).toBeInstanceOf(ExecutionError.Fenced);
      expect(refusal).toMatchObject({ token: stale.token, observedToken: lease.token });
      expect(await latestOn(second)).toBeUndefined();
      expect(await stamped(second, OLD, lease.token)).toEqual({ isStamped: true, latest: OLD });
      expect(await rejectionOf(stamped(first, NEXT, stale.token))).toBeInstanceOf(
        ExecutionError.Fenced,
      );
      expect(await latestOn(first)).toEqual(OLD);
    },
  },
  {
    name: "#1614: a lease that expired stamps nothing, though nobody took it over",
    run: async ({ clock, first, second }) => {
      const lease = await leaseOf(first, TREE.rootExecutionId, seconds(30));
      await clock.advance(seconds(30));

      expect(await rejectionOf(stamped(first, OLD, lease.token))).toBeInstanceOf(
        ExecutionError.Fenced,
      );
      expect(await latestOn(second)).toBeUndefined();
    },
  },
  {
    name: "#1614: a tree with no lease row stamps nothing at a token: a lost lease may be a deleted row",
    run: async ({ first }) => {
      expect(await rejectionOf(stamped(first, OLD, 1))).toBeInstanceOf(ExecutionError.Fenced);
      expect(await latestOn(first)).toBeUndefined();
    },
  },
  {
    name: "#1614: a token above the row's stamps nothing: such a row lags or was restored, and proves nothing",
    run: async ({ first }) => {
      const lease = await leaseOf(first);

      expect(await rejectionOf(stamped(first, OLD, lease.token + 1))).toBeInstanceOf(
        ExecutionError.Fenced,
      );
      expect(await latestOn(first)).toBeUndefined();
    },
  },
  {
    name: "#1614: a lease that was released stamps nothing",
    run: async ({ first, second }) => {
      const lease = await leaseOf(first);
      await first.leases.release(lease);

      expect(await rejectionOf(stamped(second, OLD, lease.token))).toBeInstanceOf(
        ExecutionError.Fenced,
      );
      expect(await latestOn(first)).toBeUndefined();
    },
  },
];

/**
 * The execution records beside their leases (#1614): `builds.stampExecution` with a `leaseToken` the lease row does not
 * hold — taken over, expired, released, no row — is refused with `ExecutionError.Fenced` and writes nothing. For a record store on the
 * database of the lease store; one on another database has no lease to read, and does not claim this contract.
 */
export function executionRecordLeaseContract(
  target: ContractTarget<ExecutionRecordLeaseTarget>,
): void {
  registerContract("execution record lease contract", target, [{ cases: CASES }], (stores) =>
    stores.records.ping(),
  );
}
