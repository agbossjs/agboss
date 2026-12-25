import {
  createNoopMeter,
  type BatchObservableCallback,
  type BatchObservableResult,
  type Meter,
  type Observable,
  type ObservableGauge,
} from "@opentelemetry/api";
import { fairnessWiringOf } from "../../app/remote/queue-fairness-wiring.js";
import { clusterDemandOf } from "../../application/cluster-demand.js";
import type { ChildExecutionQueueRepository } from "../../infrastructure/child-execution-queue.repository.js";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record-status.js";
import type { ExecutionRecordRepository } from "../../infrastructure/execution-record.repository.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import type { PausedExecutionRepository } from "../../infrastructure/paused-execution.repository.js";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import { rootGaugesOf } from "../../metrics/root-queue-gauges.js";
import { usd } from "../../units/index.js";
import type { VirtualClock } from "../clock.js";
import type { StoreInstanceContext } from "./instance-context.js";

/** The stores required by `splitQueuesContract` (#786, #1616). */
export interface SplitQueueStores {
  readonly leases: ExecutionLeaseRepository;
  readonly records: ExecutionRecordRepository;
  readonly pausedExecutions: PausedExecutionRepository;
  readonly rootQueue: RootExecutionQueueRepository;
  readonly childQueue: ChildExecutionQueueRepository;
}

/** A target pairing DB stores (`rootQueue`, `records`, `leases`, `pausedExecutions`) with a child queue on another backend. */
export interface SplitQueuesContractTarget {
  readonly name: string;
  reset?(): void | Promise<void>;
  world(context: StoreInstanceContext):
    | {
        readonly stores: SplitQueueStores;
        readonly childLeases?: ExecutionLeaseRepository | undefined;
        close?(): void | Promise<void>;
      }
    | Promise<{
        readonly stores: SplitQueueStores;
        readonly childLeases?: ExecutionLeaseRepository | undefined;
        close?(): void | Promise<void>;
      }>;
}

/** Per-case fixture handle passed to each split-queue case group. */
export interface SplitQueueEnv {
  readonly clock: VirtualClock;
  readonly stores: SplitQueueStores;
  readonly childLeases: ExecutionLeaseRepository;
  readonly demandOf: (
    query?: Parameters<typeof clusterDemandOf>[1],
    options?: Parameters<typeof clusterDemandOf>[2],
    log?: FrameworkLog,
  ) => ReturnType<typeof clusterDemandOf>;
  readonly makeFairness: (
    settings: Parameters<typeof fairnessWiringOf>[0],
    override?: {
      rootQueue?: RootExecutionQueueRepository;
      childQueue?: ChildExecutionQueueRepository;
    },
  ) => ReturnType<typeof fairnessWiringOf>;
}

/** Captured log entry for assertions on warnings without tenant IDs. */
export interface CapturedLog {
  readonly level: string;
  readonly code: string;
  readonly message: string;
  readonly fields?: Record<string, unknown> | undefined;
}

export function makeLog(): { readonly log: FrameworkLog; readonly entries: CapturedLog[] } {
  const entries: CapturedLog[] = [];
  const push =
    (level: string) =>
    (code: string, message: string, fields?: Record<string, unknown>): void => {
      entries.push({ level, code, message, fields });
    };
  return {
    entries,
    log: { debug: push("debug"), info: push("info"), warn: push("warn"), error: push("error") },
  };
}

export async function seedRoot(
  stores: SplitQueueStores,
  opts: {
    readonly tenantId?: string;
    readonly runId: string;
    readonly workflow?: string;
    readonly status?: ExecutionRecordStatus;
  },
): Promise<void> {
  const tenantId = opts.tenantId ?? "default";
  const workflow = opts.workflow ?? "order-workflow";
  const threadId = await stores.records.createThread({
    tenantId,
    workflow,
    threadId: `th-${opts.runId}`,
    rootExecutionId: opts.runId,
  });
  await stores.records.append({
    tenantId,
    threadId,
    runId: opts.runId,
    workflow,
    task: "split-queue-test",
    replyWith: "",
    status: opts.status ?? ExecutionRecordStatus.Running,
    stopReason: "",
    route: [],
    steps: [],
    costUsd: usd(0),
    promptVersion: "p1",
    modelVersion: "m1",
    replayOf: null,
    configVersion: "1.0.0",
    configHash: "hash",
  });
}

/** Removes `method` from a store while preserving its prototype (`static store = { backend }`). */
export function withoutMethod<T extends object>(store: T, method: string): T {
  return new Proxy(store, {
    get(target, prop, receiver): unknown {
      if (prop === method) return undefined;
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

export async function readActiveTenantsGauge(
  rootQueue: RootExecutionQueueRepository,
  childQueue: ChildExecutionQueueRepository,
  clock: VirtualClock,
  log: FrameworkLog,
  options: { readonly pageSize?: number; readonly maxTenants?: number } = {},
): Promise<number | undefined> {
  const observed = new Map<string, number>();
  const names = new WeakMap<object, string>();
  const callbacks: BatchObservableCallback[] = [];
  const meter: Meter = {
    ...createNoopMeter(),
    createObservableGauge: (name: string) => {
      const gauge: ObservableGauge = {
        addCallback: () => undefined,
        removeCallback: () => undefined,
      };
      names.set(gauge, name);
      return gauge;
    },
    addBatchObservableCallback: (callback: BatchObservableCallback) => {
      callbacks.push(callback);
    },
  };
  const result: BatchObservableResult = {
    observe: (instrument: Observable, value: number) => {
      const name = names.get(instrument);
      if (name !== undefined) observed.set(name, value);
    },
  };
  const reg = rootGaugesOf(meter, {
    rootQueue,
    queue: childQueue,
    clock,
    log,
    ...(options.pageSize === undefined ? {} : { activeTenantsPageSize: options.pageSize }),
    ...(options.maxTenants === undefined ? {} : { activeTenantsMaxTenants: options.maxTenants }),
  });
  for (const callback of callbacks) await callback(result);
  await reg.callback(result);
  return observed.get("agboss.cluster.queue.tenants_active");
}
