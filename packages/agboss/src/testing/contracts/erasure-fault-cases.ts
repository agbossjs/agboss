import { expect } from "vitest";
import { eraseDataIn, resumedErasures } from "../../app/erase-data.js";
import { ErasureBlockedByPausesError } from "../../app/erase-scope.js";
import type { EraseSurface } from "../../app/erase-surface.js";
import { ErasureInProgressError } from "../../core/erasure-errors.js";
import { ErasureStatus } from "../../infrastructure/execution-erasure.js";
import { PauseKind } from "../../infrastructure/pause-record.js";
import { PauseStatus } from "../../infrastructure/paused-execution.repository.js";
import { pauseOf } from "./paused-execution-data.js";
import type { ErasureCase } from "./erasure-cases.js";
import { ACTORS, SUBJECTS, type ErasureContractTarget } from "./erasure-data.js";
import { erasureRefusedCases } from "./erasure-refused-cases.js";
import { plantAll } from "./erasure-plant.js";
import { hitsOf } from "./erasure-sweep.js";
import { recordSample, sampleOf } from "./reflection-rollup-data.js";
import { hours } from "../../units/index.js";
import * as worldMod from "./erasure-world.js";

/**
 * The fault cases of the erasure contract (#1472, #1453 decisions 25 and 46): an instance that dies mid-erasure is finished by
 * another to the one same state and one report; a start meanwhile is refused for the erased keys and only those; an erasure
 * asked again changes nothing; an actor who is the one assignee of an open pause is never anonymised half-way.
 */

/** `store` whose member `name` throws at its first call (the instance died); every other member as it is. */
function dying<T extends object>(store: T, name: string): T {
  let calls = 0;
  return new Proxy(store, {
    get: (target, key) => {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function" || key === "constructor") return value;
      const call = value as (...args: unknown[]) => unknown;
      if (key !== name) return (...args: unknown[]) => call.apply(target, args);
      return (...args: unknown[]) => {
        if (calls++ === 0) throw new Error("the instance died");
        return call.apply(target, args);
      };
    },
  });
}

/** The surface with its `at`-th store dying inside `eraseData` (phase 2), or its lease store at `requestCancel` (phase 1). */
export const crashing = (world: worldMod.Case, at: number): EraseSurface => {
  const surface = world.surface();
  const entries = Object.entries(surface.stores);
  return {
    ...surface,
    stores: Object.fromEntries(
      entries.map(([name, store], index) => [
        name,
        index === at ? dying(store, "eraseData") : store,
      ]),
    ),
  };
};

/** One crash inside each store an erasure may reach: a target without one of them passes its case at once. */
const STORE_COUNT = worldMod.ERASED_STORES.length;

/** A look of another instance's sweep, which failed on nothing yet and is not stopping. */
const aLook = (): Parameters<typeof resumedErasures>[1] => ({
  failed: new Map(),
  onFailure: () => undefined,
  isStopped: () => false,
  maxRetryPause: hours(6),
});

const lateOf = async (world: worldMod.Case): Promise<void> => {
  await world.clock.advance("61s");
  expect(await resumedErasures(world.surface(), aLook())).toBe(1);
};

const crashCase = (target: ErasureContractTarget, at: number): ErasureCase => ({
  name: `an instance that dies inside store ${String(at)} of an tenant's erasure is finished by another: nothing of the tenant left, the others' kept, one report`,
  run: () =>
    worldMod.inWorld(target, async (world) => {
      await plantAll(world.world.stores, world.ledger);
      const stores = Object.keys(world.surface().stores).length;
      expect(stores).toBeGreaterThan(0);
      if (at >= stores) return;
      const before = await world.world.rawRows();
      await expect(eraseDataIn(crashing(world, at), { tenantId: "t-a" })).rejects.toThrow(
        "the instance died",
      );
      const [job] = await world.world.stores.leases.unfinishedErasures(5);
      expect(job?.status, "the dead instance's job is still open").toBe(ErasureStatus.Erasing);
      await lateOf(world);
      const after = await world.world.rawRows();
      const gone = worldMod.treeCanaries(world.ledger, (who) => who.startsWith("t-a/"));
      const others = worldMod.treeCanaries(world.ledger, (who) => who.startsWith("t-b/"));
      worldMod.expectNone(
        worldMod.where(hitsOf(after, gone)),
        "left after the recovery finished it",
      );
      expect(worldMod.where(hitsOf(after, others)).length).toBe(
        worldMod.where(hitsOf(before, others)).length,
      );
      expect(await world.world.stores.leases.unfinishedErasures(5)).toStrictEqual([]);
      expect(
        await resumedErasures(world.surface(), aLook()),
        "a second look finds nothing to finish: one report",
      ).toBe(0);
    }),
});

const startCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "a start for the erased owner meanwhile is refused until the erasure completes; another owner's and another tenant's go through",
  run: () =>
    worldMod.inWorld(target, async (world) => {
      await plantAll(world.world.stores, world.ledger);
      await expect(
        eraseDataIn(crashing(world, 0), { tenantId: "t-a", ownerId: "o-1" }),
      ).rejects.toThrow("the instance died");
      const { leases } = world.world.stores;
      const claim = (tenantId: string, ownerId: string, id: string) =>
        leases.claimExecutionId({ executionId: id, tenantId, ownerId, threadId: `th-${id}` });
      await expect(claim("t-a", "o-1", "new-1")).rejects.toBeInstanceOf(ErasureInProgressError);
      expect(await claim("t-a", "o-2", "new-2")).toBe(true);
      expect(await claim("t-b", "o-1", "new-3")).toBe(true);
      await lateOf(world);
      expect(await claim("t-a", "o-1", "new-4"), "after it completed, a new start is allowed").toBe(
        true,
      );
    }),
});

const reflectionCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "a reflection rollup and its sample for the erased owner meanwhile are refused with nothing written; another owner's go through (#1664)",
  run: () =>
    worldMod.inWorld(target, async (world) => {
      const rollups = world.world.stores.reflectionRollups;
      if (rollups === undefined) {
        // no rollup store: nothing of a run is written there
        expect(rollups).toBeUndefined();
        return;
      }
      await expect(
        eraseDataIn(crashing(world, 0), { tenantId: "t-a", ownerId: "o-1" }),
      ).rejects.toThrow("the instance died");
      const write = (ownerId: string) => {
        const run = `run-${ownerId}`;
        return recordSample(
          rollups,
          sampleOf(run, 0, {
            tenantId: "t-a",
            ownerId,
            threadId: `th-${run}`,
            executionId: run,
          }),
        );
      };
      await expect(write("o-1")).rejects.toBeInstanceOf(ErasureInProgressError);
      expect(await rollups.queryBuckets({ scope: "primary" })).toEqual([]);
      await write("o-2");
      const kept = await rollups.listAnomalies({ tenantId: "t-a", limit: 9 });
      expect(kept.map((sample) => sample.ownerId)).toEqual(["o-2"]);
    }),
});

const againCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "an erasure asked again after it completed changes no row",
  run: () =>
    worldMod.inWorld(target, async (world) => {
      await plantAll(world.world.stores, world.ledger);
      await eraseDataIn(world.surface(), { tenantId: "t-a" });
      const rowsOf = async () =>
        (await world.world.rawRows()).filter(
          (row) => !row.collection.startsWith("agboss_erasure_"),
        );
      const first = await rowsOf();
      const again = await eraseDataIn(world.surface(), { tenantId: "t-a" });
      expect(again.status).toBe("completed");
      expect(await rowsOf(), "no row came or went").toStrictEqual(first);
    }),
});

const soleCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "an actor who is the one assignee of an open pause is refused fail-closed, nothing anonymised, unless the pauses are reassigned",
  run: () =>
    worldMod.inWorld(target, async (world) => {
      const pauses = world.world.stores.pausedExecutions;
      if (pauses === undefined) {
        // no pause store: no pause to be the sole assignee of
        expect(pauses).toBeUndefined();
        return;
      }
      await plantAll(world.world.stores, world.ledger);
      const [[actor], [subject]] = [ACTORS, SUBJECTS];
      if (actor === undefined || subject === undefined) throw new Error("the plan has none");
      const actorHit = [{ subject: "actor", field: "actor", text: actor.actorId }] as const;
      await pauses.findOrCreateByStepKey({
        ...pauseOf("pause-sole", `${subject.rootExecutionId}:sole:1:call-1`),
        tenantId: subject.tenantId,
        threadId: subject.threadId,
        rootExecutionId: subject.rootExecutionId,
        executionId: subject.rootExecutionId,
        kind: PauseKind.Approval,
        status: PauseStatus.Pending,
        assignees: [actor.actorId],
      });
      const before = await world.world.rawRows();
      const call = eraseDataIn(world.surface(), {
        tenantId: actor.tenantId,
        actorId: actor.actorId,
      });
      await expect(call).rejects.toBeInstanceOf(ErasureBlockedByPausesError);
      const after = await world.world.rawRows();
      const msg = "a refused request anonymised nothing";
      expect(worldMod.where(hitsOf(after, actorHit)), msg).toStrictEqual(
        worldMod.where(hitsOf(before, actorHit)),
      );
    }),
});

/** The fault cases for `target`. */
export const erasureFaultCases = (target: ErasureContractTarget): readonly ErasureCase[] => [
  ...Array.from({ length: STORE_COUNT }, (_, at) => crashCase(target, at)),
  startCase(target),
  reflectionCase(target),
  againCase(target),
  soleCase(target),
  ...erasureRefusedCases(target),
];
