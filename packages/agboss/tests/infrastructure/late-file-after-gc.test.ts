/**
 * #1689 (review of the fence GC, M1): a file takes no lease and reads no mark, and is kept by its tenant and execution alone.
 * One saved by a worker that woke after its tree was collected is found by no owner's or thread's erasure — the fence row
 * that located it is gone. What removes it is the orphan sweep: its execution has no record and no task, so it goes
 * `ORPHAN_AFTER` after it was saved, with the application's own expiry; a tenant's erasure reaches it at any time.
 */
import { describe, expect, it } from "vitest";
import { eraseDataIn } from "../../src/app/erase-data.js";
import { ComponentOptions } from "../../src/components/component-options.js";
import { fileExpiryOf, ORPHAN_AFTER } from "../../src/application/file-expiry.js";
import type { FileRepository } from "../../src/infrastructure/file.repository.js";
import { anyHoldsDataOf } from "../../src/infrastructure/tree-data-probe.js";
import { inWorld, type Case } from "../../src/testing/contracts/erasure-world.js";
import { collect } from "../../src/testing/contracts/execution-lease-fence-gc.cases.js";
import { fileOf } from "../../src/testing/contracts/file-contract-support.js";
import {
  OWNER,
  TENANT,
  emptyTree,
  probedOf,
} from "../../src/testing/contracts/tree-data-probe-world.js";
import { days, minutes } from "../../src/units/index.js";
import { sqliteErasureTarget } from "./contracts/erasure-world.js";
import { inMemoryProbeTarget } from "./contracts/in-memory-probe-world.js";

const KEY = { tenantId: TENANT, fileId: "late-file" };

/** A tree collected whole, then the file its woken worker saves. */
async function savedLate({ world, clock }: Case): Promise<FileRepository> {
  const { stores } = world;
  if (stores.a2aFiles === undefined) throw new Error("the set has a file store");
  await emptyTree(stores.leases, "late", "late-thread");
  await clock.advance(days(1));
  await stores.leases.deleteEndedTreeMetadataBefore(clock.now(), 10, () => Promise.resolve(true));
  const gone = await collect(stores.leases, clock.now(), 10, (tree) =>
    anyHoldsDataOf(probedOf(stores), tree),
  );
  expect(gone.map(({ rootExecutionId }) => rootExecutionId)).toEqual(["late"]);
  await stores.a2aFiles.save(fileOf({ ...KEY, ownerId: "late", createdAt: clock.now() }));
  return stores.a2aFiles;
}

/** The application's own sweep of files (`retention-sources.ts`), over the world's stores. */
const sweepOf = ({ world, clock }: Case, files: FileRepository) =>
  fileExpiryOf({
    files,
    clock,
    workflows: [],
    options: ComponentOptions.none,
    isLive: async ({ tenantId, ownerId }) =>
      (await world.stores.records?.findByTenantIdAndRunId(tenantId, ownerId)) !== undefined ||
      (await world.stores.a2aTasks?.findById({ tenantId, taskId: ownerId })) !== undefined,
  });

describe.each([inMemoryProbeTarget(), sqliteErasureTarget()])(
  "#1689: a file saved after its tree was collected ($name)",
  (target) => {
    it("is missed by its owner's and its thread's erasure, and removed by the orphan sweep once it is old enough", () =>
      inWorld(target, async (world) => {
        const files = await savedLate(world);
        await eraseDataIn(world.surface(), { tenantId: TENANT, ownerId: OWNER });
        await eraseDataIn(world.surface(), { tenantId: TENANT, threadId: "late-thread" });
        expect(await files.findBytes(KEY)).toBeDefined();

        const sweep = sweepOf(world, files);
        await world.clock.advance(ORPHAN_AFTER);
        await sweep.remove?.(world.clock.now());
        expect(await files.findBytes(KEY)).toBeDefined();
        await world.clock.advance(minutes(1));
        await sweep.remove?.(world.clock.now());

        expect(await files.findBytes(KEY)).toBeUndefined();
      }));

    it("is taken by its tenant's erasure at once", () =>
      inWorld(target, async (world) => {
        const files = await savedLate(world);

        await eraseDataIn(world.surface(), { tenantId: TENANT });

        expect(await files.findBytes(KEY)).toBeUndefined();
      }));
  },
);
