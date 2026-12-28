/**
 * #1286b (D9): the supervisor of an instance's isolated workers only forks — one process per queued
 * `IsolatedWorker` child, never for another placement, once while it lives, again when the child is
 * queued again (resumed, or its fork died and a worker reclaimed it), capped by the instance's step
 * slots, and its stop closes every fork (then ends the ones that stay). The processes are recorders here;
 * `isolated-worker-processes.test.ts` runs real ones.
 */
import { beforeEach, describe, expect, it } from "vitest";
import type { ForkHandle, ForkListener, ForkSpec } from "../../src/app/remote/fork-handle.js";
import { ForkPermit } from "../../src/app/remote/fork-permit.js";
import {
  startIsolatedSupervisor,
  type IsolatedSupervisor,
} from "../../src/app/remote/isolated-supervisor.js";
import { StepSlots } from "../../src/app/step-slots.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { ChildPlacement } from "../../src/flow/child-placement.js";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { SILENT_LOG } from "../../src/infrastructure/logger.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { seconds } from "../../src/units/index.js";
import { settle } from "./fixtures/fence-takeover.js";

const isolated = { placement: ChildPlacement.IsolatedWorker } as const;

/** A fork the test ends itself (`exit()`), recording how it was asked to close. */
class RecordedFork implements ForkHandle {
  readonly exited: Promise<void>;
  readonly signals: string[] = [];
  exit: () => void = () => undefined;

  constructor(
    readonly spec: ForkSpec,
    private readonly closesOnTerminate: boolean,
    /** What the process says of itself. */
    readonly listener: ForkListener,
  ) {
    this.exited = new Promise<void>((resolve) => {
      this.exit = resolve;
    });
  }

  /** The process's own side: whether its next step may start. */
  readonly permit = new ForkPermit(({ isWaiting, wait }) => {
    this.listener.onWaiting(isWaiting, wait);
  });

  says(isWaiting: boolean): void {
    this.permit.waits(isWaiting);
  }

  grant(wait: number): void {
    this.permit.given(wait);
  }

  /** Whether a step of the process could start now. */
  async mayWork(): Promise<boolean> {
    const now = new AbortController();
    const granted = this.permit.granted(now.signal);
    await settle();
    now.abort();
    return granted;
  }

  terminateGroup(): void {
    this.signals.push("terminate group");
    if (this.closesOnTerminate) this.exit();
  }

  ask(): void {
    this.signals.push("ask");
    if (this.isAnswering) this.listener.onAnswer();
  }

  /** Whether the process still works, so that it answers. */
  isAnswering = true;

  terminate(): void {
    this.signals.push("terminate");
    if (this.closesOnTerminate) this.exit();
  }

  kill(): void {
    this.signals.push("kill");
    this.exit();
  }
}

interface Rig {
  readonly clock: VirtualClock;
  readonly deadline: AbortController;
  readonly queue: InMemoryChildExecutionQueueRepository;
  readonly forks: RecordedFork[];
  readonly errors: string[];
  readonly warnings: string[];
  start(options?: {
    readonly cap?: number;
    readonly closes?: boolean;
    readonly slots?: StepSlots;
  }): IsolatedSupervisor;
  queueChild(id: string, fields?: Parameters<typeof queuedChild>[1]): Promise<void>;
}

function rigOf(): Rig {
  const clock = new VirtualClock();
  const context = applicationContextOf({
    name: "isolated-application",
    version: "1.0.0",
    instanceId: "instance-1",
    startedAt: clock.now(),
    profiles: ["test"],
  });
  const queue = new InMemoryChildExecutionQueueRepository(clock, context, new InMemoryDatabase());
  const forks: RecordedFork[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const deadline = new AbortController();
  return {
    clock,
    deadline,
    queue,
    forks,
    errors,
    warnings,
    start: ({ cap, closes = true, slots } = {}) =>
      startIsolatedSupervisor({
        queue,
        clock,
        log: {
          ...SILENT_LOG,
          error: (code) => void errors.push(code),
          warn: (code) => void warnings.push(code),
        },
        spec: { entry: "file:///app/main.js", profile: ["economy"] },
        launch: (spec, listener) => {
          const fork = new RecordedFork(spec, closes, listener);
          forks.push(fork);
          return fork;
        },
        slots: slots ?? (cap === undefined ? undefined : new StepSlots(cap, clock)),
        deadline: rig.deadline.signal,
        shutdownTimeout: seconds(25),
      }),
    queueChild: async (id, fields = {}) => {
      await queue.saveIfAbsent(queuedChild(id, fields));
      remoteChildSignals.queued();
      await settle();
    },
  };
}

let rig: Rig;
let supervisor: IsolatedSupervisor | undefined;

beforeEach(() => {
  rig = rigOf();
  supervisor = undefined;
});

const stopAll = async (): Promise<void> => {
  const stopping = supervisor?.stop();
  await settle();
  rig.deadline.abort();
  await stopping;
};

describe("#1286b: the supervisor of isolated workers", () => {
  it("forks one process per queued IsolatedWorker child, with its ids and the instance's settings", async () => {
    supervisor = rig.start();
    await settle();
    await rig.queueChild("c-1", isolated);
    await rig.queueChild("c-2", isolated);

    expect(rig.forks.map((fork) => fork.spec)).toEqual([
      {
        entry: "file:///app/main.js",
        profile: ["economy"],
        tenantId: "default",
        executionId: "c-1",
      },
      {
        entry: "file:///app/main.js",
        profile: ["economy"],
        tenantId: "default",
        executionId: "c-2",
      },
    ]);
    await stopAll();
  });

  it("forks for no other placement", async () => {
    supervisor = rig.start();
    await settle();

    await rig.queueChild("any", { placement: ChildPlacement.AnyWorker });
    await rig.queueChild("other", { placement: ChildPlacement.OtherWorker });
    await rig.queueChild("bare");

    expect(rig.forks).toEqual([]);
    await stopAll();
  });

  it("forks a child that was queued before it started, at its first look", async () => {
    await rig.queueChild("c-1", isolated);

    supervisor = rig.start();
    await settle();

    expect(rig.forks.map((fork) => fork.spec.executionId)).toEqual(["c-1"]);
    await stopAll();
  });

  it("forks a child once while its process lives, however often it looks", async () => {
    supervisor = rig.start();
    await settle();
    await rig.queueChild("c-1", isolated);

    remoteChildSignals.queued();
    await settle();
    await rig.clock.advance(seconds(65));
    await settle();

    expect(rig.forks).toHaveLength(1);
    await stopAll();
  });

  it("forks a child again when it is queued again after its process ended, not before the backoff", async () => {
    supervisor = rig.start();
    await settle();
    await rig.queueChild("c-1", isolated);
    const [first] = rig.forks;
    const claimed = await rig.queue.claimIsolatedWorkerByTenantIdAndExecutionId("default", "c-1");
    await rig.queue.completeByTenantIdAndExecutionId("default", "c-1", {
      status: ExecutionRecordStatus.Paused,
    });
    expect(claimed).toBeDefined();

    // resumed: the parent queues it again with the resume, while the fork is still going down
    await rig.queue.saveIfAbsent({ ...queuedChild("c-1", isolated), run: '{"resume":{}}' });
    first?.exit();
    await settle();
    expect(rig.forks).toHaveLength(1);
    await rig.clock.advance(seconds(2));
    await settle();

    expect(rig.forks.map((fork) => fork.spec.executionId)).toEqual(["c-1", "c-1"]);
    await stopAll();
  });

  it("holds one step slot of the instance per fork: never more forks than slots", async () => {
    supervisor = rig.start({ cap: 1 });
    await settle();
    await rig.queueChild("c-1", isolated);
    await rig.queueChild("c-2", isolated);

    expect(rig.forks.map((fork) => fork.spec.executionId)).toEqual(["c-1"]);

    // the first ends (answered, so its row is gone from the queue's isolated list) and frees its slot
    await rig.queue.claimIsolatedWorkerByTenantIdAndExecutionId("default", "c-1");
    await rig.queue.completeByTenantIdAndExecutionId("default", "c-1", {
      status: ExecutionRecordStatus.Answered,
    });
    rig.forks[0]?.exit();
    await settle();

    expect(rig.forks.map((fork) => fork.spec.executionId)).toEqual(["c-1", "c-2"]);
    await stopAll();
  });

  it("does not fork a fork's slot away from a step: with no cap it forks them all", async () => {
    supervisor = rig.start();
    await settle();
    for (const id of ["a", "b", "c", "d"]) await rig.queueChild(id, isolated);

    expect(rig.forks).toHaveLength(4);
    await stopAll();
  });

  it("a launcher that fails frees its slot, is logged and is tried again later", async () => {
    const clock = rig.clock;
    let attempts = 0;
    supervisor = startIsolatedSupervisor({
      queue: rig.queue,
      clock,
      log: { ...SILENT_LOG, error: (code) => void rig.errors.push(code) },
      spec: { entry: "file:///app/main.js" },
      launch: (spec, listener) => {
        attempts += 1;
        if (attempts === 1) throw new Error("spawn failed");
        const fork = new RecordedFork(spec, true, listener);
        rig.forks.push(fork);
        return fork;
      },
      slots: new StepSlots(1, clock),
      deadline: rig.deadline.signal,
      shutdownTimeout: seconds(25),
    });
    await settle();

    await rig.queueChild("c-1", isolated);
    expect(rig.errors).toEqual(["isolated-worker.fork-failed"]);
    expect(rig.forks).toEqual([]);
    await clock.advance(seconds(2));
    await settle();

    expect(rig.forks.map((fork) => fork.spec.executionId)).toEqual(["c-1"]);
    await stopAll();
  });

  it("its stop asks every fork to close and waits for them", async () => {
    supervisor = rig.start();
    await settle();
    await rig.queueChild("c-1", isolated);
    await rig.queueChild("c-2", isolated);

    await supervisor.stop();

    expect(rig.forks.map((fork) => fork.signals)).toEqual([["terminate"], ["terminate"]]);
  });

  it("its stop ends a fork that has not closed at the stop's deadline, and forks nothing after it", async () => {
    supervisor = rig.start({ closes: false });
    await settle();
    await rig.queueChild("c-1", isolated);

    const stopping = supervisor.stop();
    await settle();
    expect(rig.forks[0]?.signals).toEqual(["terminate"]);
    rig.deadline.abort();
    await stopping;
    await rig.queueChild("c-2", isolated);

    expect(rig.forks[0]?.signals).toEqual(["terminate", "kill"]);
    expect(rig.forks).toHaveLength(1);
  });
});

/** Claims `id` as its process does, so that the queue does not list it any more. */
const claimed = (id: string) =>
  rig.queue.claimIsolatedWorkerByTenantIdAndExecutionId("default", id);
const forked = (): string[] => rig.forks.map((fork) => fork.spec.executionId);
const atDepth = (depth: number) => ({ ...isolated, depth }) as const;

/** Queues `id`, and claims it when a process was started for it. */
async function start(id: string, depth: number): Promise<RecordedFork> {
  await rig.queueChild(id, atDepth(depth));
  await claimed(id);
  const fork = rig.forks.find((one) => one.spec.executionId === id);
  if (fork === undefined) throw new Error(`no process was started for ${id}`);
  // or it is ended after the start timeout, as one that hangs
  fork.listener.onClaimed("instance-1");
  return fork;
}

describe("a process that only waits for its own children leaves its step slot to them", () => {
  it("a chain of children longer than the slots runs: each waiting process leaves its slot to the next", async () => {
    supervisor = rig.start({ cap: 2 });
    await settle();
    (await start("d2", 2)).says(true);
    (await start("d3", 3)).says(true);
    (await start("d4", 4)).says(true);
    await start("d5", 5);

    expect(forked()).toEqual(["d2", "d3", "d4", "d5"]);
    await stopAll();
  });

  it("a child queued before its parent began to wait starts at that moment, the clock never moving", async () => {
    supervisor = rig.start({ cap: 1 });
    await settle();
    const parent = await start("parent", 2);
    await rig.queueChild("child", atDepth(3));
    expect(forked()).toEqual(["parent"]);

    parent.says(true);
    await settle();

    expect(forked()).toEqual(["parent", "child"]);
    await stopAll();
  });

  it("the claimers of the other children are woken too: the slot may be a general child's", async () => {
    supervisor = rig.start({ cap: 1 });
    await settle();
    const parent = await start("parent", 2);
    let looks = 0;
    const stop = remoteChildSignals.onQueued(() => (looks += 1));

    parent.says(true);
    parent.says(true);
    stop();

    expect(looks).toBe(1);
    await stopAll();
  });

  it("one that goes on takes the next free slot, before a new process", async () => {
    const slots = new StepSlots(1, rig.clock);
    supervisor = rig.start({ slots });
    await settle();
    const parent = await start("parent", 2);
    parent.says(true);
    const child = await start("child", 3);
    await rig.queueChild("other", atDepth(2));
    expect([slots.busySlots(), slots.waitingSteps()]).toEqual([1, 0]);

    parent.says(false);
    await settle();
    expect([slots.busySlots(), slots.waitingSteps()]).toEqual([1, 1]);
    child.exit();
    await settle();

    expect([slots.busySlots(), slots.waitingSteps()]).toEqual([1, 0]);
    expect(forked()).toEqual(["parent", "child"]);
    parent.exit();
    await settle();
    expect(forked()).toEqual(["parent", "child", "other"]);
    await stopAll();
    expect(slots.busySlots()).toBe(0);
  });

  it("never more processes work than there are slots, however many waits end at once, and all of them end", async () => {
    const slots = new StepSlots(2, rig.clock);
    supervisor = rig.start({ slots });
    await settle();
    for (const depth of [2, 3])
      for (const id of ["a", "b"]) (await start(`${id}${String(depth)}`, depth)).says(true);
    for (const id of ["a4", "b4"]) await start(id, 4);
    for (const fork of rig.forks.slice(0, 4)) fork.says(false);

    const ended: string[] = [];
    while (ended.length < 6) {
      const working: RecordedFork[] = [];
      for (const fork of rig.forks)
        if (!ended.includes(fork.spec.executionId) && (await fork.mayWork())) working.push(fork);
      expect(working.map((fork) => fork.spec.executionId)).toHaveLength(2);
      // time alone gives nobody a slot
      await rig.clock.advance(seconds(65));
      for (const fork of working) {
        ended.push(fork.spec.executionId);
        fork.exit();
      }
      await settle();
    }

    expect([...ended].sort()).toEqual(["a2", "a3", "a4", "b2", "b3", "b4"]);
    expect([slots.busySlots(), slots.waitingSteps()]).toEqual([0, 0]);
    await stopAll();
  });

  it("a slot told late, for an earlier wait, starts no step of the next one", async () => {
    const told: [boolean, number][] = [];
    const permit = new ForkPermit(({ isWaiting, wait }) => void told.push([isWaiting, wait]));
    const isGranted = async (): Promise<boolean> => {
      const now = new AbortController();
      const granted = permit.granted(now.signal);
      await settle();
      now.abort();
      return granted;
    };
    expect(await isGranted()).toBe(true);
    for (const isWaiting of [true, false, true, false]) permit.waits(isWaiting);
    expect(told).toEqual([
      [true, 1],
      [false, 1],
      [true, 2],
      [false, 2],
    ]);

    permit.given(1);
    expect(await isGranted()).toBe(false);
    permit.given(2);
    expect(await isGranted()).toBe(true);
  });

  it("one that waits again before it got a slot back asks for none, and one that ends meanwhile keeps none", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const slots = new StepSlots(1, rig.clock);
      supervisor = rig.start({ slots });
      await settle();
      const parent = await start("parent", 2);
      parent.says(true);
      const deeper = await start("deeper", 3);
      parent.says(false);
      parent.says(true);
      await settle();
      expect(slots.waitingSteps()).toBe(0);

      parent.says(false);
      parent.exit();
      await settle();
      expect(slots.waitingSteps()).toBe(0);
      deeper.exit();
      await settle();
      expect(slots.busySlots()).toBe(0);
      await stopAll();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("the processes stay few: at most as many at one depth as there are slots, waiting ones counted", async () => {
    supervisor = rig.start({ cap: 2 });
    await settle();
    for (const id of ["a", "b"]) (await start(id, 2)).says(true);
    await rig.queueChild("c", atDepth(2));
    await settle();
    expect(forked()).toEqual(["a", "b"]);

    // a deeper one is another matter: one of the waiting ones may need it
    await start("deep", 3);
    expect(forked()).toEqual(["a", "b", "deep"]);
    rig.forks[0]?.exit();
    await settle();

    expect(forked()).toEqual(["a", "b", "deep", "c"]);
    await stopAll();
  });
});
