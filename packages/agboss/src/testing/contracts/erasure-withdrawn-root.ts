import { expect } from "vitest";
import type {
  QueuedRootExecution,
  RootExecutionQueueRepository,
} from "../../infrastructure/root-execution-queue.repository.js";
import { days, minutes } from "../../units/index.js";
import { TEST_START } from "../clock.js";
import type { ErasureCase } from "./erasure-cases.js";
import { endedRootCase, isQueuedIn, rootOf } from "./erasure-collected-root.js";
import type { ErasureContractTarget } from "./erasure-data.js";
import { personal } from "./erasure-personal-root.js";
import { LEASE, collect, nothingHeld } from "./execution-lease-fence-gc.cases.js";
import { OWNER, TENANT, emptyTree } from "./tree-data-probe-world.js";

const withdrawn = (queue: RootExecutionQueueRepository): Promise<boolean> =>
  queue.withdrawQueuedByExecutionId(TENANT, "withdrawn");

/** How a root no worker took leaves the queue: its name, the root, the call that takes it. */
type Withdrawal = readonly [string, (id: string) => QueuedRootExecution, typeof withdrawn];

const shadowOf = (id: string): QueuedRootExecution => ({
  ...rootOf(id),
  experimentId: "experiment",
  isShadowDryRun: true,
});

const experimentOver = async (queue: RootExecutionQueueRepository): Promise<boolean> =>
  (await queue.releasePinnedBuildForExperiment("experiment")) === 1;

/** `taking`, of a root that `app.pause` parked before (#1890): the id learns of its end as a queued one's does. */
const parkedFirst =
  (taking: typeof withdrawn): typeof withdrawn =>
  async (queue) => {
    expect(await queue.parkByTenantIdAndExecutionId(TENANT, "withdrawn")).toBe(true);
    return taking(queue);
  };

const WITHDRAWN: readonly Withdrawal[] = [
  ["its row removed", rootOf, withdrawn],
  ["its row kept for its business key", personal, withdrawn],
  ["dropped with its experiment", shadowOf, experimentOver],
  [
    "dropped by the build it is pinned to, which cannot start it",
    (id) => ({
      ...{ ...rootOf(id), experimentId: "experiment", variantId: "v1", isShadowDryRun: true },
      ...{ targetBuildId: "build", snapshotHash: "of-another-build" },
    }),
    async (queue) => {
      const build = { selfBuildId: "build", buildSequence: 1, entries: [] };
      const later = new Date(Date.parse(TEST_START) + minutes(1));
      return (await queue.releaseUnstartablePins(build, later)) === 1;
    },
  ],
  ["while it was parked", rootOf, parkedFirst(withdrawn)],
  ["while it was parked, by the end of its experiment", shadowOf, parkedFirst(experimentOver)],
];

const withdrawnCase = (
  target: ErasureContractTarget,
  [what, saved, taking]: Withdrawal,
): ErasureCase =>
  endedRootCase(
    target,
    `a root withdrawn before a worker took it, ${what}, is over once its row is gone: a save is answered \`ended\`, and its fence row is collected`,
    async ({ clock }, { leases, rootQueue }) => {
      const tree = { tenantId: TENANT, rootExecutionId: "withdrawn" };
      const locators = { ownerId: OWNER, threadId: "withdrawn-thread" };
      await leases.claimExecutionId({ ...tree, ...locators, executionId: "withdrawn" });
      await rootQueue.enqueue(saved("withdrawn"));
      expect(await taking(rootQueue)).toBe(true);
      await clock.advance(days(1));
      await rootQueue.deleteExpiredBefore(clock.now());

      expect(await rootQueue.enqueue(rootOf("withdrawn"))).toEqual({ kind: "ended" });
      expect(await isQueuedIn(rootQueue, "withdrawn")).toBe(false);

      await clock.advance(days(1));
      const gone = await collect(leases, clock.now(), 10, nothingHeld);
      expect(gone.map(({ rootExecutionId }) => rootExecutionId)).toEqual(["withdrawn"]);
      expect(await rootQueue.enqueue(rootOf("withdrawn"))).toEqual({ kind: "ended" });
    },
  );

const withdrawnLeaseCase = (target: ErasureContractTarget): ErasureCase =>
  endedRootCase(
    target,
    "a root withdrawn whose lease row is there can still be leased, to be ended, and its fence row is not collected",
    async ({ clock }, { leases, rootQueue }) => {
      await emptyTree(leases, "withdrawn", "withdrawn-thread");
      await rootQueue.enqueue(rootOf("withdrawn"));
      expect(await withdrawn(rootQueue)).toBe(true);
      expect(await rootQueue.enqueue(rootOf("withdrawn"))).toEqual({ kind: "ended" });
      await clock.advance(days(1));

      expect(await collect(leases, clock.now(), 10, nothingHeld)).toEqual([]);
      expect(await leases.acquire(TENANT, "withdrawn", LEASE)).toBeDefined();
    },
  );

/** A root taken out of the queue before a worker had it (#1689, #1665), parked or not (#1890): its id is told over however it left, a dropped shadow's too. */
export const erasureWithdrawnRootCases = (
  target: ErasureContractTarget,
): readonly ErasureCase[] => [
  ...WITHDRAWN.map((one) => withdrawnCase(target, one)),
  withdrawnLeaseCase(target),
];
