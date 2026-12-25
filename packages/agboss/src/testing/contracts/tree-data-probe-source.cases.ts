import { expect } from "vitest";
import { ErasureKind } from "../../infrastructure/execution-erasure.js";
import { anyHoldsDataOf } from "../../infrastructure/tree-data-probe.js";
import type { ErasureContractTarget, ErasureStores } from "./erasure-data.js";
import { inWorld } from "./erasure-world.js";
import { collect } from "./execution-lease-fence-gc.cases.js";
import { pinOf } from "./experiment-data.js";
import { queuedRoot } from "./queued-root.js";
import { candidate, type World } from "./tree-data-probe-late.cases.js";
import { OWNER, TENANT, probedOf, type ProbeCase } from "./tree-data-probe-world.js";

/**
 * A row written for another tree, its source (#1665): a sticky pin, a queued shadow. It keeps the source's owner and thread, so
 * while the fence row of the source is being collected, and after, it is answered `erased` and not written (#1689): it would
 * land unseen behind the stores' "holds nothing", and a source that names no owner could no longer be asked whose it is.
 */

const SOURCE = "source-target";
const THREAD = `thread-of-${SOURCE}`;

interface DerivedRow {
  readonly name: string;
  isHeldBy(stores: ErasureStores): boolean;
  /** Writes the row for `SOURCE` without its owner; what the store answered. */
  write(stores: ErasureStores): Promise<string | undefined>;
  isKept(stores: ErasureStores): Promise<boolean>;
}

const PIN = pinOf(THREAD, "v1", { tenantId: TENANT, threadId: THREAD });
const SHADOW = queuedRoot("late-shadow", {
  tenantId: TENANT,
  threadId: THREAD,
  experimentId: "exp-1",
  variantId: "v1",
  isShadowDryRun: true,
  sourceExecutionId: SOURCE,
});

const DERIVED: readonly DerivedRow[] = [
  {
    name: "a sticky pin (experiments.pin)",
    isHeldBy: ({ experiments }) => experiments !== undefined,
    write: async ({ experiments }) =>
      (await experiments?.pin(PIN, { rootExecutionId: SOURCE, threadId: THREAD }))?.kind,
    isKept: async ({ experiments }) => (await experiments?.findPin(PIN)) !== undefined,
  },
  {
    name: "a shadow (rootQueue.enqueue)",
    isHeldBy: ({ rootQueue }) => rootQueue !== undefined,
    write: async ({ rootQueue }) => (await rootQueue?.enqueue(SHADOW))?.kind,
    isKept: async ({ rootQueue }) =>
      (await rootQueue?.findByTenantIdAndExecutionId(TENANT, SHADOW.executionId)) !== undefined,
  },
];

/** The trees an erasure of the source's owner finds. */
async function treesOfOwner({ world }: World): Promise<readonly string[]> {
  const scope = { kind: ErasureKind.Owner, tenantId: TENANT, ownerId: OWNER } as const;
  const { items } = await world.stores.leases.treesOfScope(scope, { limit: 100 });
  return items.map(({ rootExecutionId }) => rootExecutionId);
}

const refusedCase = (target: ErasureContractTarget, row: DerivedRow): ProbeCase => ({
  name: `#1689 race: ${row.name} for a source that is being or was collected is answered erased and not written (a lease store that keeps the fence rows collects nothing: it is written)`,
  run: () =>
    inWorld(target, async (world) => {
      const { stores } = world.world;
      if (!row.isHeldBy(stores)) return;
      await candidate(world, SOURCE);
      if (stores.leases.keepsFenceRows !== undefined) {
        expect(await row.write(stores)).not.toBe("erased");
        expect(await row.isKept(stores)).toBe(true);
        return;
      }
      let answered: string | undefined;

      const gone = await collect(stores.leases, world.clock.now(), 10, async (asked) => {
        const isHeld = await anyHoldsDataOf(probedOf(stores), asked);
        answered = await row.write(stores);
        return isHeld;
      });

      expect(answered, `${row.name} under the mark`).toBe("erased");
      expect(gone.map(({ rootExecutionId }) => rootExecutionId)).toEqual([SOURCE]);
      // and after the fence row went
      expect(await row.write(stores), `${row.name} after the collection`).toBe("erased");
      expect(await row.isKept(stores)).toBe(false);
    }),
});

const calledOffCase = (target: ErasureContractTarget, row: DerivedRow): ProbeCase => ({
  name: `#1689 race: ${row.name} for a source whose collection was called off is written, and the source's owner still finds the source`,
  run: () =>
    inWorld(target, async (world) => {
      const { stores } = world.world;
      if (!row.isHeldBy(stores)) return;
      await candidate(world, SOURCE);

      const gone = await collect(stores.leases, world.clock.now(), 10, () => Promise.resolve(true));

      expect(gone).toEqual([]);
      expect(await row.write(stores)).not.toBe("erased");
      expect(await row.isKept(stores)).toBe(true);
      expect(await treesOfOwner(world)).toContain(SOURCE);
    }),
});

/** The cases of the rows written for a source tree. */
export const lateSourceCases = (target: ErasureContractTarget): readonly ProbeCase[] =>
  DERIVED.flatMap((row) => [refusedCase(target, row), calledOffCase(target, row)]);
