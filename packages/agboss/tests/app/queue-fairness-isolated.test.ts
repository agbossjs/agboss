/**
 * #1616 L5: an `IsolatedWorker` child is held by its tenant's cap and charged for like the rest. Its supervisor starts a process only for a
 * child that may run now, in the tenants' turns, and looks again when a place is free; the claim of the started process is what holds
 * the cap, so two instances that start a process for one place run one child. The processes are recorders here.
 */
import { afterEach, describe, expect, it } from "vitest";
import { startTargetWorker } from "../../src/app/remote/child-target-worker.js";
import type { ChildWorkerParts } from "../../src/app/remote/child-workers.js";
import {
  startIsolatedSupervisor,
  type ForkHandle,
  type IsolatedSupervisor,
} from "../../src/app/remote/isolated-supervisor.js";
import { QueueFairnessWiring } from "../../src/app/remote/queue-fairness-wiring.js";
import { startVirtualWorker } from "../../src/app/remote/virtual-worker.js";
import { StepSlots } from "../../src/app/step-slots.js";
import type { QueueFairness } from "../../src/application/queue-fairness.js";
import { ChildPlacement } from "../../src/flow/child-placement.js";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { SILENT_LOG } from "../../src/infrastructure/logger.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { applicationOn } from "../infrastructure/contracts/store-kinds.js";
import { settle } from "./fixtures/fence-takeover.js";

const { TenantRoundRobin, Fifo } = QueueBalancingStrategy;
const START = Date.parse("2026-01-05T09:00:00Z");
const CAP_OF_ONE: QueueFairness = { balancing: TenantRoundRobin, maxConcurrentPerTenant: 1 };

const tenantOf = (id: string): string => id.slice(0, 1);

/** The queue, one supervisor on it and the processes it started. */
function rigOf(settings: QueueFairness, steps?: number) {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  const queueOf = (instanceId: string) =>
    new InMemoryChildExecutionQueueRepository(
      clock,
      applicationOn("isolated", instanceId),
      database,
    );
  const forks = new Map<string, () => void>();
  const wiring = new QueueFairnessWiring(settings);
  const deadline = new AbortController();
  const fork = queueOf("fork");
  return {
    clock,
    fork,
    wiring,
    forks,
    forked: () => [...forks.keys()].join(" "),
    start: (): IsolatedSupervisor =>
      startIsolatedSupervisor({
        queue: queueOf("supervisor"),
        clock,
        log: SILENT_LOG,
        spec: { entry: "file:///app/main.js" },
        launch: ({ executionId }): ForkHandle => {
          let exit = (): void => undefined;
          const exited = new Promise<void>((resolve) => {
            exit = resolve;
          });
          forks.set(executionId, exit);
          return { exited, terminate: exit, kill: exit };
        },
        slots: steps === undefined ? undefined : new StepSlots(steps, clock),
        deadline: deadline.signal,
        fairness: wiring,
      }),
    /** Queues the children, isolated, a millisecond apart, and lets the supervisor look. */
    queue: async (...ids: readonly string[]): Promise<void> => {
      for (const [index, id] of ids.entries())
        await fork.saveIfAbsent(
          queuedChild(id, {
            tenantId: tenantOf(id),
            placement: ChildPlacement.IsolatedWorker,
            queuedAt: new Date(START + index),
          }),
        );
      remoteChildSignals.queued();
      await settle();
    },
    /** What the process of `id` does first. */
    claims: (id: string) =>
      fork.claimIsolatedWorkerByTenantIdAndExecutionId(tenantOf(id), id, undefined, wiring.claim()),
    /** The process of `id` ends its child and exits. */
    ends: async (id: string): Promise<void> => {
      await fork.completeByTenantIdAndExecutionId(tenantOf(id), id, {
        status: ExecutionRecordStatus.Answered,
      });
      forks.get(id)?.();
      await settle();
    },
  };
}

let stopping: { stop(): Promise<void> } | undefined;
afterEach(async () => {
  await stopping?.stop();
  stopping = undefined;
});

describe("#1616 L5: the supervisor starts processes within the tenants' share", () => {
  it("a cap of one: one process of a tenant at a time, another tenant's beside it, the next at the exit", async () => {
    const rig = rigOf(CAP_OF_ONE);
    stopping = rig.start();
    await rig.queue("a-1", "a-2", "b-1");
    // a process that has yet to claim holds the place too
    expect(rig.forked()).toBe("a-1 b-1");
    expect(await rig.claims("a-1")).toBeDefined();
    remoteChildSignals.queued();
    await settle();
    expect(rig.forked()).toBe("a-1 b-1");

    await rig.ends("a-1");

    expect(rig.forked()).toBe("a-1 b-1 a-2");
  });

  it("a parent that begins to wait frees the place: its child's process starts, the clock never moving", async () => {
    const rig = rigOf(CAP_OF_ONE);
    await rig.fork.saveIfAbsent(queuedChild("a-parent", { tenantId: "a" }));
    await rig.fork.claimFirstByStatusQueuedOrderByDepthDesc();
    stopping = rig.start();
    await rig.queue("a-1");
    expect(rig.forked()).toBe("");

    await rig.fork.markWaitingForChildren("a", "a-parent", true, 1);
    remoteChildSignals.placeFreed();
    await settle();

    expect(rig.forked()).toBe("a-1");
  });

  it("with few slots the tenants' processes start in turn", async () => {
    const rig = rigOf({ balancing: TenantRoundRobin }, 2);
    await rig.queue("a-1", "a-2", "a-3", "b-1");
    stopping = rig.start();
    await settle();

    expect(rig.forked()).toBe("a-1 b-1");
  });

  it("a tenant at the instance's cap gets a process once a claim of this instance ended", async () => {
    const rig = rigOf({ balancing: Fifo, maxConcurrentPerTenantOnInstance: 1 });
    const running = { tenantId: "a", executionId: "a-general" };
    rig.wiring.entered(running);
    stopping = rig.start();
    await rig.queue("a-1", "b-1");
    expect(rig.forked()).toBe("b-1");

    rig.wiring.left(running);
    await settle();

    expect(rig.forked()).toBe("b-1 a-1");
  });

  it("the exit of a process tells the instance's other claimers that a place is free", async () => {
    const rig = rigOf(CAP_OF_ONE);
    stopping = rig.start();
    await rig.queue("a-1");
    let looks = 0;
    const off = remoteChildSignals.onPlaceFreed(() => {
      looks += 1;
    });

    await rig.ends("a-1");
    off();

    expect(looks).toBe(1);
  });
});

/** The parts of a worker whose claimed child runs nowhere: its lease is another worker's. */
const partsOf = (
  rig: ReturnType<typeof rigOf>,
  tryHold: ChildWorkerParts["leases"]["tryHold"] = () => Promise.resolve(undefined),
): ChildWorkerParts =>
  ({
    queue: rig.fork,
    leases: { tryHold },
    clock: rig.clock,
    log: SILENT_LOG,
    interruption: new AbortController().signal,
    fairness: rig.wiring,
  }) as never;

describe("#1616 L5: the started process claims within the cap", () => {
  it("its tenant at the cap: it runs nothing, says it ended, and the child stays queued", async () => {
    const rig = rigOf(CAP_OF_ONE);
    await rig.queue("a-1", "a-2");
    await rig.claims("a-1");
    let held = 0;
    const parts = partsOf(rig, () => {
      held += 1;
      return Promise.resolve(undefined);
    });

    await new Promise<void>((onEnded) => {
      startTargetWorker(parts, { tenantId: "a", executionId: "a-2", onEnded });
    });

    expect(held).toBe(0);
    const row = await rig.fork.findByTenantIdAndExecutionId("a", "a-2");
    expect(row?.status).toBe(ExecutionRecordStatus.Queued);
  });

  it("its lease another worker's: the claim's charge goes back with the row", async () => {
    const rig = rigOf({ balancing: TenantRoundRobin });
    await rig.queue("a-1", "b-1");
    let charge: number | undefined;
    const parts = partsOf(rig, async () => {
      charge = (await rig.fork.findByTenantIdAndExecutionId("a", "a-1"))?.fairCharge;
      return undefined;
    });

    await new Promise<void>((onEnded) => {
      startTargetWorker(parts, { tenantId: "a", executionId: "a-1", onEnded });
    });

    expect(charge).toBe(1_000_000);
    const listed = await rig.fork.findQueuedIsolatedWorkerChildren(
      9,
      undefined,
      rig.wiring.claim(),
    );
    expect(listed.map((row) => row.executionId)).toEqual(["a-1", "b-1"]);
  });
});

describe("#1616: a started process waits for a child whose worker died", () => {
  /** The process of `a-1`, at work, which is told that the child `a-2` runs; `tryHold` answers for the lease of `a-2`. */
  async function told(leaseOfChild: { release: () => Promise<void> } | undefined) {
    const rig = rigOf({ balancing: TenantRoundRobin });
    await rig.queue("a-1", "a-2");
    const child = await rig.claims("a-2");
    if (child === undefined) throw new Error("the child is claimed");
    const parts = partsOf(rig, ({ rootExecutionId }) =>
      rootExecutionId === "a-2"
        ? Promise.resolve(leaseOfChild as never)
        : new Promise(() => undefined),
    );
    startTargetWorker(parts, { tenantId: "a", executionId: "a-1", onEnded: () => undefined });
    await settle();
    remoteChildSignals.running(child);
    await settle();
    return (await rig.fork.findByTenantIdAndExecutionId("a", "a-2"))?.status;
  }

  it("the lease ran out: the child is queued again, its lease given back first", async () => {
    let released = 0;
    const release = () => {
      released += 1;
      return Promise.resolve();
    };

    expect(await told({ release })).toBe(ExecutionRecordStatus.Queued);
    expect(released).toBe(1);
  });

  it("the lease is still its worker's: the child stays that one's", async () => {
    expect(await told(undefined)).toBe(ExecutionRecordStatus.Running);
  });
});

describe("#1616 L5: the virtual worker of an eval attempt", () => {
  it("runs an isolated child held by the cap once the place is free: no sweep comes to its help", async () => {
    const rig = rigOf(CAP_OF_ONE);
    const held: string[] = [];
    const parts = partsOf(rig, ({ rootExecutionId }) => {
      held.push(rootExecutionId);
      // never answered: the child is at work until the test ends
      return new Promise(() => undefined);
    });
    await rig.fork.saveIfAbsent(queuedChild("a-parent", { tenantId: "a" }));
    await rig.fork.claimFirstByStatusQueuedOrderByDepthDesc();
    startVirtualWorker(parts);
    await rig.queue("a-1");
    expect(held).toEqual([]);

    await rig.fork.markWaitingForChildren("a", "a-parent", true, 1);
    remoteChildSignals.placeFreed();
    await settle();

    expect(held).toEqual(["a-1"]);
  });
});
