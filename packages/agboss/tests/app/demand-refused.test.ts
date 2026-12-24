/**
 * #786: work a worker looked at and did not do never stays due as it was — after its pass no row is demand that it has just
 * refused, so its pool can rest; a build that may do the work still sees it.
 */
import { describe, expect } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { PauseNoticeKind } from "../../src/infrastructure/pause-notices.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { definedOf } from "../../src/infrastructure/clock.js";
import { execute } from "../helpers/flow.js";
import { logged, resetLogged } from "../helpers/log.js";
import { settle } from "./fixtures/fence-takeover.js";
import { LoggedJobSearchApplication } from "./fixtures/logged-job-search.application.js";
import { Apply, Searcher, SearchStart, ShortlistDto } from "./fixtures/run-input.workflow.js";

const TENANT = "default";
const INPUT = { text: "apply", limit: 7 };
type Apps = readonly [api: TestApp, ingress: TestApp, worker: TestApp];

const test = testWith(LoggedJobSearchApplication, {
  instances: [
    { role: ExecutionRole.Api },
    { role: ExecutionRole.Ingress },
    { role: ExecutionRole.Worker },
  ],
});

/** The worker started, and its sweeps and looks run until each has seen the work. */
async function swept(clock: VirtualClock, worker: TestApp): Promise<void> {
  await worker.ready();
  for (let sweep = 0; sweep < 6; sweep += 1) {
    await clock.advance(seconds(31));
    await settle();
  }
}

/** A root that runs under nobody's lease and that a newer build, which no instance here is, took last. */
async function takenByNext(api: TestApp, clock: VirtualClock) {
  const { executionId } = await execute(api, SearchStart, INPUT);
  const records = api.resolve(ExecutionRecordRepository);
  const taken = definedOf(await records.builds.executionBuild(TENANT, executionId), "a build");
  const { application } = taken;
  const next = await records.builds.registerBuild({
    ...{ application, buildId: "next", snapshotHash: "other" },
    ...{ snapshotFormatVersion: 1, payload: "{}", workflowConfigs: {} },
  });
  const at = clock.now().getTime();
  const stamp = { application, tenantId: TENANT, rootExecutionId: executionId, build: next, at };
  await records.builds.stampExecution(stamp);
  const record = definedOf(await records.findByTenantIdAndRunId(TENANT, executionId), "a record");
  const running = { ...record, status: ExecutionRecordStatus.Running };
  await records.completeIfStatus(record.id, ExecutionRecordStatus.Paused, running);
  return { records, executionId, threadId: record.threadId };
}

const refusals = () => logged.filter((entry) => entry.code === "wake.work-refused");

describe("#786: a pool rests once its worker refused the work", () => {
  test("a running root a newer build took last (a rollback): the newer build's demand, no longer this one's", async ({
    apps,
    clock,
    mockModel,
  }) => {
    resetLogged();
    mockModel(Searcher)
      .thenReturn(callTool(Apply, { text: "job" }))
      .thenReturnAlways(replyWith(ShortlistDto, { text: "Applied." }));
    const [api, ingress, worker] = apps as Apps;
    await api.ready();
    await ingress.ready();
    const { records, executionId } = await takenByNext(api, clock);
    expect((await ingress.readClusterDemand()).unleasedRunningRoots).toBe(1);

    await swept(clock, worker);

    expect((await ingress.readClusterDemand()).totalWakeDemand).toBe(0);
    expect((await ingress.readClusterDemand({ buildId: "next" })).unleasedRunningRoots).toBe(1);
    const left = await records.findByTenantIdAndRunId(TENANT, executionId);
    expect(left?.status).toBe(ExecutionRecordStatus.Running);
    expect(refusals()).toHaveLength(1);
  });

  test("a stop ends the root on any build: it is not left to the build that took it last", async ({
    apps,
    clock,
    mockModel,
  }) => {
    resetLogged();
    mockModel(Searcher)
      .thenReturn(callTool(Apply, { text: "job" }))
      .thenReturnAlways(replyWith(ShortlistDto, { text: "Applied." }));
    const [api, ingress, worker] = apps as Apps;
    await api.ready();
    await ingress.ready();
    const { records, executionId, threadId } = await takenByNext(api, clock);
    await ingress.stop(threadId, {});
    expect((await ingress.readClusterDemand()).unleasedRunningRoots).toBe(1);

    await swept(clock, worker);

    const left = await records.findByTenantIdAndRunId(TENANT, executionId);
    expect(left?.status).toBe(ExecutionRecordStatus.Stopped);
    expect((await ingress.readClusterDemand()).totalWakeDemand).toBe(0);
    expect(refusals()).toEqual([]);
  });

  test("a queued root a newer build accepted: it waits for that build and stays queued", async ({
    apps,
    clock,
  }) => {
    resetLogged();
    const [api, ingress, worker] = apps as Apps;
    await api.ready();
    await ingress.ready();
    const { executionId } = await ingress.enqueue(SearchStart, INPUT as never);
    const queue = ingress.resolve(RootExecutionQueueRepository);
    const row = definedOf(await queue.findByTenantIdAndExecutionId(TENANT, executionId), "a row");
    await queue.withdrawQueuedByExecutionId(TENANT, executionId);
    await queue.enqueue({ ...row, buildId: "next", buildSequence: 99, snapshotHash: "other" });
    expect((await ingress.readClusterDemand()).queuedRoots).toBe(1);

    await swept(clock, worker);

    expect((await ingress.readClusterDemand()).totalWakeDemand).toBe(0);
    const left = await queue.findByTenantIdAndExecutionId(TENANT, executionId);
    expect(left?.status).toBe(ExecutionRecordStatus.Queued);
    expect(refusals()).toHaveLength(1);
  });

  test("a notice to a listener no build lists", async ({ apps, clock, mockModel }) => {
    resetLogged();
    mockModel(Searcher).thenReturn(callTool(Apply, { text: "job" }));
    const [api, ingress, worker] = apps as Apps;
    await api.ready();
    await ingress.ready();
    const { executionId } = await execute(api, SearchStart, INPUT);
    const pauses = api.resolve(PausedExecutionRepository);
    const [pause] = await pauses.findAllByTenantIdAndRootExecutionId(TENANT, executionId);
    const { pauseId } = definedOf(pause, "a pause");
    await pauses.noticeOnceByTenantIdAndPauseId(
      TENANT,
      pauseId,
      PauseNoticeKind.JoinFailed,
      {},
      clock.now(),
      { listeners: ["gone"] },
    );
    expect((await ingress.readClusterDemand()).duePauseActions).toBe(1);

    await swept(clock, worker);

    expect((await ingress.readClusterDemand()).totalWakeDemand).toBe(0);
    expect(refusals()).toHaveLength(1);
  });
});
