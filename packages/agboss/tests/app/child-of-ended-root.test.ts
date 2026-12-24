/**
 * #1892 end to end: a child at work on an instance, its root's record ended with nothing else of the tree removed. The child's
 * step is stopped at the next look, and a child still queued starts none. Two instances on in-memory stores.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ChildExecutionQueueRepository, ExecutionRecordRepository } from "../../src/index.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { testWith } from "../../src/testing/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { bothReady, childOf, item, leaseRowOf, statusOf } from "./fixtures/finished-work.js";
import {
  openGate,
  RemoteChildYieldApplication,
  resetYield,
  YieldOneWorkflowStart,
  yieldSeen,
} from "./fixtures/remote-child-yield.workflow.js";

/** How often the child may be claimed again before the test cuts the loop. */
const ROUNDS = 10;
const test = testWith(RemoteChildYieldApplication, { instances: 2 });
beforeEach(resetYield);
afterEach(() => {
  openGate();
  vi.restoreAllMocks();
});

/** What each look and the start read of the root's record, as the dead instance left it; the way back. */
function rootReadAs(apps: readonly TestApp[], status: ExecutionRecordStatus): () => void {
  const reads = apps.map((app) => {
    const records = app.resolve(ExecutionRecordRepository);
    const find = records.findByTenantIdAndRunId.bind(records);
    return vi
      .spyOn(records, "findByTenantIdAndRunId")
      .mockImplementation(async (tenantId, runId) => {
        const record = await find(tenantId, runId);
        return record === undefined ? undefined : { ...record, status };
      });
  });
  return () => {
    for (const read of reads) read.mockRestore();
  };
}

/** Lets the waiting parent, alive here, finish: its child is taken again and passes the gate. */
async function finished(call: Promise<unknown>, clock: VirtualClock): Promise<void> {
  let isOver = false;
  void call.then(() => {
    isOver = true;
  });
  openGate();
  await until(async () => {
    await clock.advance(seconds(1));
    return isOver;
  }, "the parent to end");
}

describe("#1892: a child does not outlive its root", () => {
  test("its step at work is stopped at the next look, its lease given back, its row left running for the sweep", async ({
    apps,
    clock,
  }) => {
    const [a] = await bothReady(apps);
    const call = execute(a, YieldOneWorkflowStart, item("gate-1")).catch((error: unknown) => error);
    await until(() => yieldSeen.runs.length === 1, "the child to be at work");
    const child = childOf(a);
    expect(statusOf(a, child)).toBe("running");

    const readAsStored = rootReadAs(apps, ExecutionRecordStatus.Failed);
    await clock.advance(seconds(11));
    const seen = new Set<string | undefined>();
    await until(() => {
      seen.add(statusOf(a, child));
      return leaseRowOf(a, child.executionId)?.released === true;
    }, "the child's lease to be given back");
    // the parent still waits, and the sweep passes three times
    for (let second = 0; second < 90; second += 1) {
      await clock.advance(seconds(1));
      seen.add(statusOf(a, child));
    }

    // never ended as failed: the sweep looks at the open children only
    expect([...seen]).toEqual(["running"]);
    expect(yieldSeen.runs).toHaveLength(1);
    readAsStored();
    await finished(call, clock);
  });

  test("a parent that waits on does not have it put back and claimed again, round after round", async ({
    apps,
    clock,
  }) => {
    const [a] = await bothReady(apps);
    const call = execute(a, YieldOneWorkflowStart, item("gate-4")).catch((error: unknown) => error);
    await until(() => yieldSeen.runs.length === 1, "the child to be at work");
    const child = childOf(a);
    let claims = 0;
    for (const app of apps) {
      const queue = app.resolve(ChildExecutionQueueRepository);
      const claim = queue.claimFirstByStatusQueuedOrderByDepthDesc.bind(queue);
      vi.spyOn(queue, "claimFirstByStatusQueuedOrderByDepthDesc").mockImplementation(
        async (eligibility) => {
          // a round without an end is cut here, for the assertion to tell it
          const row = claims < ROUNDS ? await claim(eligibility) : undefined;
          if (row !== undefined) claims += 1;
          return row;
        },
      );
    }

    const readAsStored = rootReadAs(apps, ExecutionRecordStatus.Failed);
    await clock.advance(seconds(11));
    await until(
      () => leaseRowOf(a, child.executionId)?.released === true,
      "the child's lease to be given back",
    );
    for (let round = 0; round < 50 * ROUNDS; round += 1)
      await new Promise((resolve) => setImmediate(resolve));

    expect(claims).toBe(0);
    readAsStored();
    await finished(call, clock);
  });

  test("a child still queued when its root ended starts no step", async ({ apps, clock }) => {
    const [a] = await bothReady(apps);
    const queues = apps.map((app) => app.resolve(ChildExecutionQueueRepository));
    const claims = queues.map((queue) =>
      vi.spyOn(queue, "claimFirstByStatusQueuedOrderByDepthDesc").mockResolvedValue(undefined),
    );
    const controller = new AbortController();
    const call = execute(a, YieldOneWorkflowStart, item("gate-2"), {
      signal: controller.signal,
    }).catch((error: unknown) => error);
    await until(() => hasChild(a), "the child to be queued");
    const child = childOf(a);

    rootReadAs(apps, ExecutionRecordStatus.Failed);
    for (const claim of claims) claim.mockRestore();
    await clock.advance(seconds(31));

    expect(statusOf(a, child)).not.toBe("queued");
    expect(yieldSeen.runs).toEqual([]);
    controller.abort();
    await call;
  });
});

describe("#1892: a child whose tree cannot be read", () => {
  test("stores that throw at every look: the child is handed over, taken again, never ended", async ({
    apps,
    clock,
  }) => {
    const [a] = await bothReady(apps);
    const call = execute(a, YieldOneWorkflowStart, item("gate-3")).catch((error: unknown) => error);
    await until(() => yieldSeen.runs.length === 1, "the child to be at work");
    const child = childOf(a);
    const reads = apps.map((app) =>
      vi
        .spyOn(app.resolve(ExecutionRecordRepository), "findByTenantIdAndRunId")
        .mockImplementation(() => {
          throw new Error("the database is locked");
        }),
    );

    // less than 29 s after the claim the child is at work; then it stops, and its waiting parent has it taken again
    const seen = new Set<string | undefined>();
    for (let second = 0; second < 25; second += 1) await clock.advance(seconds(1));
    expect(yieldSeen.runs).toHaveLength(1);
    await until(async () => {
      seen.add(statusOf(a, child));
      await clock.advance(seconds(1));
      return yieldSeen.runs.length === 2;
    }, "the child to be handed over");

    // handed over, never ended: its row was open all the time
    expect([...seen].filter((status) => status !== "running" && status !== "queued")).toEqual([]);
    // a store that answers again: the child is taken over and ends
    for (const read of reads) read.mockRestore();
    await finished(call, clock);
    expect(yieldSeen.ends).toHaveLength(2);
  });
});

const hasChild = (app: TestApp): boolean => {
  try {
    return childOf(app).status === ExecutionRecordStatus.Queued;
  } catch {
    return false;
  }
};
