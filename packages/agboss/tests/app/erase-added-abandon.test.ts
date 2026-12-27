/**
 * #1471: `abandonUndo` asked for again on a request that is open. It is kept with the request, whoever runs it next, or
 * the call fails and says so; it is never dropped, and a later call without it does not take it back.
 */
import { describe, expect, it } from "vitest";
import { eraseDataIn } from "../../src/app/erase-data.js";
import { calledOptionsOf } from "../../src/app/erase-options.js";
import { ErasureStatus } from "../../src/infrastructure/execution-erasure.js";
import { EraseStatus } from "../../src/app/erase-types.js";
import { seconds } from "../../src/units/index.js";
import { BACKENDS } from "./erase-actor.fixture.js";
import { erasureWorld } from "./erase-drain.fixture.js";

const ANN = { ownerId: "ann" };
const BLOCKED = [EraseStatus.BlockedByUndo, ["live"]];
const GIVEN_UP = [EraseStatus.Completed, ["live"]];

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "abandonUndo added to an open request (%s)",
  (_name, make) => {
    it("by an instance that runs no jobs: the sweep goes past the undo", async () => {
      const { clock, surfaceOf, opened, look, past } = await erasureWorld(make, { ids: ["live"] });
      const jobId = await opened({ undoDrainTimeout: seconds(60) });
      await look(jobId);
      await clock.advance(seconds(61));

      const again = await eraseDataIn(surfaceOf({ runsJobs: false }), ANN, {
        abandonUndo: true,
        undoDrainTimeout: seconds(60),
      });
      expect(again).toMatchObject({ jobId, status: EraseStatus.Running });

      expect(await past(jobId)).toEqual(GIVEN_UP);
    });

    it("at once after a run that ended blocked: nobody runs the request any more", async () => {
      const { surfaceOf } = await erasureWorld(make, { ids: ["live"] });
      const blocked = await eraseDataIn(surfaceOf(), ANN);
      expect(blocked.status).toBe(EraseStatus.BlockedByUndo);

      const report = await eraseDataIn(surfaceOf(), ANN, { abandonUndo: true });

      expect(report).toMatchObject({
        jobId: blocked.jobId,
        status: EraseStatus.Completed,
        unfinishedUndo: ["live"],
      });
    });

    it("at once after a sweep's look that ended blocked, by an instance that runs no jobs", async () => {
      const { surfaceOf, opened, look } = await erasureWorld(make, { ids: ["live"] });
      const jobId = await opened({});
      expect(await look(jobId)).toEqual(BLOCKED);

      const again = await eraseDataIn(surfaceOf({ runsJobs: false }), ANN, { abandonUndo: true });

      expect(again).toMatchObject({ jobId, status: EraseStatus.Running });
    });

    it("with its own drain time, which a look goes by", async () => {
      const { clock, surfaceOf, opened, look, past } = await erasureWorld(make, { ids: ["live"] });
      const jobId = await opened({ undoDrainTimeout: seconds(1) });
      await eraseDataIn(surfaceOf({ runsJobs: false }), ANN, {
        abandonUndo: true,
        undoDrainTimeout: seconds(100),
      });

      expect(await look(jobId)).toEqual(BLOCKED);
      await clock.advance(seconds(61));
      expect(await look(jobId)).toEqual(BLOCKED);
      await clock.advance(seconds(61));
      expect(await past(jobId)).toEqual(GIVEN_UP);
    });

    it("while another instance runs the request: refused by name, nothing changed", async () => {
      const { backend, surfaceOf, opened } = await erasureWorld(make, { ids: ["live"] });
      const jobId = await opened({});
      await backend.leases.claimErasure(jobId, seconds(60));
      const before = await backend.leases.erasureJobOf(jobId);

      for (const runsJobs of [false, true])
        await expect(
          eraseDataIn(surfaceOf({ runsJobs }), ANN, { abandonUndo: true }),
        ).rejects.toMatchObject({
          code: "erasure.abandon-not-kept",
          jobId,
          message: `request ${jobId} is open without abandonUndo and another instance runs it now: the option was not kept — ask again`,
        });

      expect(await backend.leases.erasureJobOf(jobId)).toEqual(before);
      // a call that adds nothing is answered as before
      expect((await eraseDataIn(surfaceOf(), ANN)).status).toBe(EraseStatus.Running);
      expect(
        (await eraseDataIn(surfaceOf({ runsJobs: false }), ANN, { abandonUndo: false })).status,
      ).toBe(EraseStatus.Running);
    });

    it("keeps running without throwing when abandonUndo is requested on an erasing fork-less job or one that already has abandonUndo", async () => {
      const { backend, surfaceOf, opened } = await erasureWorld(make, { ids: ["live"] });
      const jobId = await opened({});
      const claimed = await backend.leases.claimErasure(jobId, seconds(60));
      if (claimed === undefined) throw new Error("expected claim");
      await backend.leases.saveErasureState(
        claimed,
        {
          status: ErasureStatus.Erasing,
          state: JSON.stringify({ cancelled: 0, stores: {}, unfinishedUndo: [] }),
        },
        seconds(60),
      );
      expect((await eraseDataIn(surfaceOf(), ANN, { abandonUndo: true })).status).toBe(
        EraseStatus.Running,
      );
      expect(calledOptionsOf(claimed, { abandonUndo: true }).abandonUndo).toBe(true);

      const withAbandon = await erasureWorld(make, { ids: ["live"] });
      const j2 = await withAbandon.opened({ abandonUndo: true });
      await withAbandon.backend.leases.claimErasure(j2, seconds(60));
      expect((await eraseDataIn(withAbandon.surfaceOf(), ANN, { abandonUndo: true })).status).toBe(
        EraseStatus.Running,
      );
    });

    it("preserves the opened drain timeout when abandonUndo is added without specifying one", async () => {
      const { clock, surfaceOf, opened, look } = await erasureWorld(make, { ids: ["live"] });
      const jobId = await opened({ undoDrainTimeout: seconds(90) });
      await eraseDataIn(surfaceOf({ runsJobs: false }), ANN, { abandonUndo: true });
      expect(await look(jobId)).toEqual(BLOCKED);
      await clock.advance(seconds(45));
      expect(await look(jobId)).toEqual(BLOCKED);
    });

    it("is not taken back by a later call without it", async () => {
      const { surfaceOf, opened } = await erasureWorld(make, { ids: ["live"] });
      const jobId = await opened({ abandonUndo: true });

      const report = await eraseDataIn(surfaceOf(), ANN, { undoDrainTimeout: seconds(5) });

      expect(report).toMatchObject({
        jobId,
        status: EraseStatus.Completed,
        unfinishedUndo: ["live"],
      });
    });

    it("outlives the instance that added it and died in its drain", async () => {
      const { clock, surfaceOf, opened, look, past } = await erasureWorld(make, { ids: ["live"] });
      const jobId = await opened({ undoDrainTimeout: seconds(60) });
      const dying = surfaceOf({
        clock: {
          now: () => clock.now(),
          monotonicNow: () => clock.monotonicNow(),
          sleep: () => Promise.reject(new Error("it died")),
        },
      });
      await expect(eraseDataIn(dying, ANN, { abandonUndo: true })).rejects.toThrow("it died");

      await clock.advance(seconds(61));
      expect(await look(jobId)).toEqual(BLOCKED);
      await clock.advance(seconds(61));
      expect(await past(jobId)).toEqual(GIVEN_UP);
    });
  },
);
