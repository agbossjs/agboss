/**
 * #1689 — an owner's completion told after its tree was erased or collected: an erasure waits for a tree's end, and the
 * tree's clean-up, which tells the file store that the owner completed, comes after it. Nothing of it stays, for a workflow
 * whose files are kept for ever too, and no file whose time is not up goes with it.
 */
import { describe, expect, it } from "vitest";
import { StoreBounds } from "../../src/app/store-bounds.js";
import { eraseDataIn } from "../../src/app/erase-data.js";
import type { Class } from "../../src/components/injection.js";
import { resolveReferences } from "../../src/environments/define-env.js";
import { secret } from "../../src/environments/secret.js";
import type { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import type { FileRepository } from "../../src/infrastructure/file.repository.js";
import { S3FileRepository } from "../../src/infrastructure/s3/s3-file.repository.js";
import { TreeGone } from "../../src/infrastructure/tree-gone.js";
import { anyHoldsDataOf } from "../../src/infrastructure/tree-data-probe.js";
import type { ResolvedSettings } from "../../src/storage/settings.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { inWorld, type Case } from "../../src/testing/contracts/erasure-world.js";
import { collect } from "../../src/testing/contracts/execution-lease-fence-gc.cases.js";
import {
  completion,
  DAY_LATER,
  fileOf,
  NINE,
  sweepAt,
} from "../../src/testing/contracts/file-contract-support.js";
import { emptyTree, TENANT } from "../../src/testing/contracts/tree-data-probe-world.js";
import { days } from "../../src/units/index.js";
import { sqliteErasureTarget } from "./contracts/erasure-world.js";
import { inMemoryProbeTarget } from "./contracts/in-memory-probe-world.js";
import { FakeS3, S3_BUCKET, S3_ENDPOINT, S3_KEYS, S3_REGION } from "./s3/fake-s3.js";

/** The file store as the application hands it to its callers, over the world's lease store. */
function applicationFiles(
  leases: ExecutionLeaseRepository,
  clock: VirtualClock,
  files: FileRepository,
): FileRepository {
  const bounds = new StoreBounds(clock);
  bounds.decorate(leases.constructor as Class, leases);
  return bounds.decorate(files.constructor as Class, files) as FileRepository;
}

const SETTINGS = resolveReferences(
  {
    kind: "s3",
    bucket: S3_BUCKET,
    region: S3_REGION,
    endpoint: S3_ENDPOINT,
    accessKeyId: secret("LATE_S3_KEY"),
    secretAccessKey: secret("LATE_S3_SECRET"),
  },
  { LATE_S3_KEY: S3_KEYS.accessKeyId, LATE_S3_SECRET: S3_KEYS.secretAccessKey },
  "test",
) as ResolvedSettings;

const ownFiles = ({ world }: Case): FileRepository => {
  if (world.stores.a2aFiles === undefined) throw new Error("the set has a file store");
  return world.stores.a2aFiles;
};
const inBucket = ({ clock }: Case): FileRepository =>
  new S3FileRepository(clock, SETTINGS, new FakeS3().fetcher);

/** The owners the store holds a completion of: a file of each, saved now, then goes with one sweep a day later. */
async function completedOf(
  files: FileRepository,
  owners: readonly string[],
): Promise<readonly string[]> {
  const saved = owners.map((ownerId) =>
    fileOf({ tenantId: TENANT, ownerId, fileId: `${ownerId}.new` }),
  );
  for (const file of saved) await files.save(file);
  await files.deleteExpired(sweepAt(DAY_LATER, 1));
  const left = await Promise.all(saved.map((file) => files.findMetadata(file)));
  return owners.filter((_, at) => left[at] === undefined);
}

const erase = (world: Case) =>
  eraseDataIn(world.surface(), { tenantId: TENANT, threadId: "late-thread" });

/** The GC of fence rows as an application runs it, asking the file store: the trees it collected. */
async function collected({ world, clock }: Case, files: FileRepository) {
  const { leases } = world.stores;
  await clock.advance(days(1));
  await leases.deleteEndedTreeMetadataBefore(clock.now(), 10, () => Promise.resolve(true));
  const gone = await collect(leases, clock.now(), 10, (tree) => anyHoldsDataOf({ files }, tree));
  return gone.map(({ rootExecutionId }) => rootExecutionId);
}

describe.each([
  ["in memory", inMemoryProbeTarget, ownFiles],
  ["on a disk", sqliteErasureTarget, ownFiles],
  ["in a bucket", inMemoryProbeTarget, inBucket],
] as const)("the completion of an owner whose tree is over, the files %s", (_name, target, of) => {
  const late = completion("late", NINE, TENANT);

  it("told after the tree was erased, and told again, it is not kept; a tree that is there keeps its own", () =>
    inWorld(target(), async (world) => {
      const { leases } = world.world.stores;
      const store = of(world);
      const files = applicationFiles(leases, world.clock, store);
      await emptyTree(leases, "late", "late-thread");
      await emptyTree(leases, "live", "live-thread");
      await erase(world);

      await files.markOwnerCompleted(late);
      await files.markOwnerCompleted(late);
      await files.markOwnerCompleted(completion("live", NINE, TENANT));

      expect(await completedOf(store, ["late", "live"])).toEqual(["live"]);
    }));

  it("told after the tree was collected, it is not kept", () =>
    inWorld(target(), async (world) => {
      const { leases } = world.world.stores;
      const store = of(world);
      await emptyTree(leases, "late", "late-thread");
      expect(await collected(world, store)).toEqual(["late"]);

      await applicationFiles(leases, world.clock, store).markOwnerCompleted(late);

      expect(await completedOf(store, ["late"])).toEqual([]);
    }));

  it("a tree with a file whose time is not up is not collected: told again, its completion and the file stay, and the file goes in its time", () =>
    inWorld(target(), async (world) => {
      const { leases } = world.world.stores;
      const store = of(world);
      const files = applicationFiles(leases, world.clock, store);
      const file = fileOf({ tenantId: TENANT, ownerId: "late", fileId: "late.0" });
      await emptyTree(leases, "late", "late-thread");
      await files.save(file);
      await files.markOwnerCompleted(late);
      expect(await collected(world, store)).toEqual([]);

      await files.markOwnerCompleted(late);

      expect(await store.findMetadata(file)).toBeDefined();
      expect(await store.deleteExpired(sweepAt(DAY_LATER, 1))).toBe(1);
    }));

  it("told while the stores are asked whether they hold data of the tree, a file whose time is not up stays, and goes in its time", () =>
    inWorld(target(), async (world) => {
      const { leases } = world.world.stores;
      const store = of(world);
      const files = applicationFiles(leases, world.clock, store);
      const file = fileOf({ tenantId: TENANT, ownerId: "late", fileId: "late.0" });
      await emptyTree(leases, "late", "late-thread");
      await files.save(file);
      await world.clock.advance(days(1));
      await leases.deleteEndedTreeMetadataBefore(world.clock.now(), 10, () =>
        Promise.resolve(true),
      );
      const seen: (TreeGone | undefined)[] = [];

      const gone = await collect(leases, world.clock.now(), 10, async (tree) => {
        seen.push(await leases.treeGoneOf({ tenantId: TENANT, executionId: "late" }));
        await files.markOwnerCompleted(late);
        return anyHoldsDataOf({ files: store }, tree);
      });

      expect([seen, gone]).toEqual([[TreeGone.Collecting], []]);
      expect(await store.findMetadata(file)).toBeDefined();
      expect(await store.deleteExpired(sweepAt(DAY_LATER, 1))).toBe(1);
    }));

  it("the look at the tree fails: so does the call, and called again it leaves nothing", () =>
    inWorld(target(), async (world) => {
      const { leases } = world.world.stores;
      const store = of(world);
      const files = applicationFiles(leases, world.clock, store);
      await emptyTree(leases, "late", "late-thread");
      await erase(world);
      const treeGoneOf = leases.treeGoneOf.bind(leases);
      const away = new Error("the lease store is away");
      Object.assign(leases, { treeGoneOf: () => Promise.reject(away) });

      await expect(files.markOwnerCompleted(late)).rejects.toBe(away);
      Object.assign(leases, { treeGoneOf });
      await files.markOwnerCompleted(late);

      expect(await completedOf(store, ["late"])).toEqual([]);
    }));

  it("the instance dies before the look: a sweep a day later takes what it left, for files kept for ever too", () =>
    inWorld(target(), async (world) => {
      const store = of(world);
      await emptyTree(world.world.stores.leases, "late", "late-thread");
      await erase(world);
      // the store's own call, without the application's look after it
      await store.markOwnerCompleted(late);

      await store.deleteExpired({
        now: new Date(DAY_LATER.getTime() + 1),
        cutoffsByWorkflow: new Map(),
      });

      expect(await completedOf(store, ["late"])).toEqual([]);
    }));
});

describe("the bucket's keys", () => {
  const late = completion("late", NINE, TENANT);
  const sweep = { now: new Date(DAY_LATER.getTime() + 1), cutoffsByWorkflow: new Map() };

  it("none is left of a completion told after the erasure, nor of an erased owner that completed with no file", () =>
    inWorld(inMemoryProbeTarget(), async (world) => {
      const { leases } = world.world.stores;
      const bucket = new FakeS3();
      const store = new S3FileRepository(world.clock, SETTINGS, bucket.fetcher);
      await emptyTree(leases, "late", "late-thread");
      await store.markOwnerCompleted(late);
      const told = bucket.objects.size;
      await store.deleteByOwner({ tenantId: TENANT, ownerId: "late" });
      const removed = [...bucket.objects.keys()];
      await erase(world);

      await applicationFiles(leases, world.clock, store).markOwnerCompleted(late);

      expect(told).toBeGreaterThan(0);
      expect([removed, [...bucket.objects.keys()]]).toEqual([[], []]);
    }));

  it("a call that dies at any of its requests leaves nothing that a sweep a day later does not take", () =>
    inWorld(inMemoryProbeTarget(), async ({ clock }) => {
      const left: (readonly string[])[] = [];
      let isWhole = false;
      for (let last = 0; !isWhole; last += 1) {
        const bucket = new FakeS3();
        let asked = 0;
        const dying: typeof fetch = (...request) => {
          asked += 1;
          return asked > last ? Promise.reject(new Error("died")) : bucket.fetcher(...request);
        };
        isWhole = await new S3FileRepository(clock, SETTINGS, dying).markOwnerCompleted(late).then(
          () => true,
          () => false,
        );
        await new S3FileRepository(clock, SETTINGS, bucket.fetcher).deleteExpired(sweep);
        left.push([...bucket.objects.keys()]);
      }

      expect(left.length).toBeGreaterThan(3);
      expect(left.flat()).toEqual([]);
    }));
});
