import { expect } from "vitest";
import { ChildPlacement } from "../../flow/child-placement.js";
import type { ChildClaimEligibility } from "../../infrastructure/child-claim.js";
import type { ChildExecutionQueueRepository } from "../../infrastructure/child-execution-queue.repository.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import { cappedAt, ROUND_ROBIN } from "./queue-fairness-subject.js";
import { queuedChild as child } from "./queued-child.js";

/**
 * #1609: `hasClaimable` answers as the claim with the same arguments would, and claims nothing. The roots of an instance wait while it
 * says `true`: said of a child the instance may not claim, it stops the roots of every tenant for as long as that child is there.
 */

type Instances = ContractInstances<ChildExecutionQueueRepository>;
type Case = ContractCase<ChildExecutionQueueRepository>;

const ENTRY = "items-workflow:items-workflow:launch";

/** The claim of a build of rank 1 that proved only the snapshot `h1` compatible. */
const BUILD: ChildClaimEligibility = {
  buildSequence: 1,
  entries: [{ snapshotHash: "h1", entryKey: ENTRY }],
};

const built = (id: string, snapshotHash: string, tenantId = "A", buildSequence = 1) =>
  child(id, { tenantId, buildId: "v1", snapshotHash, buildSequence, entryKey: ENTRY });

export const QUEUE_CLAIMABLE_CASES: readonly Case[] = [
  {
    name: "a queued child is claimable until it is claimed, and asking claims nothing (#1609)",
    run: async ({ first, second }: Instances): Promise<void> => {
      expect(await first.hasClaimable()).toBe(false);
      await first.saveIfAbsent(child("c-1"));

      expect([await first.hasClaimable(), await second.hasClaimable()]).toEqual([true, true]);
      expect((await first.claimFirstByStatusQueuedOrderByDepthDesc())?.executionId).toBe("c-1");
      expect([await first.hasClaimable(), await second.hasClaimable()]).toEqual([false, false]);
    },
  },
  {
    name: "a child of another build is not claimable: of a snapshot not proven, of a newer rank (#1609)",
    run: async ({ first }: Instances): Promise<void> => {
      await first.saveIfAbsent(built("other", "h2"));
      await first.saveIfAbsent(built("newer", "h1", "A", 2));
      expect(await first.hasClaimable(BUILD)).toBe(false);
      expect(await first.hasClaimable({ buildSequence: 2, entries: [] })).toBe(false);
      expect(await first.hasClaimable()).toBe(true);

      await first.saveIfAbsent(built("mine", "h1"));

      expect(await first.hasClaimable(BUILD)).toBe(true);
    },
  },
  {
    name: "an OtherWorker child is claimable for every instance but the excluded one (#1609)",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.saveIfAbsent(
        child("c-1", { placement: ChildPlacement.OtherWorker, excludeInstanceId: "instance-1" }),
      );

      expect([await first.hasClaimable(), await second.hasClaimable()]).toEqual([false, true]);
    },
  },
  {
    name: "an IsolatedWorker child is not claimable: the general claim never takes it (#1609)",
    run: async ({ first }: Instances): Promise<void> => {
      await first.saveIfAbsent(child("c-1", { placement: ChildPlacement.IsolatedWorker }));

      expect(await first.hasClaimable()).toBe(false);
    },
  },
];

/** The same under `fairness` (#1616), for a queue that claims fairly. */
export const CLAIMABLE_FAIRNESS_CASES: readonly Case[] = [
  {
    name: "fair claim (#1616): a child is claimable while its tenant has room and is not left out, and asking charges no one",
    run: async ({ first }: Instances): Promise<void> => {
      for (const [id, tenantId, second] of [
        ["A-1", "A", 0],
        ["B-1", "B", 1],
        ["A-2", "A", 2],
      ] as const)
        await first.saveIfAbsent(
          child(id, { tenantId, queuedAt: new Date(Date.UTC(2026, 0, 5, 9, 0, second)) }),
        );
      expect(await first.hasClaimable(undefined, ROUND_ROBIN)).toBe(true);
      const claimed = async () =>
        (await first.claimFirstByStatusQueuedOrderByDepthDesc(undefined, cappedAt(1)))?.executionId;

      expect(await claimed()).toBe("A-1");
      expect(await first.hasClaimable(undefined, cappedAt(1))).toBe(true);
      const withoutB = { ...cappedAt(1), excludeTenantIds: ["B"] };
      expect(await first.hasClaimable(undefined, withoutB)).toBe(false);
      expect(await claimed()).toBe("B-1");
      expect(await first.hasClaimable(undefined, cappedAt(1))).toBe(false);
      expect(await first.hasClaimable(undefined, cappedAt(2))).toBe(true);
    },
  },
  {
    name: "fair claim (#1616): one and the same child passes the cap, the build, the placement and the instance to be claimable (#1609)",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.saveIfAbsent(built("A-1", "h1"));
      await first.claimFirstByStatusQueuedOrderByDepthDesc(BUILD, cappedAt(1));
      // A has a child of this build and no room; the others have room and no child this instance may claim
      await first.saveIfAbsent(built("A-2", "h1"));
      await first.saveIfAbsent(built("B-1", "h2", "B"));
      await first.saveIfAbsent({
        ...built("C-1", "h1", "C"),
        placement: ChildPlacement.IsolatedWorker,
      });
      await first.saveIfAbsent({
        ...built("D-1", "h1", "D"),
        placement: ChildPlacement.OtherWorker,
        excludeInstanceId: "instance-1",
      });

      expect(await first.hasClaimable(BUILD, cappedAt(1))).toBe(false);
      expect(await second.hasClaimable(BUILD, cappedAt(1))).toBe(true);
      expect(await first.hasClaimable(BUILD, cappedAt(2))).toBe(true);
    },
  },
];
