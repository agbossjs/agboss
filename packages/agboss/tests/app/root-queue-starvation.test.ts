/**
 * #1609: what does not stop the roots behind it: a queued child nobody here may claim, a root this instance cannot run.
 * The real queues of one instance, in memory and on SQLite, twenty minutes of the test's clock.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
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

  /** How many of the roots `ids` have each status. */
  const statusesOf = async (queue: RootWorkerParts["queue"], ids: readonly string[]) => {
    const counts: Record<string, number> = {};
    for (const id of ids) {
      const status = (await queue.findByTenantIdAndExecutionId("default", id))?.status ?? "none";
      counts[status] = (counts[status] ?? 0) + 1;
    }
    return counts;
  };
  const idsOf = (prefix: string, count: number): string[] =>
    Array.from({ length: count }, (_none, index) => `${prefix}-${String(index)}`);

  it.each(["unreadable", "locked"] as const)(
    "150 roots that are %s hold back no root behind them, and none of them is at work",
    async (end) => {
      const clock = new VirtualClock();
      const queues = queuesOf(kind, clock)("i1");
      const bad = idsOf("bad", 150);
      await enqueued(queues.queue, clock, [...bad, "r-1"]);

      const ran = startedOn(queues, clock, { bad: { kind: end } });
      await passed(clock, 1);

      expect(ran).toEqual(["r-1"]);
      expect(await statusesOf(queues.queue, bad)).toEqual({ queued: 150 });
    },
  );

  it("a root no store answered for holds back no root behind it, and is still there", async () => {
    const clock = new VirtualClock();
    const queues = queuesOf(kind, clock)("i1");
    await enqueued(queues.queue, clock, ["bad-1", "bad-2", "r-1", "r-2"]);

    const ran = startedOn(queues, clock, { bad: { kind: "unstarted" } });
    await passed(clock, 120);

    expect(ran).toEqual(["r-1", "r-2"]);
    const { queued, running } = await queues.queue.countByStatus();
    expect(queued + running).toBe(2);
  });

  describe.each([
    ["cannot open the payload", { bad: { kind: "unreadable" } }],
    ["does not have the workflow", { runners: new Map() }],
  ] as const)("an instance that %s", (_name, misconfigured) => {
    it("fails none of a backlog older than any wait: the good instance runs it all, in order", async () => {
      const clock = new VirtualClock();
      const instance = queuesOf(kind, clock);
      const ids = idsOf("bad", 20);
      await enqueued(instance("ingress").queue, clock, ids);
      await passed(clock, minutes(11) / 1000);

      startedOn(instance("i1"), clock, misconfigured);
      await passed(clock, 1);
      const ran = startedOn(instance("i2"), clock);
      await passed(clock, 60);

      expect(ran).toEqual(ids);
      expect(await statusesOf(instance("ingress").queue, ids)).toEqual({ answered: 20 });
    });

    it("leaves them queued for as long as no other can run them, and says so once of each", async () => {
      const clock = new VirtualClock();
      const queues = queuesOf(kind, clock)("i1");
      await enqueued(queues.queue, clock, ["bad-1", "bad-2"]);
      const told: string[] = [];
      startedOn(queues, clock, {
        ...misconfigured,
        log: {
          info: () => undefined,
          warn: (code, _text, subject) => told.push(`${code} ${String(subject?.executionId)}`),
          error: () => undefined,
        },
      });

      await passed(clock, minutes(30) / 1000);

      expect(await statusesOf(queues.queue, ["bad-1", "bad-2"])).toEqual({ queued: 2 });
      expect(told).toEqual(["root-queue.refused bad-1", "root-queue.refused bad-2"]);
    });

    it("takes no place of the tenant's cap: its next root runs and its child may be claimed", async () => {
      const clock = new VirtualClock();
      const instance = queuesOf(kind, clock);
      const queues = instance("i1");
      await enqueued(queues.queue, clock, ["bad-1", "bad-2"]);
      const wiring = new QueueFairnessWiring(CAPPED, { clock });
      startedOn(queues, clock, { ...misconfigured, fairness: wiring, runsChildren: false });
      await passed(clock, 1);
      await queues.childQueue.saveIfAbsent(queuedChild("c-1", { tenantId: "default" }));

      const share = new QueueFairnessWiring(CAPPED, { clock }).claim();
      for (let second = 0; second < 60; second += 1) {
        expect(await instance("i2").childQueue.hasClaimable(undefined, share)).toBe(true);
        await clock.advance(seconds(1));
      }
    });
  });

  it.each([
    ["queued just now", 0],
    ["older than any wait", 11 * 60],
  ])("a root whose payload did not open once runs a second later: %s", async (_name, age) => {
    const clock = new VirtualClock();
    const queues = queuesOf(kind, clock)("i1");
    await enqueued(queues.queue, clock, ["r-1"]);
    await passed(clock, age);
    let tries = 0;
    const run = () => {
      tries += 1;
      return Promise.resolve(tries === 1 ? ({ kind: "unreadable" } as const) : ANSWERED);
    };
    startedOn(queues, clock, {
      runners: new Map([["items-workflow", run]]),
      codec: { knownIds: [], unknownWait: minutes(10) } as never,
    });

    await passed(clock, 1);

    expect(await statusesOf(queues.queue, ["r-1"])).toEqual({ answered: 1 });
  });

  it("a root that is refused for hours is still tried every four minutes", async () => {
    const clock = new VirtualClock();
    const queues = queuesOf(kind, clock)("i1");
    await enqueued(queues.queue, clock, ["bad-1"]);
    let opens = false;
    const run = () => Promise.resolve(opens ? ANSWERED : ({ kind: "unreadable" } as const));
    startedOn(queues, clock, { runners: new Map([["items-workflow", run]]) });
    await passed(clock, 2 * 3600);
    expect(await statusesOf(queues.queue, ["bad-1"])).toEqual({ queued: 1 });

    opens = true;
    await passed(clock, 4 * 60 + 1);

    expect(await statusesOf(queues.queue, ["bad-1"])).toEqual({ answered: 1 });
  });

  it("120 locked roots cost no more claims than a try of each every four seconds; the root behind them runs", async () => {
    const clock = new VirtualClock();
    const queues = queuesOf(kind, clock)("i1");
    await enqueued(queues.queue, clock, [...idsOf("bad", 120), "r-1"]);
    const claims = vi.spyOn(queues.queue, "claimNextQueued");
    const ran = startedOn(queues, clock, { bad: { kind: "locked" } });
    await passed(clock, 20);
    expect(ran).toEqual(["r-1"]);
    claims.mockClear();

    await passed(clock, 40);

    // 120 tries every 4 s are 30 a second; a few empty claims end the looks
    expect(claims.mock.calls.length).toBeLessThanOrEqual(40 * 35);
    expect(claims.mock.calls.length).toBeGreaterThanOrEqual(40 * 28);
  });

  it("a root whose holder died is taken over within four seconds of its lease's end", async () => {
    const clock = new VirtualClock();
    const queues = queuesOf(kind, clock)("i1");
    await enqueued(queues.queue, clock, ["r-1"]);
    const start = clock.now().getTime();
    const ranAt: number[] = [];
    const run = () => {
      const after = clock.now().getTime() - start;
      if (after < 30_000) return Promise.resolve({ kind: "locked" } as const);
      ranAt.push(after);
      return Promise.resolve(ANSWERED);
    };
    startedOn(queues, clock, { runners: new Map([["items-workflow", run]]) });

    await passed(clock, 34);

    expect(ranAt).toHaveLength(1);
    expect(await statusesOf(queues.queue, ["r-1"])).toEqual({ answered: 1 });
  });

  it("the roots of a refused root's thread are no build's: only others are told of as waiting for one", async () => {
    const clock = new VirtualClock();
    const { queue, childQueue } = queuesOf(kind, clock)("i1");
    await enqueued(queue, clock, ["bad-1"]);
    const told: string[] = [];
    const newer = { buildId: "v9", snapshotHash: "h9", buildSequence: 9 };
    startedOn({ queue, childQueue }, clock, {
      bad: { kind: "unreadable" },
      eligibility: () => Promise.resolve({ buildSequence: 3, entries: [] }),
      // the later roots are of a newer build, so that none is claimed while the first is tried again
      log: {
        info: () => undefined,
        warn: (code, text) => told.push(`${code} ${text.slice(0, 2)}`),
        error: () => undefined,
      },
    });
    await passed(clock, 300);
    for (const id of ["r-1", "r-2"])
      await queue.enqueue(queuedRoot(id, { threadId: "bad-1", queuedAt: clock.now(), ...newer }));
    await passed(clock, 900);
    expect(told.filter((line) => line.startsWith("root-queue.build-blocked"))).toEqual([]);

    await queue.enqueue(queuedRoot("r-3", { threadId: "other", queuedAt: clock.now(), ...newer }));
    await passed(clock, 1500);

    expect(told).toContain("root-queue.build-blocked 1 ");
  });

  it.each([
    ["at once when it was changed", true, 0],
    ["after a second when it was not", false, 1],
  ])(
    "a root to change once it is back is not claimed before that, and then %s",
    async (_name, isChanged, after) => {
      const clock = new VirtualClock();
      const queues = queuesOf(kind, clock)("i1");
      await enqueued(queues.queue, clock, ["r-1"]);
      const seen: string[] = [];
      const onQueued = async () => {
        // its return woke this instance: a look would have claimed it by now
        for (let turn = 0; turn < 5; turn += 1)
          await new Promise((resolve) => setImmediate(resolve));
        seen.push("changed");
        return isChanged;
      };
      const run = () => {
        seen.push("run");
        return Promise.resolve(
          seen.includes("changed") ? ANSWERED : { kind: "locked" as const, onQueued },
        );
      };
      startedOn(queues, clock, { runners: new Map([["items-workflow", run]]) });

      await passed(clock, 0);
      await vi.waitFor(() => {
        expect(seen).toContain("changed");
      });
      await passed(clock, after);

      await vi.waitFor(() => {
        expect(seen).toEqual(["run", "changed", "run"]);
      });
    },
  );

  it("a locked root is tried again after 1, 2 and then every 4 seconds, not at its own return", async () => {
    const clock = new VirtualClock();
    const queues = queuesOf(kind, clock)("i1");
    await enqueued(queues.queue, clock, ["r-1"]);
    const start = clock.now().getTime();
    const tries: number[] = [];
    const run = () => {
      tries.push((clock.now().getTime() - start) / 1000);
      return Promise.resolve(tries.length <= 5 ? ({ kind: "locked" } as const) : ANSWERED);
    };
    startedOn(queues, clock, { runners: new Map([["items-workflow", run]]) });

    await passed(clock, 20);

    expect(tries).toEqual([0, 1, 3, 7, 11, 15]);
    expect(await statusesOf(queues.queue, ["r-1"])).toEqual({ answered: 1 });
  });
});
