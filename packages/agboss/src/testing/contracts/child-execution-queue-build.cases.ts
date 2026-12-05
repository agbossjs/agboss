import { expect } from "vitest";
import type { ChildClaimEligibility } from "../../infrastructure/child-claim.js";
import type { ChildExecutionQueueRepository } from "../../infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import { queuedChild as child } from "./queued-child.js";

/**
 * #1465 part 2 (ADR-0043): a queued child names the build that queued it — `buildId`, `snapshotHash`, `buildSequence` — and
 * where it was launched from, `entryKey`; a claim passes the `(snapshotHash, entryKey)` pairs its build proved compatible and
 * its own rank, and the store's one atomic claim takes only a child whose pair is allowed and whose rank is not above the
 * claimer's. A row with no snapshot is claimed as before.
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

export const QUEUE_BUILD_CASES: readonly ContractCase<ChildExecutionQueueRepository>[] = [
  {
    name: "the build and the launch point are kept as queued (#1465)",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.saveIfAbsent(built("c-1"));

      expect(await second.findByTenantIdAndExecutionId("default", "c-1")).toMatchObject({
        buildId: "v1",
        snapshotHash: "h1",
        buildSequence: 1,
        entryKey: ENTRY,
      });
    },
  },
  {
    name: "a claim with no eligibility takes any child, as before (#1465)",
    run: async ({ first }: Instances): Promise<void> => {
      await first.saveIfAbsent(built("c-1", { snapshotHash: "unknown", buildSequence: 99 }));

      expect((await first.claimFirstByStatusQueuedOrderByDepthDesc())?.executionId).toBe("c-1");
    },
  },
  {
    name: "a child with no recorded build is claimed whatever the eligibility says (#1465)",
    run: async ({ first }: Instances): Promise<void> => {
      await first.saveIfAbsent(child("c-1"));

      expect((await first.claimFirstByStatusQueuedOrderByDepthDesc(allow(1)))?.executionId).toBe(
        "c-1",
      );
    },
  },
  {
    name: "a child whose pair is allowed and whose rank is not above the claimer's is claimed (#1465)",
    run: async ({ first }: Instances): Promise<void> => {
      await first.saveIfAbsent(built("c-1"));

      const claimed = await first.claimFirstByStatusQueuedOrderByDepthDesc(allow(1, ["h1", ENTRY]));

      expect(claimed).toMatchObject({ executionId: "c-1", status: ExecutionRecordStatus.Running });
      // the build and the launch point survive the claim
      expect(claimed).toMatchObject({ snapshotHash: "h1", buildSequence: 1, entryKey: ENTRY });
    },
  },
  {
    name: "a child of another snapshot, or of another launch point, is left queued (#1465)",
    run: async ({ first }: Instances): Promise<void> => {
      await first.saveIfAbsent(built("other-snapshot", { snapshotHash: "h2" }));
      await first.saveIfAbsent(
        built("other-entry", { entryKey: "items-workflow:items-workflow:other" }),
      );

      expect(
        await first.claimFirstByStatusQueuedOrderByDepthDesc(allow(5, ["h1", ENTRY])),
      ).toBeUndefined();

      for (const id of ["other-snapshot", "other-entry"])
        expect(await first.findByTenantIdAndExecutionId("default", id)).toMatchObject({
          status: ExecutionRecordStatus.Queued,
        });
    },
  },
  {
    name: "the pair must match as a pair: a hash of one entry and a key of another is no pair (#1465)",
    run: async ({ first }: Instances): Promise<void> => {
      await first.saveIfAbsent(built("c-1", { snapshotHash: "h1", entryKey: "a:a:n" }));

      expect(
        await first.claimFirstByStatusQueuedOrderByDepthDesc(
          allow(5, ["h1", "b:b:n"], ["h2", "a:a:n"]),
        ),
      ).toBeUndefined();
      expect(
        (
          await first.claimFirstByStatusQueuedOrderByDepthDesc(
            allow(5, ["h2", "x"], ["h1", "a:a:n"]),
          )
        )?.executionId,
      ).toBe("c-1");
    },
  },
  {
    name: "an empty allowlist claims no child that names a build (#1465)",
    run: async ({ first }: Instances): Promise<void> => {
      await first.saveIfAbsent(built("c-1"));

      expect(await first.claimFirstByStatusQueuedOrderByDepthDesc(allow(9))).toBeUndefined();
    },
  },
  {
    name: "a build never claims a child a higher rank queued, though the snapshot is allowed (#1465)",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.saveIfAbsent(built("c-1", { buildId: "v2", buildSequence: 2 }));

      expect(
        await first.claimFirstByStatusQueuedOrderByDepthDesc(allow(1, ["h1", ENTRY])),
      ).toBeUndefined();
      expect(await first.findByTenantIdAndExecutionId("default", "c-1")).toMatchObject({
        status: ExecutionRecordStatus.Queued,
      });
      // the build of the child's own rank, and a higher one (a rollback moved it up), do
      expect(
        (await second.claimFirstByStatusQueuedOrderByDepthDesc(allow(2, ["h1", ENTRY])))
          ?.executionId,
      ).toBe("c-1");
    },
  },
  {
    name: "the rank is compared inclusively: a child of the claimer's own rank is claimed (#1465)",
    run: async ({ first }: Instances): Promise<void> => {
      await first.saveIfAbsent(built("c-1", { buildSequence: 3 }));

      expect(
        await first.claimFirstByStatusQueuedOrderByDepthDesc(allow(2, ["h1", ENTRY])),
      ).toBeUndefined();
      expect(
        (await first.claimFirstByStatusQueuedOrderByDepthDesc(allow(3, ["h1", ENTRY])))
          ?.executionId,
      ).toBe("c-1");
    },
  },
  {
    name: "a row that names a snapshot but no rank is not claimed: fail closed (#1465)",
    run: async ({ first }: Instances): Promise<void> => {
      await first.saveIfAbsent(built("c-1", { buildSequence: undefined }));

      expect(
        await first.claimFirstByStatusQueuedOrderByDepthDesc(allow(100, ["h1", ENTRY])),
      ).toBeUndefined();
    },
  },
  {
    name: "a row that names a snapshot but no launch point is not claimed: fail closed (#1465)",
    run: async ({ first }: Instances): Promise<void> => {
      await first.saveIfAbsent(built("c-1", { entryKey: undefined }));

      expect(
        await first.claimFirstByStatusQueuedOrderByDepthDesc(allow(1, ["h1", ENTRY])),
      ).toBeUndefined();
    },
  },
  {
    name: "a child the claimer may not take does not hide the next one: the deepest it may take is claimed (#1465)",
    run: async ({ first }: Instances): Promise<void> => {
      await first.saveIfAbsent(built("deep-new", { depth: 5, buildId: "v2", buildSequence: 2 }));
      await first.saveIfAbsent(built("shallow-old", { depth: 2 }));

      expect(
        (await first.claimFirstByStatusQueuedOrderByDepthDesc(allow(1, ["h1", ENTRY])))
          ?.executionId,
      ).toBe("shallow-old");
      expect(
        await first.claimFirstByStatusQueuedOrderByDepthDesc(allow(1, ["h1", ENTRY])),
      ).toBeUndefined();
      expect(
        (await first.claimFirstByStatusQueuedOrderByDepthDesc(allow(2, ["h1", ENTRY])))
          ?.executionId,
      ).toBe("deep-new");
    },
  },
];
