/**
 * The process of an isolated child that lives and does nothing is ended by its supervisor, or its child would never get another one. The
 * processes are recorders here, the clock a virtual one; `isolated-worker-processes.test.ts` stops a real one.
 */
import { beforeEach, describe, expect, it } from "vitest";
import type { ForkHandle, ForkListener } from "../../src/app/remote/fork-handle.js";
import { startIsolatedSupervisor } from "../../src/app/remote/isolated-supervisor.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { ChildPlacement } from "../../src/flow/child-placement.js";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import type { QueuedChildExecution } from "../../src/infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { SILENT_LOG } from "../../src/infrastructure/logger.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { minutes, seconds, type Milliseconds } from "../../src/units/index.js";
import { StepSlots } from "../../src/app/step-slots.js";
import { until } from "../helpers/until.js";
import { settle } from "./fixtures/fence-takeover.js";

/** A process that ignores SIGTERM unless told otherwise, and ends when it is killed. */
class HungFork implements ForkHandle {
  readonly exited: Promise<void>;
  readonly signals: string[] = [];
  isAnswering = false;
  exit: () => void = () => undefined;

  constructor(readonly tells: ForkListener) {
    this.exited = new Promise<void>((resolve) => {
      this.exit = resolve;
    });
  }

  terminate(): void {
    this.signals.push("SIGTERM to it alone");
  }

  terminateGroup(): void {
    this.signals.push("SIGTERM");
  }

  kill(): void {
    this.signals.push("SIGKILL");
    this.exit();
  }

  grant(): void {
    // it hears nothing
  }

  ask(): void {
    if (this.isAnswering) this.tells.onAnswer();
  }
}

let clock: VirtualClock;
let queue: InMemoryChildExecutionQueueRepository;
let forks: HungFork[];
let warnings: string[];

const contextOf = (instanceId: string) =>
  applicationContextOf({
    name: "isolated-application",
    version: "1.0.0",
    instanceId,
    startedAt: clock.now(),
    profiles: ["test"],
  });

beforeEach(() => {
  clock = new VirtualClock();
  queue = new InMemoryChildExecutionQueueRepository(
    clock,
    contextOf("process-1"),
    new InMemoryDatabase(),
  );
  forks = [];
  warnings = [];
});

/** Runs `check` beside a supervisor that already started a process for the child `c-1`. */
async function supervised(
  check: (fork: HungFork) => Promise<void>,
  startTimeout?: Milliseconds,
  slots?: StepSlots,
): Promise<void> {
  const deadline = new AbortController();
  const supervisor = startIsolatedSupervisor({
    queue,
    clock,
    log: { ...SILENT_LOG, warn: (code, text) => void warnings.push(`${code}: ${text}`) },
    spec: { entry: "file:///app/main.js" },
    launch: (_spec, listener) => {
      const fork = new HungFork(listener);
      forks.push(fork);
      return fork;
    },
    deadline: deadline.signal,
    startTimeout,
    slots,
    shutdownTimeout: seconds(25),
  });
  await queue.saveIfAbsent(queuedChild("c-1", { placement: ChildPlacement.IsolatedWorker }));
  remoteChildSignals.queued();
  await settle();
  const [fork] = forks;
  if (fork === undefined) throw new Error("no process was started");
  await check(fork);
  deadline.abort();
  await supervisor.stop();
}

/** The process claims its child, and says so. */
async function claim(fork: HungFork): Promise<QueuedChildExecution> {
  const row = await queue.claimIsolatedWorkerByTenantIdAndExecutionId("default", "c-1");
  if (row?.instanceId === undefined) throw new Error("the child was not claimed");
  fork.tells.onClaimed(row.instanceId);
  return row;
}

/** Another worker took the lease that ran out, and queued the child again. */
async function requeue(row: QueuedChildExecution): Promise<void> {
  await queue.saveIfAbsent({ ...row, status: ExecutionRecordStatus.Queued });
  remoteChildSignals.queued();
  await settle();
}

/** Second by second, so that a wait begun after another ended is timed from that moment. */
const pass = async (time: Milliseconds): Promise<void> => {
  for (let passed = 0; passed < time; passed += seconds(1)) {
    await clock.advance(seconds(1));
    await settle();
  }
};

describe("a process that lost its child's lease and does not close", () => {
  it("gets SIGTERM after two looks that agree, SIGKILL 5 s later, and the child a new process", async () => {
    await supervised(async (fork) => {
      await requeue(await claim(fork));
      await pass(seconds(4));
      expect(fork.signals).toEqual([]);

      await pass(seconds(1));
      expect(fork.signals).toEqual(["SIGTERM"]);
      expect(warnings).toEqual([
        "isolated-worker.ended-hung: the process of child execution c-1 hangs and is ended: it lost its child's lease",
      ]);
      await pass(seconds(4));
      expect(fork.signals).toEqual(["SIGTERM"]);
      await pass(seconds(1));

      expect(fork.signals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(forks).toHaveLength(2);
    });
  });

  it("while it waits for its step slot: it leaves the queue, and no slot stays taken for it", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const slots = new StepSlots(1, clock);
      await supervised(
        async (fork) => {
          const row = await claim(fork);
          fork.tells.onWaiting(true, 1);
          const other = await slots.take(
            { depth: 3, closesBranch: false },
            new AbortController().signal,
          );
          fork.tells.onWaiting(false, 1);
          await settle();
          expect([slots.busySlots(), slots.waitingSteps()]).toEqual([1, 1]);

          await requeue(row);
          await pass(seconds(10));
          expect(fork.signals).toEqual(["SIGTERM", "SIGKILL"]);
          expect([slots.busySlots(), slots.waitingSteps()]).toEqual([1, 0]);

          // the slot goes to the child's new process, not to the one that is gone
          other?.release();
          await until(async () => {
            await pass(seconds(1));
            return forks.length === 2;
          }, "the child's new process");
          expect(slots.busySlots()).toBe(1);
          forks[1]?.exit();
          await settle();
          expect(slots.busySlots()).toBe(0);
        },
        undefined,
        slots,
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("one that ends on SIGTERM is not killed", async () => {
    await supervised(async (fork) => {
      await requeue(await claim(fork));
      await pass(seconds(5));
      fork.exit();
      await pass(seconds(10));

      expect(fork.signals).toEqual(["SIGTERM"]);
      expect(forks).toHaveLength(2);
    });
  });

  it("one whose child another instance runs by now is found by the sweep", async () => {
    await supervised(async (fork) => {
      const row = await claim(fork);
      await queue.saveIfAbsent({ ...row, status: ExecutionRecordStatus.Queued });
      const database = Reflect.get(queue, "database") as InMemoryDatabase;
      const other = new InMemoryChildExecutionQueueRepository(
        clock,
        contextOf("process-2"),
        database,
      );
      await other.claimIsolatedWorkerByTenantIdAndExecutionId("default", "c-1");

      await pass(seconds(45));

      expect(fork.signals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(forks).toHaveLength(1);
    });
  });
});

describe("a process that works is left alone", () => {
  it("one that is slow and keeps its claim, however long it takes", async () => {
    await supervised(async (fork) => {
      await claim(fork);

      for (let look = 0; look < 40; look += 1) await pass(minutes(1));

      expect(fork.signals).toEqual([]);
      expect(warnings).toEqual([]);
    });
  });

  it("after the machine slept: one that sees its lost lease and closes gets its time for it", async () => {
    await supervised(async (fork) => {
      await requeue(await claim(fork));
      await pass(seconds(4));
      fork.tells.onEnded();

      await pass(seconds(25));
      expect(fork.signals).toEqual([]);
      fork.exit();
      await pass(seconds(60));

      expect(fork.signals).toEqual([]);
      expect(warnings).toEqual([]);
    });
  });

  it("after the machine slept: one whose claim is its own again at the second look", async () => {
    await supervised(async (fork) => {
      const row = await claim(fork);
      await requeue(row);
      await queue.claimIsolatedWorkerByTenantIdAndExecutionId("default", "c-1");

      await pass(minutes(2));

      expect(fork.signals).toEqual([]);
    });
  });

  it("one whose child is over but that still answers: it finishes the child's undo steps", async () => {
    await supervised(async (fork) => {
      await claim(fork);
      fork.isAnswering = true;
      await complete();

      for (let look = 0; look < 10; look += 1) await pass(minutes(1));

      expect(fork.signals).toEqual([]);
    });
  });

  it("a store that cannot be read says nothing against it", async () => {
    await supervised(async (fork) => {
      const row = await claim(fork);
      queue.findByTenantIdAndExecutionId = () => Promise.reject(new Error("the store is away"));
      await requeue(row);

      await pass(minutes(5));

      expect(fork.signals).toEqual([]);
    });
  });
});

const complete = () =>
  queue.completeByTenantIdAndExecutionId("default", "c-1", {
    status: ExecutionRecordStatus.Failed,
  });

describe("a process whose child is over", () => {
  it("that said so and does not exit is killed 5 s after the shutdown timeout", async () => {
    await supervised(async (fork) => {
      await claim(fork);
      await complete();
      fork.tells.onEnded();
      await pass(seconds(29));
      expect(fork.signals).toEqual([]);
      await pass(seconds(1));

      expect(fork.signals).toEqual(["SIGKILL"]);
      expect(warnings).toEqual([
        "isolated-worker.ended-hung: the process of child execution c-1 hangs and is ended: its child's pass ended, but the process did not",
      ]);
    });
  });

  it("that says nothing and answers nothing for as long as a lease is ended", async () => {
    await supervised(async (fork) => {
      await claim(fork);
      await complete();
      // the sweep's look, a lease's length, and the 5 s between the signals
      await pass(seconds(30));
      await pass(seconds(29));
      expect(fork.signals).toEqual([]);
      await pass(seconds(31));

      expect(fork.signals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(warnings[0]).toContain("its child is over and it answers nothing");
    });
  });
});

describe("a process that never claims its child", () => {
  it("is ended after a minute, two looks agreeing", async () => {
    await supervised(async (fork) => {
      await pass(seconds(64));
      expect(fork.signals).toEqual([]);
      await pass(seconds(6));

      expect(fork.signals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(warnings[0]).toContain("it did not claim its child in the start timeout");
    });
  });

  it("`startTimeout` says how long it may take", async () => {
    await supervised(async (fork) => {
      await pass(minutes(5));
      expect(fork.signals).toEqual([]);
      await claim(fork);
      await pass(minutes(5));

      expect(fork.signals).toEqual([]);
    }, minutes(10));
  });
});
