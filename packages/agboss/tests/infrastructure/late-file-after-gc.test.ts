/**
 * #1689 (reviews of the fence GC): a file store takes no lease and shares no transaction with the lease store, and a file is
 * kept by its tenant and execution alone. The framework's save (`StoreBounds`, `file-save-guard.ts`) reads the tree's marks
 * once the file landed and removes it again when the tree was erased or collected: an erasure by owner or thread that says
 * `completed` leaves no such file behind. One that got past it — its process died between the write and the look, or it was
 * saved on the store itself — goes with the orphan sweep `ORPHAN_AFTER` after it was saved; a tenant's erasure reaches it.
 */
import { describe, expect, it } from "vitest";
import { StoreBounds } from "../../src/app/store-bounds.js";
import type { Class } from "../../src/components/injection.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { eraseDataIn } from "../../src/app/erase-data.js";
import { ComponentOptions } from "../../src/components/component-options.js";
import { fileExpiryOf, ORPHAN_AFTER } from "../../src/application/file-expiry.js";
import type { FileRepository } from "../../src/infrastructure/file.repository.js";
import { anyHoldsDataOf } from "../../src/infrastructure/tree-data-probe.js";
import { inWorld, type Case } from "../../src/testing/contracts/erasure-world.js";
import {
  collect,
  nothingHeld,
} from "../../src/testing/contracts/execution-lease-fence-gc.cases.js";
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

/** The file store as the application hands it to its callers: bounded, its saves looked after. */
function applicationFiles({ world, clock }: Case, files: FileRepository): FileRepository {
  const bounds = new StoreBounds(clock);
  const classOf = (store: object) => store.constructor as Class;
  bounds.decorate(classOf(world.stores.leases), world.stores.leases);
  return bounds.decorate(classOf(files), files) as FileRepository;
}

const filesOf = ({ world }: Case): FileRepository => {
  if (world.stores.a2aFiles === undefined) throw new Error("the set has a file store");
  return world.stores.a2aFiles;
};

/** An ended tree whose lease was swept: a candidate of the GC. */
async function candidate({ world, clock }: Case, root: string): Promise<void> {
  await emptyTree(world.stores.leases, root, "late-thread");
  await clock.advance(days(1));
  await world.stores.leases.deleteEndedTreeMetadataBefore(clock.now(), 10, () =>
    Promise.resolve(true),
  );
}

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
  "#1689 re-review: the application's save of a file of a tree that is over ($name)",
  (target) => {
    const lateFile = (world: Case) =>
      fileOf({ ...KEY, ownerId: "late", createdAt: world.clock.now() });

    it("a file saved after its tree was collected is refused and gone: the owner's and the thread's erasure leave nothing", () =>
      inWorld(target, async (world) => {
        const files = applicationFiles(world, filesOf(world));
        await candidate(world, "late");
        const { leases } = world.world.stores;
        expect(await collect(leases, world.clock.now(), 10, nothingHeld)).toHaveLength(1);

        await expect(files.save(lateFile(world))).rejects.toBeInstanceOf(ExecutionError.Erased);

        expect(await filesOf(world).findMetadata(KEY)).toBeUndefined();
      }));

    it("one saved after its tree was erased is refused and gone, a file of a live tree is kept", () =>
      inWorld(target, async (world) => {
        const files = applicationFiles(world, filesOf(world));
        await emptyTree(world.world.stores.leases, "late", "late-thread");
        await emptyTree(world.world.stores.leases, "live", "live-thread");
        await eraseDataIn(world.surface(), { tenantId: TENANT, threadId: "late-thread" });

        await expect(files.save(lateFile(world))).rejects.toBeInstanceOf(ExecutionError.Erased);
        await files.save(fileOf({ ...KEY, fileId: "live-file", ownerId: "live" }));

        expect(await filesOf(world).findMetadata(KEY)).toBeUndefined();
        expect(await files.findBytes({ ...KEY, fileId: "live-file" })).toBeDefined();
      }));

    it("one that lands behind the stores' answer, while the tree is marked, is gone before its row is; its caller is refused", () =>
      inWorld(target, async (world) => {
        const files = applicationFiles(world, filesOf(world));
        await candidate(world, "late");
        const { stores } = world.world;
        let refused: unknown;

        const gone = await collect(stores.leases, world.clock.now(), 10, async (tree) => {
          const isHeld = await anyHoldsDataOf(probedOf(stores), tree);
          refused = await files.save(lateFile(world)).catch((error: unknown) => error);
          return isHeld;
        });

        expect(refused).toBeInstanceOf(ExecutionError.Erased);
        expect(gone).toHaveLength(1);
        expect(await filesOf(world).findMetadata(KEY)).toBeUndefined();
      }));

    it("a file the tree kept before is no late one: saved again under the mark it stays, and holds the tree's row", () =>
      inWorld(target, async (world) => {
        const files = applicationFiles(world, filesOf(world));
        const kept = lateFile(world);
        await files.save(kept);
        await candidate(world, "late");
        const { stores } = world.world;

        const gone = await collect(stores.leases, world.clock.now(), 10, async (tree) => {
          const again = files.save({ ...kept, createdAt: world.clock.now() });
          await expect(again).rejects.toBeInstanceOf(ExecutionError.Erased);
          return anyHoldsDataOf(probedOf(stores), tree);
        });

        expect(gone).toEqual([]);
        expect(await files.findBytes(KEY)).toBeDefined();
        await files.save({ ...kept, createdAt: world.clock.now() });
      }));
  },
);

describe.each([inMemoryProbeTarget(), sqliteErasureTarget()])(
  "#1689: a file no guard looked after, saved after its tree was collected ($name)",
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
