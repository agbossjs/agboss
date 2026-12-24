/**
 * #1471 (ADR-0037) — the faults of an owner's erasure, on the in-memory defaults and on SQLite: an instance that dies in
 * phase 1 (after cancelling some trees) or in phase 2 (after some stores, before the end) is finished by another to the
 * one same state, a start that arrives meanwhile is refused until the request completes, a pause written between the two
 * phases goes with its tree, and the other owner's data is never touched.
 */
import { describe, expect, it } from "vitest";
import { eraseDataIn } from "../../src/app/erase-data.js";
import { EraseStatus } from "../../src/app/erase-types.js";
import type { EraseSurface } from "../../src/app/erase-surface.js";
import { ErasureInProgressError } from "../../src/core/erasure-errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";
import { BACKENDS, swept, type ActorBackend } from "./erase-actor.fixture.js";

const TREES = [
  ["run-a", "u-1", "t-1"],
  ["run-b", "u-1", "t-2"],
  ["run-c", "u-2", "t-3"],
] as const;

async function seed(backend: ActorBackend): Promise<void> {
  for (const [at, [executionId, ownerId, threadId]] of TREES.entries()) {
    await backend.leases.claimExecutionId({ executionId, tenantId: "default", ownerId, threadId });
    await backend.pauses.findOrCreateByStepKey({
      ...pauseOf(`p-${executionId}`, `${executionId}:s:1:${String(at)}`),
      rootExecutionId: executionId,
      executionId,
    });
  }
}

const pausesLeft = async (backend: ActorBackend): Promise<string[]> =>
  (
    await Promise.all(
      TREES.map(async ([id]) => ({
        id,
        found: await backend.pauses.findByTenantIdAndPauseId("default", `p-${id}`),
      })),
    )
  ).flatMap(({ id, found }) => (found === undefined ? [] : [id]));

/** `target` with the named member failing at its `crashAt`-th call (the instance is gone); the others as they are. */
function dying<T extends object>(target: T, member: string, crashAt: number): T {
  let calls = 0;
  return new Proxy(target, {
    get: (store, key) => {
      const value: unknown = Reflect.get(store, key, store);
      if (typeof value !== "function" || key === "constructor") return value;
      if (key !== member) return (value as (...args: unknown[]) => unknown).bind(store);
      return (...args: unknown[]) => {
        if (calls++ === crashAt) throw new Error("the instance died");
        return (value as (...args: unknown[]) => unknown).apply(store, args);
      };
    },
  });
}

const surfaceOver = (backend: ActorBackend, over: Partial<EraseSurface>): EraseSurface =>
  backend.surface(over);

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "#1471: faults of an owner's erasure (%s)",
  (_name, make) => {
    it.each([0, 1])(
      "an instance that dies in phase 1, at tree %i, is finished by another",
      async (crashAt) => {
        const backend = make();
        await seed(backend);
        const leases = dying(backend.leases, "requestCancel", crashAt);
        // a cancel that fails is asked for again after a wait: an instance that is gone never wakes from it
        const clock = {
          now: () => backend.clock.now(),
          monotonicNow: () => backend.clock.monotonicNow(),
          sleep: () => Promise.reject(new Error("the instance died")),
        };
        await expect(
          eraseDataIn(surfaceOver(backend, { leases, clock }), { ownerId: "u-1" }),
        ).rejects.toThrow("the instance died");
        const [job] = await backend.leases.unfinishedErasures(5);
        expect(job?.status).toBe("blocked");
        await backend.clock.advance("61s");
        // this look marks and erases, and one a minute later completes
        expect(await swept(backend.surface())).toBe(0);
        await backend.clock.advance("61s");
        expect(await swept(backend.surface())).toBe(1);
        expect(await backend.leases.unfinishedErasures(5)).toStrictEqual([]);
        expect(await pausesLeft(backend)).toStrictEqual(["run-c"]);
        const done = await backend.leases.erasureJobOf(job?.jobId ?? "");
        expect(JSON.parse(done?.state ?? "{}")).toMatchObject({
          status: EraseStatus.Completed,
          trees: { total: 2 },
        });
      },
    );

    it.each([0, 1, 2])(
      "an instance that dies in phase 2, at store %i, is finished by another to the one report",
      async (crashAt) => {
        const backend = make();
        await seed(backend);
        const stores = Object.fromEntries(
          Object.entries(backend.surface().stores).map(([name, store], at) => [
            name,
            at === crashAt ? dying(store, "eraseData", 0) : store,
          ]),
        );
        await expect(
          eraseDataIn(surfaceOver(backend, { stores }), { ownerId: "u-1" }),
        ).rejects.toThrow("the instance died");
        const [job] = await backend.leases.unfinishedErasures(5);
        expect(job?.status).toBe("erasing");
        await backend.clock.advance("61s");
        expect(await swept(backend.surface())).toBe(1);
        expect(await pausesLeft(backend)).toStrictEqual(["run-c"]);
        const done = await backend.leases.erasureJobOf(job?.jobId ?? "");
        expect(done?.status).toBe("completed");
        // one report, however many instances worked on it
        expect(await swept(backend.surface())).toBe(0);
      },
    );

    it("a start for the owner meanwhile is refused until the request completes; another owner's goes through", async () => {
      const backend = make();
      await seed(backend);
      const stores = Object.fromEntries(
        Object.entries(backend.surface().stores).map(([name, store]) => [
          name,
          dying(store, "eraseData", 0),
        ]),
      );
      await expect(
        eraseDataIn(surfaceOver(backend, { stores }), { ownerId: "u-1" }),
      ).rejects.toThrow("the instance died");
      const claim = (executionId: string, ownerId: string) =>
        backend.leases.claimExecutionId({
          executionId,
          tenantId: "default",
          ownerId,
          threadId: `t-${executionId}`,
        });
      await expect(claim("run-new", "u-1")).rejects.toThrow(ErasureInProgressError);
      await expect(claim("run-other", "u-2")).resolves.toBe(true);
      await backend.clock.advance("61s");
      await swept(backend.surface());
      await expect(claim("run-new", "u-1")).resolves.toBe(true);
      // the erased tree itself never comes back
      await expect(
        backend.leases.claimExecutionId({
          executionId: "run-a",
          tenantId: "default",
          ownerId: "u-1",
          threadId: "t-1",
        }),
      ).rejects.toThrow(ExecutionError.Erased);
    });

    it("a pause written for the tree after its erased mark is refused (D25); nothing of it is left after the sweep", async () => {
      const backend = make();
      await seed(backend);
      const stores = Object.fromEntries(
        Object.entries(backend.surface().stores).map(([name, store]) => [
          name,
          dying(store, "eraseData", 0),
        ]),
      );
      await expect(
        eraseDataIn(surfaceOver(backend, { stores }), { ownerId: "u-1" }),
      ).rejects.toThrow("the instance died");
      // phase 2 set the tree's irreversible mark before its stores were asked to erase: a late write is refused
      await expect(
        backend.pauses.findOrCreateByStepKey({
          ...pauseOf("p-late", "run-a:s:9:late"),
          rootExecutionId: "run-a",
          executionId: "run-a",
        }),
      ).rejects.toThrow(ExecutionError.Erased);
      await backend.clock.advance("61s");
      await swept(backend.surface());
      expect(await backend.pauses.findByTenantIdAndPauseId("default", "p-late")).toBeUndefined();
      expect(await pausesLeft(backend)).toStrictEqual(["run-c"]);
    });
  },
);
