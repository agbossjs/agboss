/**
 * #1614 AC1/AC4: what an `Ingress` instance may do to a tree it never holds. `cancel` and `stop` write the durable request and a
 * worker's recovery sweep ends the resting tree; `unpause` is refused (`ExecutionError.RoleForbidden`) because it would run
 * the tree in this process; `eraseData` opens the job — blocking new work at once — and a worker's sweep runs it.
 */
import { beforeEach, describe, expect } from "vitest";
import { EraseStatus } from "../../src/app/erase-types.js";
import { until } from "../helpers/until.js";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { ExecutionError } from "../../src/index.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { ExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { CANCEL_REQUEST_KEY } from "../../src/app/interrupt-requests.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import {
  Apply,
  JobSearchApplication,
  resetSeen,
  SearchStart,
  Searcher,
  ShortlistDto,
} from "./fixtures/run-input.workflow.js";

const test = testWith(JobSearchApplication, {
  instances: [
    { role: ExecutionRole.Api },
    { role: ExecutionRole.Ingress },
    { role: ExecutionRole.Worker },
  ],
});

beforeEach(resetSeen);

function instancesOf(apps: readonly TestApp[]) {
  const [api, ingress, worker] = apps;
  if (api === undefined || ingress === undefined || worker === undefined)
    throw new Error("the test runs three instances");
  return { api, ingress, worker };
}

const statusOf = async (app: TestApp, executionId: string) =>
  (await app.resolve(ExecutionRecordRepository).findByTenantIdAndRunId("default", executionId))
    ?.status;

describe("#1614 an Ingress instance's controls", () => {
  test("AC1: cancel of a paused tree on an Ingress writes the request and holds no lease; a worker's sweep ends the tree cancelled", async ({
    apps,
    clock,
    mockModel,
  }) => {
    const { api, ingress, worker } = instancesOf(apps);
    mockModel(Searcher).thenReturn(callTool(Apply, { text: "job 1" }));
    const paused = await execute(api, SearchStart, { text: "apply", limit: 7 });
    expect(paused.status).toBe(ExecutionStatus.Paused);

    expect(await ingress.cancel(paused.threadId)).toEqual({ cancelled: true, isUndoPending: true });

    const tree = { tenantId: "default", rootExecutionId: paused.executionId };
    expect(await ingress.resolve(ExecutionLeaseRepository).isCancelRequested(tree)).toBe(true);
    // nothing was undone here: the tree still rests until a worker takes it
    expect(await statusOf(ingress, paused.executionId)).toBe("paused");
    await worker.ready();
    await clock.advance(seconds(31));
    await expect.poll(() => statusOf(worker, paused.executionId)).toBe("cancelled");
  });

  test("AC1: stop of a paused tree on an Ingress answers stopping; a worker's sweep ends the tree stopped", async ({
    apps,
    clock,
    mockModel,
  }) => {
    const { api, ingress, worker } = instancesOf(apps);
    mockModel(Searcher).thenReturn(callTool(Apply, { text: "job 1" }));
    const paused = await execute(api, SearchStart, { text: "apply", limit: 7 });

    expect(await ingress.stop(paused.threadId)).toEqual({ state: "stopping" });

    expect(await statusOf(ingress, paused.executionId)).toBe("paused");
    await worker.ready();
    await clock.advance(seconds(31));
    await expect.poll(() => statusOf(worker, paused.executionId)).toBe("stopped");
  });

  test("AC1: unpause on an Ingress is refused with RoleForbidden before anything is read; steer with unpause too", async ({
    apps,
    mockModel,
  }) => {
    const { api, ingress } = instancesOf(apps);
    mockModel(Searcher).thenReturn(callTool(Apply, { text: "job 1" }));
    const paused = await execute(api, SearchStart, { text: "apply", limit: 7 });

    await expect(ingress.unpause(paused.threadId)).rejects.toMatchObject({
      code: "execution.role-forbidden",
      role: ExecutionRole.Ingress,
      operation: "unpause",
    });
    await expect(
      ingress.steer(paused.threadId, {
        actor: { id: "operator" },
        instruction: "go on",
        unpause: true,
      }),
    ).rejects.toBeInstanceOf(ExecutionError.RoleForbidden);
  });

  test("AC1: steer without unpause on an Ingress is not refused for its role, with unpause false too", async ({
    apps,
    mockModel,
  }) => {
    const { api, ingress } = instancesOf(apps);
    mockModel(Searcher).thenReturn(callTool(Apply, { text: "job 1" }));
    const paused = await execute(api, SearchStart, { text: "apply", limit: 7 });
    const actor = { id: "operator" };

    const plain = await ingress.steer(paused.threadId, { actor, instruction: "go on" });
    const kept = await ingress.steer(paused.threadId, {
      actor,
      instruction: "and on",
      unpause: false,
    });

    expect(plain.steerId).toBeDefined();
    expect(kept.steerId).toBeDefined();
  });

  test("AC4: eraseData on an Ingress opens the job and answers running; a worker's sweep finishes it", async ({
    apps,
    clock,
  }) => {
    const { api, ingress, worker } = instancesOf(apps);
    // an instance's role is the one of the instance built so far: the api first, the ingress after it
    await api.ready();
    await ingress.ready();
    const queued = await ingress.enqueue(SearchStart, { text: "find", limit: 3 } as never);

    const report = await ingress.eraseData({ tenantId: "default", threadId: queued.threadId });

    expect(report.status).toBe("running");
    // the block is on from this moment: a new root on the thread is refused
    await expect(
      ingress.enqueue(SearchStart, { text: "again", limit: 3 } as never, {
        threadId: queued.threadId,
      }),
    ).rejects.toMatchObject({ code: "execution.erasure-in-progress" });
    await worker.ready();
    // one look of the sweep erases, and a later one completes: the holders of the trees have a lease to stop
    const queue = ingress.resolve(RootExecutionQueueRepository);
    await until(async () => {
      await clock.advance(seconds(31));
      return (await ingress.erasureStatus(report.jobId))?.status === EraseStatus.Completed;
    }, "the sweep completes the erasure");
    expect(await queue.findByTenantIdAndExecutionId("default", queued.executionId)).toBeUndefined();
  });
  test("AC1: a cancel on an Ingress writes why it was asked with the request", async ({
    apps,
    mockModel,
  }) => {
    const { api, ingress } = instancesOf(apps);
    mockModel(Searcher).thenReturn(callTool(Apply, { text: "job 1" }));
    const paused = await execute(api, SearchStart, { text: "apply", limit: 7 });
    await ingress.ready();
    const tree = { tenantId: "default", rootExecutionId: paused.executionId };

    expect(await ingress.cancel(paused.threadId, { reason: "wrong job" })).toEqual({
      cancelled: true,
      isUndoPending: true,
    });

    const request = await ingress
      .resolve(ExecutionTreeRepository)
      .findByIdInTree(tree, CANCEL_REQUEST_KEY);
    expect(JSON.stringify(request)).toContain("wrong job");
    expect(await ingress.resolve(ExecutionLeaseRepository).isCancelRequested(tree)).toBe(true);
  });

  test("AC1: a stop on an Ingress writes a stop request and no cancel mark", async ({
    apps,
    mockModel,
  }) => {
    const { api, ingress } = instancesOf(apps);
    mockModel(Searcher).thenReturn(callTool(Apply, { text: "job 1" }));
    const paused = await execute(api, SearchStart, { text: "apply", limit: 7 });
    await ingress.ready();
    const tree = { tenantId: "default", rootExecutionId: paused.executionId };
    const leases = ingress.resolve(ExecutionLeaseRepository);

    expect(await ingress.stop(paused.threadId, { reason: "hold it" })).toEqual({
      state: "stopping",
    });

    expect(await leases.stopOf(tree)).toBeDefined();
    expect(await leases.isCancelRequested(tree)).toBe(false);
  });

  test("AC1: a cancel on an Ingress of a thread whose root has ended asks nobody", async ({
    apps,
    mockModel,
  }) => {
    const { api, ingress } = instancesOf(apps);
    mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
    const done = await execute(api, SearchStart, { text: "find", limit: 3 });
    const tree = { tenantId: "default", rootExecutionId: done.executionId };

    expect(await ingress.cancel(done.threadId)).toEqual({ cancelled: false, isUndoPending: false });

    expect(await ingress.resolve(ExecutionLeaseRepository).isCancelRequested(tree)).toBe(false);
  });
});
