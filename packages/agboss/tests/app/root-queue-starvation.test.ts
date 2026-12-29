/**
 * #1609: what does not stop the roots behind it: a queued child nobody here may claim, a root this instance cannot run.
 * The real queues of one instance, in memory and on SQLite, twenty minutes of the test's clock.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { QueuedRootEnd } from "../../src/app/queued-root-end.js";
import {
  startRootWorkers,
  type RootWorkerParts,
  type RootWorkers,
} from "../../src/app/remote/root-workers.js";
import { QueueFairnessWiring } from "../../src/app/remote/queue-fairness-wiring.js";
import { ChildPlacement } from "../../src/flow/child-placement.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import type { QueuedChildExecution } from "../../src/infrastructure/queued-child-execution.js";
import { SqliteChildExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { minutes, seconds } from "../../src/units/index.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { connectionTo, temporarySqlitePath } from "../infrastructure/contracts/store-kinds.js";

type Kind = "memory" | "sqlite";

const contextOf = (instanceId: string) =>
  applicationContextOf({
    name: "starvation",
    version: "1.0.0",
    instanceId,
    startedAt: new Date(0),
    profiles: ["test"],
  });

/** The two queues as each instance of one application sees them. */
function queuesOf(kind: Kind, clock: VirtualClock) {
  if (kind === "memory") {
    const database = new InMemoryDatabase();
    return (instanceId: string) => ({
      queue: new InMemoryRootExecutionQueueRepository(
        storeClockOf(clock),
        contextOf(instanceId),
        database,
      ),
      childQueue: new InMemoryChildExecutionQueueRepository(clock, contextOf(instanceId), database),
    });
  }
  const connection = connectionTo(temporarySqlitePath());
  return (instanceId: string) => ({
    queue: new SqliteRootExecutionQueueRepository(
      connection,
      storeClockOf(clock),
      contextOf(instanceId),
    ),
    childQueue: new SqliteChildExecutionQueueRepository(connection, clock, contextOf(instanceId)),
  });
}

const live: RootWorkers[] = [];
afterEach(async () => {
  await Promise.all(live.splice(0).map((workers) => workers.stop()));
});

const ANSWERED: QueuedRootEnd = { kind: "ended", status: ExecutionRecordStatus.Answered };

/** The root workers of `instanceId`; a root whose id begins with `bad` ends as `bad` says. */
function startedOn(
  queues: Pick<RootWorkerParts, "queue" | "childQueue">,
  clock: VirtualClock,
  over: Partial<RootWorkerParts> & { readonly bad?: QueuedRootEnd } = {},
) {
  const ran: string[] = [];
  const { bad = ANSWERED, ...parts } = over;
  live.push(
    startRootWorkers({
      ...queues,
      clock,
      records: {
        findByTenantIdAndRunId: () => Promise.resolve(undefined),
        findByStatus: () => Promise.resolve({ items: [] }),
        completeIfStatus: () => Promise.resolve(false),
      },
      leases: {
        markedOf: () => Promise.resolve({ isCancelRequested: false }),
        tryHold: () => Promise.resolve(undefined),
      },
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
      interruption: new AbortController().signal,
      runners: new Map([
        [
          "items-workflow",
          (row) => {
            if (row.executionId.startsWith("bad") && bad !== ANSWERED) return Promise.resolve(bad);
            ran.push(row.executionId);
            return Promise.resolve(ANSWERED);
          },
        ],
      ]),
      ...parts,
    }),
  );
  return ran;
}

/** The roots `ids`, queued in this order, a second apart. */
async function enqueued(queue: RootWorkerParts["queue"], clock: VirtualClock, ids: string[]) {
  for (const executionId of ids) {
    const root = queuedRoot(executionId, { threadId: executionId, queuedAt: clock.now() });
    expect(await queue.enqueue(root)).toMatchObject({ kind: "enqueued" });
    await clock.advance(seconds(1));
  }
}

const passed = async (clock: VirtualClock, count: number): Promise<void> => {
  for (let second = 0; second < count; second += 1) await clock.advance(seconds(1));
};

const BUILD = { buildSequence: 2, entries: [{ snapshotHash: "B", entryKey: "k" }] };
const CAPPED = { balancing: QueueBalancingStrategy.TenantRoundRobin, maxConcurrentPerTenant: 2 };

/** The children no claim of the instance `i1` of `BUILD` takes. */
const FOREIGN: readonly (readonly [string, Partial<QueuedChildExecution>])[] = [
  ["of a build that is gone", { snapshotHash: "A", entryKey: "k", buildSequence: 1 }],
  ["of a newer build", { snapshotHash: "B", entryKey: "k", buildSequence: 3 }],
  [
    "that waits for another worker than this one",
    { placement: ChildPlacement.OtherWorker, excludeInstanceId: "i1" },
  ],
  ["of a process nobody here starts", { placement: ChildPlacement.IsolatedWorker }],
];

describe.each(["memory", "sqlite"] as const)("#1609: the root queue on %s", (kind) => {
  describe.each([
    ["no cap", undefined],
    ["a tenant cap", CAPPED],
  ] as const)("with %s", (_name, settings) => {
    const fairnessOf = (clock: VirtualClock) =>
      settings === undefined ? {} : { fairness: new QueueFairnessWiring(settings, { clock }) };

    it.each(FOREIGN)("a queued child %s holds back no root", async (_child, fields) => {
      const clock = new VirtualClock();
      const queues = queuesOf(kind, clock)("i1");
      await queues.childQueue.saveIfAbsent(queuedChild("c-1", { tenantId: "other", ...fields }));
      await enqueued(queues.queue, clock, ["r-1", "r-2"]);

      const ran = startedOn(queues, clock, {
        childEligibility: () => Promise.resolve(BUILD),
        ...fairnessOf(clock),
      });
      await passed(clock, 3);

      expect(ran).toEqual(["r-1", "r-2"]);
    });

    it.each([
      ["a child this build may claim", BUILD.entries[0], false],
      ["an isolated child of an instance that starts processes", "isolated", true],
    ] as const)("%s still goes before every root", async (_child, entry, runsIsolated) => {
      const clock = new VirtualClock();
      const queues = queuesOf(kind, clock)("i1");
      const fields =
        entry === "isolated"
          ? { placement: ChildPlacement.IsolatedWorker }
          : { ...entry, buildSequence: 2 };
      await queues.childQueue.saveIfAbsent(queuedChild("c-1", fields));
      await enqueued(queues.queue, clock, ["r-1"]);
      const ran = startedOn(queues, clock, {
        childEligibility: () => Promise.resolve(BUILD),
        runsIsolated,
        ...fairnessOf(clock),
      });
      await passed(clock, 60);
      expect(ran).toEqual([]);

      await queues.childQueue.withdrawByTenantIdAndExecutionIdIfQueued("default", "c-1");
      await passed(clock, 1);

      expect(ran).toEqual(["r-1"]);
    });
  });

  it.each(["unreadable", "unstarted"] as const)(
    "a root that is %s holds back no root behind it, and is still there",
    async (end) => {
      const clock = new VirtualClock();
      const queues = queuesOf(kind, clock)("i1");
      await enqueued(queues.queue, clock, ["bad-1", "bad-2", "r-1", "r-2"]);

      const ran = startedOn(queues, clock, { bad: { kind: end } });
      await passed(clock, 3);
      expect(ran).toEqual(["r-1", "r-2"]);
      await passed(clock, 120);

      const { queued, running } = await queues.queue.countByStatus();
      expect(queued + running).toBe(2);
    },
  );

  it("a root one instance cannot open is run by the one that can", async () => {
    const clock = new VirtualClock();
    const instance = queuesOf(kind, clock);
    await enqueued(instance("i1").queue, clock, ["bad-1"]);
    startedOn(instance("i1"), clock, { bad: { kind: "unreadable" } });
    // both are there by the time it goes back, and its return wakes both

    const ran = startedOn(instance("i2"), clock);
    await passed(clock, 90);

    expect(ran).toEqual(["bad-1"]);
  });

  it("a root of a workflow nobody has ends failed once it has waited as long as it may; the roots behind it ran", async () => {
    const clock = new VirtualClock();
    const { queue, childQueue } = queuesOf(kind, clock)("i1");
    await queue.enqueue(
      queuedRoot("r-lost", { workflow: "other", threadId: "lost", queuedAt: clock.now() }),
    );
    await enqueued(queue, clock, ["r-1"]);
    const statusOf = async (id: string) =>
      (await queue.findByTenantIdAndExecutionId("default", id))?.status;

    const ran = startedOn({ queue, childQueue }, clock);
    await passed(clock, 3);
    expect(ran).toEqual(["r-1"]);
    await passed(clock, minutes(9) / 1000);
    expect(["queued", "running"]).toContain(await statusOf("r-lost"));
    await passed(clock, 90);

    expect(await statusOf("r-lost")).toBe("failed");
  });
});
