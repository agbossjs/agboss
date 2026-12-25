/**
 * #1616: a step of an isolated child has entered its lease and waits for the slot of its process, which another process has. What an
 * operator asks of the tree meanwhile holds for that step: found by the child's own watch over its tree, it does not start once the slot
 * is given. By the real lease, watch and slots on a fixed `VirtualClock`.
 */
import { NO_LOSS } from "../../src/testing/contracts/lease-taker.js";
import { TEST_TAKE } from "../helpers/lease-take.js";
import { describe, expect, it, vi } from "vitest";
import { executionLeasesOf } from "../../src/app/execution-leases.js";
import {
  CANCEL_REQUEST_KEY,
  InterruptKind,
  requestValueOf,
} from "../../src/app/interrupt-requests.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { ExecutionPausedError, ExecutionStoppedError } from "../../src/app/lease-stopped.js";
import { watchRunningChild } from "../../src/app/remote/child-watch.js";
import { ForkPermit, ForkStepSlots } from "../../src/app/remote/fork-permit.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { inTreeSlot, type TreeSlotSite } from "../../src/flow/runtime/step-frame.js";
import type { QueuedChildExecution } from "../../src/infrastructure/child-execution-queue.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { VirtualClock } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { until } from "../helpers/until.js";

const ROOT = { tenantId: "default", rootExecutionId: "root-1" };
const ROW: QueuedChildExecution = {
  ...ROOT,
  executionId: "child-1",
  parentExecutionId: "root-1",
  rootWorkflow: "root",
  workflow: "child",
  depth: 2,
  status: ExecutionRecordStatus.Running,
  run: "{}",
  queuedAt: new Date(0),
};

/** The child's step, waiting for the slot of its process under the child's lease and watch. */
async function waitingStep() {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  const application = applicationContextOf({
    ...{ name: "waiting-step", version: "1.0.0", instanceId: "instance-1" },
    ...{ startedAt: clock.now(), profiles: ["test"] },
  });
  const store = new InMemoryExecutionLeaseRepository(storeClockOf(clock), application, database);
  const leases = executionLeasesOf(store, clock, NO_LOSS);
  const trees = new InMemoryExecutionTreeRepository(database);
  const lease = await leases.hold(
    { ...ROOT, rootExecutionId: ROW.executionId },
    undefined,
    TEST_TAKE,
  );
  const rows: { current: QueuedChildExecution | undefined } = { current: ROW };
  const queue = { findByTenantIdAndExecutionId: () => Promise.resolve(rows.current) } as never;
  const stop = new AbortController();
  // the root runs: nothing here ends it (#1892)
  const records = { findByTenantIdAndRunId: () => Promise.resolve(undefined) };
  const parts = { clock, queue, trees, leases, records };
  const watching = watchRunningChild(parts, ROW, stop, lease);

  const permit = new ForkPermit(() => undefined);
  permit.waits(true);
  const instance = new ForkStepSlots(1, clock, permit);
  const tree = { release: vi.fn() };
  const slots = {
    slotsOf: () => ({ take: () => Promise.resolve(tree) }),
    limitsOf: () => ({ maxConcurrency: 5 }),
    ...{ steps: undefined, instance },
  };
  const watch = { enter: vi.fn(), leave: vi.fn() };
  const site: TreeSlotSite = {
    execution: {
      executionId: ROW.executionId,
      workflow: { type: {} },
      signal: AbortSignal.any([stop.signal, lease.signal]),
      lease,
    },
    ...{ step: {}, slots, watch, config: undefined, graph: { nodes: new Map() } },
    node: { id: "pay-action", kind: ComponentKind.Action, component: "PayAction" },
    state: { runId: ROW.executionId, path: [] },
  } as never;
  const work = vi.fn(() => Promise.resolve("paid"));
  const step = inTreeSlot(site, work);
  void step.catch(() => undefined);
  await until(() => watch.enter.mock.calls.length === 1, "the step waits for the slot");

  const end = async (): Promise<void> => {
    stop.abort();
    await watching;
    await lease.release();
  };
  return { clock, leases, trees, rows, permit, instance, tree, step, work, end };
}
type Waiting = Awaited<ReturnType<typeof waitingStep>>;

const asked = (kind: InterruptKind, mode?: InterruptMode) =>
  requestValueOf({ kind, mode, requestedAt: new Date(0).toISOString(), ownerId: null });

describe("a step that waits for the slot of its process", () => {
  it.each([
    {
      what: "a stop after its step",
      ask: ({ trees }: Waiting) =>
        trees.saveIfAbsentInTree(
          ROOT,
          CANCEL_REQUEST_KEY,
          asked(InterruptKind.Stop, InterruptMode.AfterStep),
        ),
      error: ExecutionStoppedError,
    },
    {
      what: "a pause after its step",
      ask: ({ leases }: Waiting) => leases.requestPause(ROOT, { mode: InterruptMode.AfterStep }),
      error: ExecutionPausedError,
    },
    {
      what: "a cancel",
      ask: ({ trees }: Waiting) =>
        trees.saveIfAbsentInTree(ROOT, CANCEL_REQUEST_KEY, asked(InterruptKind.Cancel)),
      error: ExecutionCancelledError,
    },
    {
      what: "the erasure of its tree",
      ask: ({ rows }: Waiting) => {
        rows.current = undefined;
        return Promise.resolve();
      },
      error: ExecutionCancelledError,
    },
  ])("does not start after $what, and gives its slots back", async ({ ask, error }) => {
    const waiting = await waitingStep();

    await ask(waiting);
    await waiting.clock.advance(seconds(10));
    waiting.permit.given(1);

    await expect(waiting.step).rejects.toBeInstanceOf(error);
    expect(waiting.work).not.toHaveBeenCalled();
    expect(waiting.instance.busySlots()).toBe(0);
    expect(waiting.tree.release).toHaveBeenCalledOnce();
    await waiting.end();
  });

  it("starts once the slot is given when nobody asked for anything", async () => {
    const waiting = await waitingStep();

    await waiting.clock.advance(seconds(10));
    waiting.permit.given(1);

    await expect(waiting.step).resolves.toBe("paid");
    await waiting.end();
  });
});
