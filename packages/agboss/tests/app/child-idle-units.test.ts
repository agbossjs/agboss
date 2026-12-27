/**
 * #1882: whether no worker runs a claimed child (`childIdleOf`). It takes the child's lease as a worker does, so a worker that was lost
 * is told of, once, and gives it back. Over the in-memory stores and a virtual clock.
 */
import { describe, expect, it, vi } from "vitest";
import { executionLeasesOf, type AuditLogWriter } from "../../src/app/execution-leases.js";
import { lostEffectsOf } from "../../src/app/remote/child-losses.js";
import type { ChildTakeParts } from "../../src/app/remote/child-take.js";
import { childLossesOnly } from "../../src/app/root-loss-take.js";
import { childIdleOf } from "../../src/application/child-idle.js";
import { ExecutionObserverManager } from "../../src/core/observer-manager.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import type { QueuedChildExecution } from "../../src/infrastructure/child-execution-queue.repository.js";
import { InMemoryExecutionAuditLogRepository } from "../../src/infrastructure/in-memory-execution-audit-log.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { recordingLog } from "../helpers/log.js";
import { storeClockOf } from "../helpers/store-clock.js";

/** A child that the worker of "worker" claimed and holds; `isIdle` is the look of "parent". */
async function claimed() {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  const contextOf = (instanceId: string) =>
    applicationContextOf({
      name: "child-idle-application",
      version: "1.0.0",
      instanceId,
      startedAt: clock.now(),
      profiles: ["test"],
    });
  const leasesOf = (instanceId: string) =>
    new InMemoryExecutionLeaseRepository(storeClockOf(clock), contextOf(instanceId), database);
  const queueOf = (instanceId: string) =>
    new InMemoryChildExecutionQueueRepository(clock, contextOf(instanceId), database);
  const auditLog: AuditLogWriter = {
    repository: new InMemoryExecutionAuditLogRepository(database),
    observer: new ExecutionObserverManager([]),
    mask: (event) => Promise.resolve(event),
    log: recordingLog().log,
    clock,
    recording: import("../../src/app/audit-log.js"),
  };
  const child: QueuedChildExecution = {
    tenantId: "acme",
    executionId: "child-1",
    rootExecutionId: "root-1",
    parentExecutionId: "root-1",
    rootWorkflow: "root-workflow",
    workflow: "child-workflow",
    depth: 1,
    status: ExecutionRecordStatus.Queued,
    run: "{}",
    queuedAt: clock.now(),
  };
  const [worker, parent] = [leasesOf("worker"), leasesOf("parent")];
  const queue = queueOf("worker");
  await queue.saveIfAbsent(child);
  const row = await queue.claimFirstByStatusQueuedOrderByDepthDesc();
  const lease = await worker.acquire("acme", "child-1", seconds(30));
  if (row === undefined || lease === undefined) throw new Error("the worker has the child");
  const trees = new InMemoryExecutionTreeRepository(database);
  const parts: ChildTakeParts = {
    queue: queueOf("parent"),
    leases: executionLeasesOf(parent, clock, { events: auditLog, onLost: childLossesOnly }),
    ...{ trees, log: recordingLog().log },
    // this build does not have the child's workflow: what its worker had under way cannot be read
    registry: { depsOf: () => undefined },
    serde: {} as ChildTakeParts["serde"],
  };
  return {
    ...{ clock, worker, parent, queue, row, lease, trees },
    isIdle: childIdleOf(() => Promise.resolve(parts)),
    taken: () => database.executionAuditLog,
    lost: () => lostEffectsOf(parts, row),
  };
}

describe("whether no worker runs a claimed child (#1882)", () => {
  it("no while its worker holds the lease", async () => {
    const { isIdle, row, taken } = await claimed();

    expect(await isIdle(row)).toBe(false);
    expect(taken()).toEqual([]);
  });

  it("takes the lease with isReclaim=false (never as a takeover)", async () => {
    const childTake = await import("../../src/app/remote/child-take.js");
    const spy = vi.spyOn(childTake, "takeChildLease");
    const { isIdle, row } = await claimed();

    await isIdle(row);
    expect(spy).toHaveBeenCalledWith(expect.anything(), row, false);
    spy.mockRestore();
  });

  it("yes once the worker gave the lease back: it is free again, and nobody was lost", async () => {
    const { isIdle, row, worker, lease, taken } = await claimed();
    await worker.release(lease);

    expect(await isIdle(row)).toBe(true);
    expect(await isIdle(row)).toBe(true);
    expect(await worker.acquire("acme", "child-1", seconds(30))).toBeDefined();
    expect(taken()).toEqual([]);
  });

  it("yes after a worker that was lost, the takeover recorded once and what it had under way written down (#1850)", async () => {
    const { isIdle, row, clock, taken, lost } = await claimed();
    expect(await lost()).toEqual([]);
    await clock.advance(seconds(31));

    expect(await isIdle(row)).toBe(true);
    expect(await isIdle(row)).toBe(true);
    expect(taken()).toMatchObject([
      {
        ...{ tenantId: "acme", rootExecutionId: "root-1", executionId: "child-1" },
        ...{ holderInstanceId: "parent", previousHolderInstanceId: "worker", previousToken: 1 },
      },
    ]);
    expect(await lost()).toEqual([{ name: "child-workflow", executionId: "child-1", run: 1 }]);
  });

  it("no after a lost worker while the loss cannot be written down: the next look past the lease is told again (#1850)", async () => {
    const { isIdle, row, clock, trees, lost } = await claimed();
    await clock.advance(seconds(31));
    vi.spyOn(trees, "saveIfAbsentInTree").mockRejectedValueOnce(new Error("connection reset"));

    expect(await isIdle(row)).toBe(false);
    expect(await lost()).toEqual([]);
    await clock.advance(seconds(31));
    expect(await isIdle(row)).toBe(true);
    expect(await lost()).toHaveLength(1);
  });

  it("no for a claim that is over, no lease asked for: the parent reads the row again", async () => {
    const { isIdle, row, queue, worker, lease, parent } = await claimed();
    const acquire = vi.spyOn(parent, "acquire");
    await worker.release(lease);
    await queue.completeByTenantIdAndExecutionId("acme", "child-1", {
      status: ExecutionRecordStatus.Answered,
    });

    expect(await isIdle(row)).toBe(false);
    expect(acquire).not.toHaveBeenCalled();
  });

  it("no while the store does not answer; yes when only the release fails", async () => {
    const { isIdle, row, worker, lease, parent } = await claimed();
    await worker.release(lease);
    vi.spyOn(parent, "acquire").mockRejectedValueOnce(new Error("connection reset"));
    expect(await isIdle(row)).toBe(false);

    vi.spyOn(parent, "release").mockRejectedValueOnce(new Error("connection reset"));
    expect(await isIdle(row)).toBe(true);
  });
});
