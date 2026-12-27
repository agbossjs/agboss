/**
 * #1471: the time an erasure gives the undos of its live trees. The recovery sweep gives a request opened with `abandonUndo`
 * the time it was opened with, over several looks, before it gives an undo up; and a runner keeps its lease however long
 * it drains or its calls hang, and stops when the lease is gone.
 */
import { describe, expect, it, vi } from "vitest";
import { eraseDataIn } from "../../src/app/erase-data.js";
import { cancelErasureIn, erasureStatusIn } from "../../src/app/erase-jobs.js";
import { progressOf } from "../../src/app/erase-report.js";
import { RunnerLease } from "../../src/app/erase-runner-lease.js";
import { ErasureKind, ErasureStatus } from "../../src/infrastructure/execution-erasure.js";
import { EraseStatus } from "../../src/app/erase-types.js";
import { ExecutionCancelOutcome } from "../../src/app/execution-control.js";
import { minutes, seconds } from "../../src/units/index.js";
import { BACKENDS } from "./erase-actor.fixture.js";
import { erasureWorld } from "./erase-drain.fixture.js";

const BLOCKED = [EraseStatus.BlockedByUndo, ["live"]];
const GIVEN_UP = [EraseStatus.Completed, ["live"]];

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "the time of an undo (%s)",
  (_name, make) => {
    it("a sweep's first look gives no undo up, and one that is over by a later look is not lost", async () => {
      const { clock, opened, look, past } = await erasureWorld(make, {
        ids: ["live"],
        end: seconds(40),
      });
      const jobId = await opened({ abandonUndo: true, undoDrainTimeout: seconds(90) });

      expect(await look(jobId)).toEqual(BLOCKED);
      await clock.advance(seconds(61));
      expect(await past(jobId)).toEqual([EraseStatus.Completed, []]);
    });

    it.each([
      ["its own time", seconds(150)],
      ["the default time when it names none", undefined],
    ] as const)("a sweep gives an undo up after %s", async (_what, undoDrainTimeout) => {
      const { clock, opened, look, past } = await erasureWorld(make, { ids: ["live"] });
      const jobId = await opened({ abandonUndo: true, undoDrainTimeout });
      let at = 0;

      while (at < (undoDrainTimeout ?? seconds(30))) {
        expect(await look(jobId)).toEqual(BLOCKED);
        await clock.advance(seconds(61));
        at += seconds(61);
      }
      expect(await past(jobId)).toEqual(GIVEN_UP);
    });

    it("a sweep never gives an undo up without abandonUndo", async () => {
      const { clock, opened, look } = await erasureWorld(make, { ids: ["live"] });
      const jobId = await opened({ undoDrainTimeout: seconds(1) });

      for (let looks = 0; looks < 3; looks += 1) {
        expect(await look(jobId)).toEqual(BLOCKED);
        await clock.advance(seconds(61));
      }
    });

    it("the full time starts again when nobody looked for long, or a runner died in its drain", async () => {
      const { backend, clock, surfaceOf, opened, look, past } = await erasureWorld(make, {
        ids: ["live"],
      });
      const jobId = await opened({ abandonUndo: true, undoDrainTimeout: seconds(60) });
      expect(await look(jobId)).toEqual(BLOCKED);
      await clock.advance(minutes(11));
      expect(await look(jobId)).toEqual(BLOCKED);

      await clock.advance(seconds(61));
      const dying = surfaceOf({
        clock: {
          now: () => clock.now(),
          monotonicNow: () => clock.monotonicNow(),
          sleep: async (delay) => {
            await clock.advance(delay);
            const job = await backend.leases.erasureJobOf(jobId);
            // it renewed its lease once: the wait of the looks before it is not in what it leaves
            if (progressOf(job?.state ?? "").waiting === undefined) throw new Error("it died");
          },
        },
      });
      await expect(eraseDataIn(dying, { ownerId: "ann" })).rejects.toThrow("it died");
      await clock.advance(seconds(61));
      expect(await look(jobId)).toEqual(BLOCKED);
      await clock.advance(seconds(61));
      expect(await past(jobId)).toEqual(GIVEN_UP);
    });

    it("a tree told to stop only by a later look gets its full time from there, once", async () => {
      let calls = 0;
      // lost at the first look and at the third: the first loss alone starts the time anew
      const { clock, opened, look, past } = await erasureWorld(make, {
        ids: ["live"],
        cancelExecution: () => {
          calls += 1;
          return calls % 2 === 1
            ? Promise.reject(new Error("connection reset"))
            : Promise.resolve(ExecutionCancelOutcome.Requested);
        },
      });
      const jobId = await opened({ abandonUndo: true, undoDrainTimeout: seconds(100) });

      for (let looks = 0; looks < 3; looks += 1) {
        expect(await look(jobId)).toEqual(BLOCKED);
        await clock.advance(seconds(61));
      }
      expect(await past(jobId)).toEqual(GIVEN_UP);
      expect(calls).toBe(4);
    });

    it("a tree no look can tell to stop does not hold the request for ever", async () => {
      const { clock, opened, look, past } = await erasureWorld(make, {
        ids: ["live"],
        cancelExecution: () => Promise.reject(new Error("bad row")),
      });
      const jobId = await opened({ abandonUndo: true, undoDrainTimeout: seconds(60) });

      expect(await look(jobId)).toEqual(BLOCKED);
      await clock.advance(seconds(61));
      expect(await past(jobId)).toEqual(GIVEN_UP);
    });

    it("an undo longer than the runner lease is waited for", async () => {
      const { surfaceOf } = await erasureWorld(make, { ids: ["live"], end: seconds(70) });

      const report = await eraseDataIn(
        surfaceOf(),
        { ownerId: "ann" },
        { undoDrainTimeout: seconds(90) },
      );

      expect(report).toMatchObject({ status: EraseStatus.Completed, unfinishedUndo: [] });
    });

    it("cancels that hang to their bound are named by the failure, not lost with the lease", async () => {
      const { backend, surfaceOf } = await erasureWorld(make, {
        ids: ["a", "b", "c", "d", "e", "f"],
        cancelExecution: async () => {
          await backend.clock.advance(seconds(15));
          throw new Error("call timeout");
        },
      });

      await expect(eraseDataIn(surfaceOf(), { ownerId: "ann" })).rejects.toMatchObject({
        code: "erasure.trees-failed",
        executionIds: ["a", "b", "c", "d", "e", "f"],
      });
    });

    it("marks that hang to their bound do not lose the lease either", async () => {
      const { backend, clock, surfaceOf } = await erasureWorld(make, {
        ids: ["a", "b", "c", "d", "e", "f"],
        end: seconds(0),
      });
      const real = backend.leases.markErased.bind(backend.leases);
      vi.spyOn(backend.leases, "markErased").mockImplementation(async (tree) => {
        await clock.advance(seconds(14));
        return real(tree);
      });

      const none = { erased: {}, tombstoned: {}, cleared: {}, notSelected: [] };
      // what the store did is saved after it: refused, had the marks taken the lease's time
      const store = { eraseData: () => Promise.resolve(none) };
      const report = await eraseDataIn(surfaceOf({ stores: { store } }), { ownerId: "ann" });
      expect(report).toMatchObject({ status: EraseStatus.Completed, stores: { store: none } });
    });

    it("a runner whose request was called off stops within its renewal, long before its timeout", async () => {
      const { backend, clock, surfaceOf } = await erasureWorld(make, { ids: ["live"] });
      let slept = 0;
      const surface = surfaceOf({
        clock: {
          now: () => clock.now(),
          monotonicNow: () => clock.monotonicNow(),
          sleep: async (delay) => {
            await clock.advance(delay);
            slept += delay;
            const [job] = await backend.leases.unfinishedErasures(1);
            if (job !== undefined) await cancelErasureIn(surfaceOf(), job.jobId);
          },
        },
      });

      await expect(
        eraseDataIn(surface, { ownerId: "ann" }, { undoDrainTimeout: minutes(5) }),
      ).rejects.toThrow("another instance took this erasure over");
      expect(slept).toBeLessThanOrEqual(seconds(11));
    });

    it("a renewal the store fails is asked for again, and does not end the drain", async () => {
      const { backend, surfaceOf } = await erasureWorld(make, { ids: ["live"], end: seconds(50) });
      const saving = vi
        .spyOn(backend.leases, "saveErasureState")
        .mockRejectedValueOnce(new Error("connection reset"));

      const report = await eraseDataIn(
        surfaceOf(),
        { ownerId: "ann" },
        { undoDrainTimeout: seconds(55) },
      );

      expect(saving.mock.calls.length).toBeGreaterThan(2);
      expect(report).toMatchObject({ status: EraseStatus.Completed, unfinishedUndo: [] });
    });

    it("a tree that is marked at last is named no more, also when a store fails after it", async () => {
      const { backend, surfaceOf } = await erasureWorld(make, { ids: ["a"], end: seconds(0) });
      const marking = vi
        .spyOn(backend.leases, "markErased")
        .mockRejectedValue(new Error("bad row"));
      const failure: unknown = await eraseDataIn(surfaceOf(), { ownerId: "ann" }).catch(
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ executionIds: ["a"] });
      const { jobId } = failure as { jobId: string };
      expect((await erasureStatusIn(surfaceOf(), jobId))?.unfinishedUndo).toEqual(["a"]);
      marking.mockRestore();

      const store = { eraseData: () => Promise.reject(new Error("store down")) };
      await expect(
        eraseDataIn(surfaceOf({ stores: { store } }), { ownerId: "ann" }),
      ).rejects.toThrow("store down");
      expect((await erasureStatusIn(surfaceOf(), jobId))?.unfinishedUndo).toEqual([]);
    });

    it("clears waiting when a look finishes draining and starts a fresh wait exactly at LOOKS_APART", async () => {
      const { backend, clock, opened, look } = await erasureWorld(make, {
        ids: ["live"],
      });
      const jobId = await opened({ abandonUndo: true, undoDrainTimeout: minutes(15) });
      expect(await look(jobId)).toEqual(BLOCKED);
      const firstSince = progressOf((await backend.leases.erasureJobOf(jobId))?.state ?? "").waiting
        ?.since;
      await clock.advance(minutes(10));
      expect(await look(jobId)).toEqual(BLOCKED);
      expect(
        progressOf((await backend.leases.erasureJobOf(jobId))?.state ?? "").waiting?.since,
      ).toBe(firstSince);
      await clock.advance(minutes(6));
      expect(await look(jobId)).toEqual([EraseStatus.Running, ["live"]]);
      await clock.advance(seconds(60));
      expect(await look(jobId)).toEqual(GIVEN_UP);
      expect(
        progressOf((await backend.leases.erasureJobOf(jobId))?.state ?? "").waiting,
      ).toBeUndefined();
    });

    it("does not prematurely clear untold trees across multiple looks where cancel fails intermittently", async () => {
      let calls = 0;
      const { clock, opened, look } = await erasureWorld(make, {
        ids: ["live"],
        cancelExecution: () => {
          calls += 1;
          return calls <= 2
            ? Promise.reject(new Error("temporary"))
            : Promise.resolve(ExecutionCancelOutcome.Requested);
        },
      });
      const jobId = await opened({ abandonUndo: true, undoDrainTimeout: seconds(100) });
      expect(await look(jobId)).toEqual(BLOCKED);
      await clock.advance(seconds(61));
      expect(await look(jobId)).toEqual(BLOCKED);
      await clock.advance(seconds(61));
      expect(await look(jobId)).toEqual(BLOCKED);
    });

    it("does not save progress unnecessarily when an erasing job has no unmarked trees, and saves when it does", async () => {
      const { backend, surfaceOf } = await erasureWorld(make, { ids: [] });
      const opened = await backend.leases.openErasure({
        jobId: "job-no-unmarked",
        selector: { kind: ErasureKind.Owner, tenantId: "default", ownerId: "ann" },
        options: "{}",
      });
      const claimed = await backend.leases.claimErasure(opened.jobId, seconds(60));
      if (claimed === undefined) throw new Error("expected claim");
      await backend.leases.saveErasureState(
        claimed,
        {
          status: ErasureStatus.Erasing,
          state: JSON.stringify({ cancelled: 0, stores: {}, unfinishedUndo: [] }),
        },
        seconds(0),
      );
      const saveSpy = vi.spyOn(backend.leases, "saveErasureState");
      const store = { eraseData: () => Promise.reject(new Error("store down")) };
      await expect(
        eraseDataIn(surfaceOf({ stores: { store } }), { ownerId: "ann" }),
      ).rejects.toThrow("store down");
      expect(saveSpy).not.toHaveBeenCalled();

      const withUnmarked = await erasureWorld(make, { ids: [] });
      const o2 = await withUnmarked.backend.leases.openErasure({
        jobId: "job-unmarked",
        selector: { kind: ErasureKind.Owner, tenantId: "default", ownerId: "ann" },
        options: "{}",
      });
      const c2 = await withUnmarked.backend.leases.claimErasure(o2.jobId, seconds(60));
      if (c2 === undefined) throw new Error("expected claim");
      await withUnmarked.backend.leases.saveErasureState(
        c2,
        {
          status: ErasureStatus.Erasing,
          state: JSON.stringify({
            cancelled: 0,
            stores: {},
            unfinishedUndo: ["gone"],
            unmarked: ["gone"],
          }),
        },
        seconds(0),
      );
      await expect(
        eraseDataIn(withUnmarked.surfaceOf({ stores: { store } }), { ownerId: "ann" }),
      ).rejects.toThrow("store down");
      expect(
        progressOf((await withUnmarked.backend.leases.erasureJobOf(o2.jobId))?.state ?? "")
          .unmarked,
      ).toBeUndefined();
    });

    it("RunnerLease renews strictly when elapsed time reaches RENEW_EVERY", async () => {
      const { backend, clock, surfaceOf } = await erasureWorld(make, { ids: [] });
      const job = await backend.leases.openErasure({
        jobId: "job-renew",
        selector: { kind: ErasureKind.Owner, tenantId: "default", ownerId: "ann" },
        options: "{}",
      });
      const claimed = await backend.leases.claimErasure(job.jobId, seconds(60));
      if (claimed === undefined) throw new Error("expected claim");
      await clock.advance(seconds(1));
      const saveSpy = vi.spyOn(backend.leases, "saveErasureState");
      const lease = new RunnerLease(surfaceOf(), claimed, {
        status: ErasureStatus.Erasing,
        progress: { cancelled: 0, stores: {}, unfinishedUndo: [] },
      });
      await lease.renewed();
      expect(saveSpy).not.toHaveBeenCalled();
      await clock.advance("9999ms");
      await lease.renewed();
      expect(saveSpy).not.toHaveBeenCalled();
      await clock.advance("1ms");
      await lease.renewed();
      expect(saveSpy).toHaveBeenCalledTimes(1);
      await lease.renewed();
      expect(saveSpy).toHaveBeenCalledTimes(1);
    });
  },
);
