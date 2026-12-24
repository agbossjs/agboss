/**
 * #1616 B3, end to end on two instances with both caps at 1: a tree whose every level is a queued run ends at any depth, since a run
 * that waits for its children leaves them its place; a tenant's fan-out runs one child at a time and holds back neither another
 * tenant's root nor its children.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { RootExecutionQueueRepository } from "../../src/index.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { until } from "../helpers/until.js";
import { ItemResultDto, type ItemDto } from "../flow/runtime/fixtures/fan-out.workflow.js";
import { RemoteCountdownWorkflowStart } from "../flow/runtime/fixtures/remote-recursion.workflow.js";
import {
  CappedTreesApplication,
  PlainTreesApplication,
} from "./fixtures/capped-trees.application.js";
import { settle } from "./fixtures/fence-takeover.js";
import {
  openGate,
  resetYield,
  YieldOneWorkflowStart,
  YieldReviewerAgent,
  YieldReviewsWorkflowStart,
  yieldSeen,
} from "./fixtures/remote-child-yield.workflow.js";

const test = testWith(CappedTreesApplication, { instances: 2 });
const plainTest = testWith(PlainTreesApplication, { instances: 2 });

const item = (name: string): ItemDto => ({ name, delay: 0, outcome: "ok" });

async function bothReady(apps: readonly TestApp[]): Promise<TestApp> {
  const [first, second] = apps;
  if (first === undefined || second === undefined) throw new Error("the test runs two instances");
  await second.ready();
  await first.ready();
  return first;
}

const statusOf = async (app: TestApp, tenantId: string, executionId: string) => {
  const queue = app.resolve(RootExecutionQueueRepository);
  return (await queue.findByTenantIdAndExecutionId(tenantId, executionId))?.status;
};

/**
 * Until the root of `status` answered, the clock moved a second at a time and by `limit` at most: a parent and a look that yielded
 * read again each second, while the sweep that would hide a lost wake-up comes after thirty.
 */
async function endedWithin(
  clock: VirtualClock,
  limit: number,
  status: () => Promise<string | undefined>,
): Promise<void> {
  let moved = 0;
  await until(async () => {
    if ((await status()) === ExecutionRecordStatus.Answered) return true;
    await settle();
    if (moved < limit) await clock.advance(seconds(1));
    moved += 1;
    return false;
  }, "the tree's end");
}

beforeEach(() => {
  resetYield();
});

describe("#1616 B3: a cap of 1 deadlocks no tree", () => {
  test("a queued root whose child queues a child of its own ends, no sweep needed", async ({
    apps,
    clock,
  }) => {
    const app = await bothReady(apps);

    const root = await app.enqueue(RemoteCountdownWorkflowStart, { left: 2 } as never);
    await endedWithin(clock, 5, () => statusOf(app, "default", root.executionId));

    expect(await statusOf(app, "default", root.executionId)).toBe("answered");
  });
});

describe("#1616 B3: a tenant's fan-out stays within its cap and holds back no other tenant", () => {
  test("one child of the fan-out at a time; another tenant's tree ends meanwhile; then the fan-out does", async ({
    apps,
    clock,
    mockModel,
  }) => {
    mockModel(YieldReviewerAgent).respondWith(() => replyWith(ItemResultDto, { name: "gate" }));
    const app = await bothReady(apps);
    const items = ["gate-1", "gate-2", "gate-3"].map(item);
    const fanOut = await app.enqueue(YieldReviewsWorkflowStart, items as never);
    await until(() => yieldSeen.runs.length === 1, "the first child at its gate");

    const other = await app.enqueue(YieldOneWorkflowStart, item("quick") as never, {
      tenant: { tenantId: "acme" },
    });
    await until(
      async () =>
        (await statusOf(app, "acme", other.executionId)) === ExecutionRecordStatus.Answered,
      "the other tenant's tree",
    );
    await clock.advance(seconds(3));
    await settle();

    expect(yieldSeen.runs.map((run) => run.name)).toEqual(["gate", "quick"]);
    openGate();
    await endedWithin(clock, 10, () => statusOf(app, "default", fanOut.executionId));
    expect(yieldSeen.runs.filter((run) => run.name === "gate")).toHaveLength(3);
  });
});

describe("#1616: a wait for remote children costs a write only when the claims count what a tenant runs", () => {
  const marks = () => [
    vi.spyOn(InMemoryRootExecutionQueueRepository.prototype, "markWaitingForChildren"),
    vi.spyOn(InMemoryChildExecutionQueueRepository.prototype, "markWaitingForChildren"),
  ];
  /** A root whose child queues a child of its own, run to its end: the calls that marked a root's row and a child's. */
  async function marked(apps: readonly TestApp[], clock: VirtualClock): Promise<number[]> {
    const spies = marks();
    const app = await bothReady(apps);
    const root = await app.enqueue(RemoteCountdownWorkflowStart, { left: 2 } as never);
    await endedWithin(clock, 5, () => statusOf(app, "default", root.executionId));
    const calls = spies.map((spy) => spy.mock.calls.length);
    for (const spy of spies) spy.mockRestore();
    return calls;
  }

  plainTest(
    "without tenants and caps the tree ends and no row is marked",
    async ({ apps, clock }) => {
      expect(await marked(apps, clock)).toEqual([0, 0]);
    },
  );

  test("with a cap both the root and its child say when they wait and when they go on", async ({
    apps,
    clock,
  }) => {
    expect(await marked(apps, clock)).toEqual([2, 2]);
  });
});
