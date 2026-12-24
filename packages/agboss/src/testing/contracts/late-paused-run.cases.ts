import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { usd } from "../../units/index.js";
import { pausedRunOf } from "./paused-execution-data.js";
import type { DemandWorld } from "./wake-demand-world.js";

/**
 * The paused run of an instance that came late (#1889): it froze between its record's write and its paused run's, another
 * instance ended its tree or a newer run of the thread rests meanwhile. The row is the thread's one, so a late save would
 * put the newer run's question out of sight. These cases need the records beside the pauses, so they stand with the wake
 * demand, whose target has both.
 */

const THREAD = "thread-1";
const TENANT = "default";

/** Appends the record of one run of the thread; its end is written by the function it returns. */
async function begun(
  { stores: { records } }: DemandWorld,
  runId: string,
  status: ExecutionRecordStatus = ExecutionRecordStatus.Paused,
): Promise<(status: ExecutionRecordStatus) => Promise<void>> {
  const workflow = "order-workflow";
  const threadId = await records.createThread({ workflow, tenantId: TENANT, threadId: THREAD });
  const outcome = { replyWith: "", stopReason: "", route: [], steps: [], costUsd: usd(0) };
  const { id } = await records.append({
    ...{ runId, threadId, tenantId: TENANT, workflow, task: "refund order 7", ...outcome, status },
    promptVersion: "p1",
    modelVersion: "m1",
    replayOf: null,
    configVersion: "1.0.0",
    configHash: "hash",
  });
  return async (end) => {
    expect(await records.completeIfStatus(id, status, { ...outcome, status: end })).toBe(true);
  };
}

const ENDS = [
  ExecutionRecordStatus.Answered,
  ExecutionRecordStatus.Guarded,
  ExecutionRecordStatus.Failed,
  ExecutionRecordStatus.Stopped,
  ExecutionRecordStatus.Cancelled,
] as const;

/** The world of the running case, and its thread's one paused run. */
interface LateSaves {
  readonly world: () => DemandWorld;
  readonly save: (runId: string) => Promise<void>;
  readonly keptRun: () => Promise<string | undefined>;
}

/** A late save that is not kept: its tree is over, or a newer run rests on the thread. */
function registerRefusedSaves(at: LateSaves): void {
  for (const status of ENDS)
    it(`of a tree that ended meanwhile (${status}) is not kept`, async () => {
      const end = await begun(at.world(), "run-1");
      await end(status);

      await at.save("run-1");

      expect(await at.keptRun()).toBeUndefined();
    });

  it("of an ended tree leaves the newer run that rests on the thread", async () => {
    const end = await begun(at.world(), "run-1");
    await end(ExecutionRecordStatus.Cancelled);
    await begun(at.world(), "run-2");
    await at.save("run-2");

    await at.save("run-1");

    expect(await at.keptRun()).toBe("run-2");
  });

  it("of a tree still at rest leaves the newer run that rests on the thread", async () => {
    await begun(at.world(), "run-1");
    await begun(at.world(), "run-2");
    await at.save("run-2");

    await at.save("run-1");

    expect(await at.keptRun()).toBe("run-2");
  });
}

/** A save that is kept: the thread's newest run's, or one no newer run rests beside. */
function registerKeptSaves(at: LateSaves): void {
  it("of a newer run replaces the older one's, at rest or over, and its own", async () => {
    await begun(at.world(), "run-1");
    await at.save("run-1");
    const end = await begun(at.world(), "run-2");
    await at.save("run-2");
    await at.save("run-2");
    expect(await at.keptRun()).toBe("run-2");

    await end(ExecutionRecordStatus.Cancelled);
    await begun(at.world(), "run-3");
    await at.save("run-3");

    expect(await at.keptRun()).toBe("run-3");
  });

  it("replaces the row a newer run left when it ended", async () => {
    await begun(at.world(), "run-1");
    const end = await begun(at.world(), "run-2");
    await at.save("run-2");
    await end(ExecutionRecordStatus.Cancelled);

    await at.save("run-1");

    expect(await at.keptRun()).toBe("run-1");
  });

  for (const status of [ExecutionRecordStatus.Queued, ExecutionRecordStatus.Running])
    it(`of a tree at work (${status}) is kept`, async () => {
      await begun(at.world(), "run-1", status);

      await at.save("run-1");

      expect(await at.keptRun()).toBe("run-1");
    });

  it("with no record of its tree is kept", async () => {
    await at.save("run-1");

    expect(await at.keptRun()).toBe("run-1");
  });
}

/** Registers the cases over the worlds `open` gives. */
export function registerLatePausedRuns(open: () => Promise<DemandWorld>): void {
  describe("#1889: a paused run saved late", () => {
    let world: DemandWorld;
    beforeEach(async () => {
      world = await open();
    });
    afterEach(() => world.close());

    const at: LateSaves = {
      world: () => world,
      save: (runId) => world.stores.pausedExecutions.save(pausedRunOf(THREAD, runId)),
      keptRun: async () =>
        (await world.stores.pausedExecutions.findByTenantIdAndThreadId(TENANT, THREAD))?.run.runId,
    };
    registerRefusedSaves(at);
    registerKeptSaves(at);
  });
}
