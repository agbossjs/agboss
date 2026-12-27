/**
 * An erasure that marked a tree completes only once nobody can hold a lease of its trees any more, whatever its options: one
 * lease after the last tree was marked, once for the whole request. What was erased is erased before; only the answer waits.
 */
import { describe, expect, it, vi } from "vitest";
import { eraseDataIn } from "../../src/app/erase-data.js";
import { EraseStatus, type EraseOptions, type EraseReport } from "../../src/app/erase-types.js";
import { seconds } from "../../src/units/index.js";
import { ErasureKind, ErasureStatus } from "../../src/infrastructure/execution-erasure.js";
import { BACKENDS } from "./erase-actor.fixture.js";
import { erasureWorld } from "./erase-drain.fixture.js";

const ABANDONED = { abandonUndo: true, undoDrainTimeout: seconds(0) };
const COMPLETED = [EraseStatus.Completed, ["live"]];
const WAITING = [EraseStatus.Running, ["live"]];

type World = Awaited<ReturnType<typeof erasureWorld>>;

/** When the last mark was set and how long after it the call answered, in ms of the world's clock. */
async function answered(
  { backend, clock, surfaceOf }: World,
  over: Parameters<World["surfaceOf"]>[0] = {},
  options: EraseOptions = ABANDONED,
): Promise<{ readonly report: EraseReport; readonly after: number }> {
  let marked = clock.now().getTime();
  const real = backend.leases.markErased.bind(backend.leases);
  vi.spyOn(backend.leases, "markErased").mockImplementation(async (tree) => {
    const isMarked = await real(tree);
    marked = clock.now().getTime();
    return isMarked;
  });
  const report = await eraseDataIn(surfaceOf(over), { ownerId: "ann" }, options);
  return { report, after: clock.now().getTime() - marked };
}

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "the holders of an erased tree (%s)",
  (_name, make) => {
    it("a call completes one lease after the last mark", async () => {
      const { report, after } = await answered(await erasureWorld(make, { ids: ["live"] }));

      expect(report).toMatchObject({ status: EraseStatus.Completed, unfinishedUndo: ["live"] });
      expect(after).toBe(seconds(30));
    });

    it("the time the stores take is part of the wait", async () => {
      const world = await erasureWorld(make, { ids: ["live"] });
      const none = { erased: {}, tombstoned: {}, cleared: {}, notSelected: [] };
      const store = {
        eraseData: async () => {
          await world.clock.advance(seconds(12));
          return none;
        },
      };

      const { after } = await answered(world, { stores: { store } });

      expect(after).toBe(seconds(30));
    });

    it("a tree that counts as over is waited for too: a child of it may still run elsewhere", async () => {
      const { report, after } = await answered(
        await erasureWorld(make, { ids: ["over"], end: seconds(0) }),
      );

      expect(report).toMatchObject({ status: EraseStatus.Completed, unfinishedUndo: [] });
      expect(after).toBe(seconds(30));
    });

    it("the default options wait as well, once for all the trees of the request", async () => {
      const world = await erasureWorld(make, { ids: ["one", "two", "three"], end: seconds(0) });
      const before = world.clock.now().getTime();

      const { report, after } = await answered(world, {}, {});

      expect(report).toMatchObject({ status: EraseStatus.Completed, trees: { total: 3 } });
      expect(after).toBe(seconds(30));
      expect(world.clock.now().getTime() - before).toBe(seconds(30));
    });

    it.each([
      ["with the default options", {}],
      ["with abandonUndo", ABANDONED],
    ] as const)("a request %s that reaches no tree waits for nobody", async (_what, options) => {
      const { clock, surfaceOf } = await erasureWorld(make, { ids: [] });
      const before = clock.now().getTime();

      const report = await eraseDataIn(surfaceOf(), { ownerId: "ann" }, options);

      expect(report.status).toBe(EraseStatus.Completed);
      expect(clock.now().getTime()).toBe(before);
    });

    it("a look of the sweep never waits: it comes back, and completes once the time is over", async () => {
      const { clock, opened, look } = await erasureWorld(make, { ids: ["live"] });
      const jobId = await opened(ABANDONED);
      const before = clock.now().getTime();

      expect(await look(jobId)).toEqual(WAITING);
      expect(clock.now().getTime()).toBe(before);
      // a lease, and what two instances' clocks may differ by
      await clock.advance(seconds(59));
      expect(await look(jobId)).toEqual(WAITING);
      await clock.advance(seconds(1));
      expect(await look(jobId)).toEqual(COMPLETED);
    });

    it("a mark a later look sets is waited for from then on", async () => {
      const { backend, clock, opened, look } = await erasureWorld(make, { ids: ["live"] });
      const jobId = await opened(ABANDONED);
      expect(await look(jobId)).toEqual(WAITING);
      await clock.advance(seconds(60));
      vi.spyOn(backend.leases, "markErased").mockResolvedValueOnce(true);

      expect(await look(jobId)).toEqual(WAITING);
      await clock.advance(seconds(60));
      expect(await look(jobId)).toEqual(COMPLETED);
    });

    it("a mark whose answer was lost at a later look is waited for from the look that finds it", async () => {
      const { backend, clock, opened, look } = await erasureWorld(make, { ids: ["live"] });
      const jobId = await opened(ABANDONED);
      expect(await look(jobId)).toEqual(WAITING);
      await clock.advance(seconds(60));
      vi.spyOn(backend.leases, "markErased").mockRejectedValueOnce(new Error("no answer"));
      expect(await look(jobId)).toEqual(WAITING);
      await clock.advance(seconds(60));

      expect(await look(jobId)).toEqual(WAITING);
      await clock.advance(seconds(60));
      expect(await look(jobId)).toEqual(COMPLETED);
    });

    it("nobody completes the request of a runner that died in the wait before the time is over", async () => {
      const { clock, surfaceOf, look } = await erasureWorld(make, { ids: ["live"] });
      const dying = surfaceOf({
        clock: {
          now: () => clock.now(),
          monotonicNow: () => clock.monotonicNow(),
          sleep: () => Promise.reject(new Error("it died")),
        },
      });
      await expect(eraseDataIn(dying, { ownerId: "ann" }, ABANDONED)).rejects.toThrow("it died");

      await clock.advance(seconds(29));
      const { jobId, status } = await eraseDataIn(surfaceOf(), { ownerId: "ann" });

      expect(status).toBe(EraseStatus.Running);
      await clock.advance(seconds(31));
      expect(await look(jobId)).toEqual(COMPLETED);
    });

    it("a call that takes the request over from a look waits a lease by its own clock", async () => {
      const world = await erasureWorld(make, { ids: ["live"] });
      const jobId = await world.opened(ABANDONED);
      expect(await world.look(jobId)).toEqual(WAITING);
      await world.clock.advance(seconds(10));

      const { report, after } = await answered(world);

      expect(report.status).toBe(EraseStatus.Completed);
      expect(after).toBe(seconds(30));
    });

    it("an erasing job with no markedAt stored waits a full lease from the look that finds it", async () => {
      const { backend, clock, look } = await erasureWorld(make, { ids: ["live"], end: seconds(0) });
      await backend.leases.markErased({ tenantId: "default", rootExecutionId: "live" });
      await backend.leases.openErasure({
        jobId: "job-no-mark",
        selector: { kind: ErasureKind.Owner, tenantId: "default", ownerId: "ann" },
        options: JSON.stringify(ABANDONED),
      });
      const claimed = await backend.leases.claimErasure("job-no-mark", seconds(60));
      if (claimed === undefined) throw new Error("expected claim");
      await backend.leases.saveErasureState(
        claimed,
        {
          status: ErasureStatus.Erasing,
          state: JSON.stringify({ cancelled: 0, stores: {}, unfinishedUndo: [] }),
        },
        seconds(0),
      );
      expect((await look("job-no-mark"))[0]).toBe(EraseStatus.Running);
      await clock.advance(seconds(60));
      expect((await look("job-no-mark"))[0]).toBe(EraseStatus.Completed);
    });
  },
);
