import { expect } from "vitest";
import type { ChildExecutionQueueRepository } from "../../infrastructure/child-execution-queue.repository.js";
import type { ChildClaimEligibility } from "../../infrastructure/child-claim.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { ChildPlacement } from "../../flow/child-placement.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import { queuedChild as child } from "./queued-child.js";

/**
 * #1465 part 2 (ADR-0043), the claim of a queued child across builds: two builds racing for one child, a requeue by
 * another build, a claimer that died, and the isolated-worker listing and claim, which keep to the same eligibility.
 */

type Instances = ContractInstances<ChildExecutionQueueRepository>;

/** A child queued by build `v1` (rank 1) at the launch `root:root:launch`. */
const built = (id: string, over: Record<string, unknown> = {}) =>
  child(id, {
    buildId: "v1",
    snapshotHash: "h1",
    buildSequence: 1,
    entryKey: "items-workflow:items-workflow:launch",
    ...over,
  });

const allow = (
  buildSequence: number,
  ...entries: readonly (readonly [string, string])[]
): ChildClaimEligibility => ({
  buildSequence,
  entries: entries.map(([snapshotHash, entryKey]) => ({ snapshotHash, entryKey })),
});

const ENTRY = "items-workflow:items-workflow:launch";

export const QUEUE_BUILD_RACE_CASES: readonly ContractCase<ChildExecutionQueueRepository>[] = [
  {
    name: "of two instances of different builds the one that may claims it, once, whatever the order (#1465)",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.saveIfAbsent(
        built("c-1", { buildId: "v2", snapshotHash: "h2", buildSequence: 2 }),
      );

      const claims = await Promise.all([
        // the old build: rank 1, knows only the first snapshot
        first.claimFirstByStatusQueuedOrderByDepthDesc(allow(1, ["h1", ENTRY])),
        second.claimFirstByStatusQueuedOrderByDepthDesc(allow(2, ["h1", ENTRY], ["h2", ENTRY])),
      ]);

      expect(claims[0]).toBeUndefined();
      expect(claims[1]).toMatchObject({ executionId: "c-1", instanceId: "instance-2" });
    },
  },
  {
    name: "two instances that may both claim a child get it once (#1465)",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.saveIfAbsent(built("c-1"));
      const same = allow(1, ["h1", ENTRY]);

      const claims = await Promise.all([
        first.claimFirstByStatusQueuedOrderByDepthDesc(same),
        second.claimFirstByStatusQueuedOrderByDepthDesc(same),
      ]);

      expect(claims.filter((found) => found !== undefined)).toHaveLength(1);
    },
  },
  {
    name: "a requeue takes the identity of the build that queues it again (#1465)",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.saveIfAbsent(built("c-1"));
      await first.claimFirstByStatusQueuedOrderByDepthDesc(allow(1, ["h1", ENTRY]));
      await first.completeByTenantIdAndExecutionId("default", "c-1", {
        status: ExecutionRecordStatus.Paused,
      });

      // answered by build v2: it queues the child again under its own identity
      expect(
        await second.saveIfAbsent(
          built("c-1", { buildId: "v2", snapshotHash: "h2", buildSequence: 2, run: '{"r":1}' }),
        ),
      ).toBe(true);

      expect(await second.findByTenantIdAndExecutionId("default", "c-1")).toMatchObject({
        buildId: "v2",
        snapshotHash: "h2",
        buildSequence: 2,
        entryKey: ENTRY,
      });
      // the old build can no longer take it
      expect(
        await first.claimFirstByStatusQueuedOrderByDepthDesc(allow(1, ["h1", ENTRY])),
      ).toBeUndefined();
    },
  },
  {
    name: "a child whose claimer died (left Running) keeps its identity when it is queued again (#1465)",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.saveIfAbsent(
        built("c-1", { buildSequence: 2, buildId: "v2", snapshotHash: "h2" }),
      );
      const claimed = await first.claimFirstByStatusQueuedOrderByDepthDesc(allow(2, ["h2", ENTRY]));
      expect(claimed?.claimedAt).toBeDefined();

      // the claimer crashed mid-run: a live worker queues the same claim again, as `requeuedOf` does
      expect(
        await second.saveIfAbsent(
          built("c-1", {
            buildSequence: 2,
            buildId: "v2",
            snapshotHash: "h2",
            claimedAt: claimed?.claimedAt,
          }),
        ),
      ).toBe(true);

      expect(
        await first.claimFirstByStatusQueuedOrderByDepthDesc(allow(1, ["h1", ENTRY])),
      ).toBeUndefined();
      expect(
        (await second.claimFirstByStatusQueuedOrderByDepthDesc(allow(2, ["h2", ENTRY])))
          ?.executionId,
      ).toBe("c-1");
    },
  },
  {
    name: "the isolated listing and the targeted isolated claim keep to the same eligibility (#1465)",
    run: async ({ first, second }: Instances): Promise<void> => {
      const isolated = { placement: ChildPlacement.IsolatedWorker } as const;
      await first.saveIfAbsent(built("old", isolated));
      await first.saveIfAbsent(
        built("new", { ...isolated, buildId: "v2", snapshotHash: "h2", buildSequence: 2 }),
      );
      const v1 = allow(1, ["h1", ENTRY]);

      expect(
        (await first.findQueuedIsolatedWorkerChildren(10, v1)).map((one) => one.executionId),
      ).toEqual(["old"]);
      expect(
        (await first.findQueuedIsolatedWorkerChildren(10)).map((one) => one.executionId).sort(),
      ).toEqual(["new", "old"]);
      expect(
        await second.claimIsolatedWorkerByTenantIdAndExecutionId("default", "new", v1),
      ).toBeUndefined();
      expect(await first.findByTenantIdAndExecutionId("default", "new")).toMatchObject({
        status: ExecutionRecordStatus.Queued,
      });
      expect(
        await second.claimIsolatedWorkerByTenantIdAndExecutionId("default", "old", v1),
      ).toMatchObject({
        executionId: "old",
        status: ExecutionRecordStatus.Running,
      });
      expect(
        await second.claimIsolatedWorkerByTenantIdAndExecutionId(
          "default",
          "new",
          allow(2, ["h2", ENTRY]),
        ),
      ).toMatchObject({ executionId: "new" });
    },
  },
];
