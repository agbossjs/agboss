/**
 * #1614 AC4: a cancel bound to a hold (#1552) is about one held tree: it never reaches a root that waits in the queue,
 * whose thread it names, and a stop of a thread that has only a queued root answers for that root.
 */
import { describe, expect } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { testWith } from "../../src/testing/index.js";
import { JobSearchApplication, SearchStart } from "./fixtures/run-input.workflow.js";

const test = testWith(JobSearchApplication, { instances: [{ role: ExecutionRole.Api }] });

describe("#1614 AC4: cancel and stop of a thread with a queued root", () => {
  test("AC4: a cancel bound to another root's hold leaves the queued root queued", async ({
    apps,
  }) => {
    const [app] = apps;
    if (app === undefined) throw new Error("an instance");
    await app.ready();
    const queue = app.resolve(RootExecutionQueueRepository);
    // an Api instance claims nothing: the root stays queued
    const root = await app.enqueue(SearchStart, { text: "find", limit: 3 } as never);

    const options = { heldBy: { rootExecutionId: "another-root", holdEpoch: 1 } } as never;
    await app.cancel(root.threadId, options);

    const row = await queue.findByTenantIdAndExecutionId("default", root.executionId);
    expect(row).toBeDefined();
    expect(row?.status).not.toBe("cancelled");
  });

  test("AC4: a stop of a thread whose only root is queued answers that it ended it: stopped", async ({
    apps,
  }) => {
    const [app] = apps;
    if (app === undefined) throw new Error("an instance");
    await app.ready();
    const root = await app.enqueue(SearchStart, { text: "find", limit: 3 } as never);

    expect(await app.stop(root.threadId)).toEqual({ state: "stopped" });
  });
});
