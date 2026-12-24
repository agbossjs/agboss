/**
 * #1689 (re-review, R3): the retention moves a closed pause's answer — who decided, and what — from the pause store to the
 * record store: it writes the answer, then removes the pause. Another instance that does so while the GC of fence rows asks
 * the stores, or while an erasure goes through them, must not carry the answer past them: the pauses are read before the
 * records, and an answer of a tree that is marked as being collected, collected or erased is refused, its pause kept.
 */
import { describe, expect, it } from "vitest";
import { eraseDataIn } from "../../src/app/erase-data.js";
import { erasureStoresOf, type ErasureStoreSources } from "../../src/application/erasure-stores.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { removeClosedPauses } from "../../src/infrastructure/pause-log-repair.js";
import { NO_RECIPIENTS } from "../../src/infrastructure/pause-record.js";
import { anyHoldsDataOf } from "../../src/infrastructure/tree-data-probe.js";
import { inWorld, type Case } from "../../src/testing/contracts/erasure-world.js";
import { collect } from "../../src/testing/contracts/execution-lease-fence-gc.cases.js";
import { answerOf } from "../../src/testing/contracts/pause-answer-data.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";
import {
  OWNER,
  TENANT,
  emptyTree,
  probedOf,
} from "../../src/testing/contracts/tree-data-probe-world.js";
import { days } from "../../src/units/index.js";
import { sqliteErasureTarget } from "./contracts/erasure-world.js";
import { inMemoryProbeTarget } from "./contracts/in-memory-probe-world.js";

const ACTOR = { id: "anna@example.com" };
const DECISION = { decision: { approved: true }, actor: ACTOR };

const storesOf = ({ world }: Case) => {
  const { pausedExecutions, records, leases } = world.stores;
  if (pausedExecutions === undefined || records === undefined) throw new Error("the set has both");
  return { pausedExecutions, records, leases };
};

/** An ended tree with one pause answered in it, the answer not in the log yet; `after` it days went by. */
async function answered(world: Case, root: string, after = days(10)): Promise<void> {
  const { pausedExecutions, leases } = storesOf(world);
  await emptyTree(leases, root, `thread-of-${root}`);
  await pausedExecutions.findOrCreateByStepKey({
    ...pauseOf(`pause-${root}`, `${root}:clerk-agent:1:call-1`),
    ...{ tenantId: TENANT, rootExecutionId: root, executionId: root },
    ...{ threadId: `thread-of-${root}`, askedAt: world.clock.now() },
  });
  const { clock } = world;
  await pausedExecutions.resolveByTenantIdAndPauseId(
    TENANT,
    `pause-${root}`,
    DECISION,
    clock.now(),
    NO_RECIPIENTS,
  );
  await pausedExecutions.markTakenByTenantIdAndPauseId(TENANT, `pause-${root}`);
  await clock.advance(after);
}

/** The other instance's retention of closed pauses. */
const retention = (world: Case): Promise<void> => {
  const { pausedExecutions, records } = storesOf(world);
  return removeClosedPauses(pausedExecutions, records, world.clock.now());
};

const answersOf = (world: Case, root: string) =>
  storesOf(world).records.findPauseAnswersByTenantIdAndRootExecutionId(TENANT, root);

/** `store` with `before` run ahead of every call of `method`. */
const ahead = <T extends object>(store: T, method: string, before: () => Promise<void>): T =>
  new Proxy(store, {
    get: (from, name) => {
      const member: unknown = Reflect.get(from, name, from);
      if (typeof member !== "function") return member;
      return async (...args: unknown[]): Promise<unknown> => {
        if (name === method) await before();
        return Reflect.apply(member, from, args);
      };
    },
  });

describe.each([inMemoryProbeTarget(), sqliteErasureTarget()])(
  "#1689 R3: a pause answer moved while the stores are read ($name)",
  (target) => {
    it.each(["pausedExecutions", "records"] as const)(
      "the GC keeps the tree's fence row when the answer moves just before the %s are asked, and the owner's erasure leaves no answer",
      (asked) =>
        inWorld(target, async (world) => {
          await answered(world, "asked");
          const { leases } = storesOf(world);
          const { clock } = world;
          await leases.deleteEndedTreeMetadataBefore(clock.now(), 10, () => Promise.resolve(true));
          const { [asked]: store, ...others } = probedOf(world.world.stores);
          if (store === undefined) throw new Error("the set has it");
          const moved = ahead(store, "holdsDataOf", () => retention(world));
          const probed = Object.fromEntries(
            Object.keys(probedOf(world.world.stores)).map((name) => [
              name,
              name === asked ? moved : others[name],
            ]),
          ) as Record<string, object>;

          const gone = await collect(leases, clock.now(), 10, (tree) =>
            anyHoldsDataOf(probed, tree),
          );

          expect(gone).toEqual([]);
          const report = await eraseDataIn(world.surface(), { tenantId: TENANT, ownerId: OWNER });
          expect(report.status).toBe("completed");
          await retention(world);
          expect(await answersOf(world, "asked")).toEqual([]);
        }),
    );

    it.each(["pausedExecutions", "records"] as const)(
      "an erasure that says completed leaves no answer when it moves just before the %s are erased (also on main before)",
      (erased) =>
        inWorld(target, async (world) => {
          await answered(world, "asked");
          const surface = world.surface();
          const store = surface.stores[erased];
          if (store === undefined) throw new Error("the surface has it");
          const stores = {
            ...surface.stores,
            [erased]: ahead(store, "eraseData", () => retention(world)),
          };

          const report = await eraseDataIn(
            { ...surface, stores },
            { tenantId: TENANT, ownerId: OWNER },
          );

          expect(report.status).toBe("completed");
          await retention(world);
          expect(await answersOf(world, "asked")).toEqual([]);
        }),
    );

    it("an answer of an erased tree is refused, taken or not", () =>
      inWorld(target, async (world) => {
        const { records, leases } = storesOf(world);
        await emptyTree(leases, "erased", "a-thread");
        await leases.markErased({ tenantId: TENANT, rootExecutionId: "erased" });
        const entry = answerOf("anna", true, "erased:clerk-agent:1:call-1");

        for (const write of ["savePauseAnswer", "markPauseAnswerNotTaken"] as const)
          await expect(records[write](TENANT, "erased", entry)).rejects.toBeInstanceOf(
            ExecutionError.Erased,
          );

        expect(await answersOf(world, "erased")).toEqual([]);
      }));

    it("a pause whose answer is refused stays for the next sweep; one closed before it is logged and goes", () =>
      inWorld(target, async (world) => {
        await answered(world, "earlier", days(1));
        await answered(world, "marked");
        const { pausedExecutions, leases } = storesOf(world);
        const { clock } = world;
        await leases.deleteEndedTreeMetadataBefore(clock.now(), 10, ({ rootExecutionId }) =>
          Promise.resolve(rootExecutionId === "marked"),
        );

        await collect(leases, clock.now(), 10, async () => {
          await retention(world);
          return true;
        });

        const closed = async () =>
          (await pausedExecutions.findClosedByResolvedAtBefore(clock.now(), 10)).pauses.map(
            ({ rootExecutionId }) => rootExecutionId,
          );
        expect(await closed()).toEqual(["marked"]);
        expect(await answersOf(world, "earlier")).toHaveLength(1);
        // the collection was called off: the next sweep writes the answer, then removes the pause
        await retention(world);
        expect(await closed()).toEqual([]);
        expect(await answersOf(world, "marked")).toHaveLength(1);
      }));
  },
);

it("#1689 R3: the application erases and asks the pauses before the records", () => {
  const named = erasureStoresOf({} as ErasureStoreSources);
  const names = Object.keys(named);

  expect(names.indexOf("pausedExecutions")).toBeLessThan(names.indexOf("records"));
});
