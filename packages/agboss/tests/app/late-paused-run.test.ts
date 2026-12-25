/**
 * #1889: the paused-run book of an instance that froze after its record's write. Another instance moved the thread on;
 * what the first one still writes changes nothing of the newer run's. In memory and on one SQLite file, two books each.
 */
import { afterEach, describe, expect, it } from "vitest";
import { pausedRunBook } from "../../src/app/paused-runs.js";
import { ExecutionStatus } from "../../src/app/types.js";
import type { AgentExecutionOutput } from "../../src/run/types.js";
import { pausedRunOf } from "../../src/testing/contracts/paused-execution-data.js";
import { demandWorldOf, type DemandWorld } from "../../src/testing/contracts/wake-demand-world.js";
import { plantTrees } from "../../src/testing/contracts/wake-demand-plant.js";
import { treeOf } from "../../src/testing/contracts/wake-demand-data.js";
import { sqliteErasureTarget } from "../infrastructure/contracts/erasure-world.js";
import { inMemoryWakeTarget } from "../infrastructure/contracts/wake-demand-world.js";

const THREAD = { tenantId: "default", threadId: "thread-shared" };
const VERSIONS = { workflowVersion: "1.0.0", configHash: "hash" };

const pausedRun = (runId: string): AgentExecutionOutput => pausedRunOf(THREAD.threadId, runId).run;
const finishedRun = (runId: string): AgentExecutionOutput => ({
  ...pausedRun(runId),
  status: ExecutionStatus.Finished,
  finish: "done",
  output: { text: "ok" },
});

for (const target of [inMemoryWakeTarget(), sqliteErasureTarget()])
  describe(`#1889: an instance that settles its run late (${target.name})`, () => {
    let world: DemandWorld;
    afterEach(() => world.close());

    const bookOf = () => {
      const { pausedExecutions: pauses, records } = world.stores;
      return pausedRunBook({ pauses, answers: records }, VERSIONS, world.clock);
    };

    it("a pause of a tree another instance ended leaves the newer run's question", async () => {
      world = await demandWorldOf(target);
      await plantTrees(
        world.stores,
        [treeOf("run-1", { record: "answered" }), treeOf("run-2", { record: "paused" })],
        world.clock,
      );
      const [frozen, other] = [bookOf(), bookOf()];
      await other.settle(pausedRun("run-2"));

      await frozen.settle(pausedRun("run-1"));

      expect((await other.find(THREAD))?.run.runId).toBe("run-2");
    });

    it("the end of a run removes its own paused run, never the newer run's", async () => {
      world = await demandWorldOf(target);
      const [frozen, other] = [bookOf(), bookOf()];
      await other.settle(pausedRun("run-2"));

      await frozen.settle(finishedRun("run-1"));
      expect((await other.find(THREAD))?.run.runId).toBe("run-2");

      await other.settle(finishedRun("run-2"));
      expect(await other.find(THREAD)).toBeUndefined();
    });
  });
