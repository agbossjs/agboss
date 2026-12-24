import { AsyncLocalStorage } from "node:async_hooks";
import { vi } from "vitest";
import { EraseStatus } from "../../../src/app/erase-types.js";
import { ExecutionStatus } from "../../../src/app/types.js";
import type { Class } from "../../../src/components/injection.js";
import type { ExecutionOutput } from "../../../src/index.js";
import { ChildExecutionQueueRepository } from "../../../src/infrastructure/child-execution-queue.repository.js";
import { ExecutionHistoryRepository } from "../../../src/infrastructure/execution-history.repository.js";
import { ExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../../src/infrastructure/execution-record.repository.js";
import { ExecutionStreamRepository } from "../../../src/infrastructure/execution-stream.repository.js";
import { ExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";
import { OutboundCallRepository } from "../../../src/infrastructure/outbound-call.repository.js";
import { PausedExecutionRepository } from "../../../src/infrastructure/paused-execution.repository.js";
import { RootExecutionQueueRepository } from "../../../src/infrastructure/root-execution-queue.repository.js";
import { BaseCheckpointSaver } from "../../../src/langchain-adapter/checkpoints.js";
import type { TestApp } from "../../../src/testing/index.js";
import { ms, seconds } from "../../../src/units/index.js";
import { answerOf, execute } from "../../helpers/flow.js";
import { Start } from "../fixtures/run-context.workflow.js";
import { erasedOn } from "../../helpers/erased.js";

/**
 * One seed of the search over erasures (#1471): starts, queued roots and answers of two owners, each — or a worker of the
 * application — stalled at a store call the seed picks until the erasure of the owner or the tenant has completed. Then the
 * stalled ones go on, and one question is asked: is a value of an erased tree anywhere?
 */

/** The stores an execution of the checkout writes to. */
const STORES: readonly Class<object>[] = [
  ExecutionLeaseRepository,
  ExecutionRecordRepository,
  PausedExecutionRepository,
  ExecutionHistoryRepository,
  ExecutionStreamRepository,
  ExecutionTreeRepository,
  ChildExecutionQueueRepository,
  RootExecutionQueueRepository,
  OutboundCallRepository,
  BaseCheckpointSaver,
];

/** One caller: the text it gave, the trees it claimed, and the store call it stalls at. */
interface Caller {
  readonly value: string;
  readonly trees: string[];
  readonly stallAt: number;
  /** An idle sweep takes its thread before its first record: it makes the thread again. */
  isSweptBeforeRecord: boolean;
  calls: number;
}

const NO_COUNTS = {
  stalled: 0,
  stalledWorkers: 0,
  sweptThreads: 0,
  erasedTrees: 0,
  refused: 0,
  finished: 0,
  paused: 0,
  resumed: 0,
  queued: 0,
  byOwner: 0,
  byTenant: 0,
  keptValues: 0,
};

/** What the seeds did, over all of them: a search that never stalled a write proves nothing. */
export const newCounts = (): typeof NO_COUNTS => ({ ...NO_COUNTS });

/** The numbers of a seed (mulberry32). */
function drawsOf(seed: number): () => number {
  let state = Math.imul(seed, 0x9e3779b1) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const WORKFLOW = "checkout-workflow";

/** The name a caller gives its thread, when it names one. */
const threadOf = (value: string): string => `th-${value}`.replaceAll("~", "-");

const settle = async (turns: number): Promise<void> => {
  for (let turn = 0; turn < turns; turn += 1)
    await new Promise<void>((resolve) => setImmediate(resolve));
};

const methodsOf = (store: object): readonly string[] => {
  const names = new Set<string>();
  for (let of = store; of !== Object.prototype; of = Object.getPrototypeOf(of) as object)
    for (const name of Object.getOwnPropertyNames(of)) names.add(name);
  return [...names].filter(
    (name) => name !== "constructor" && typeof Reflect.get(store, name) === "function",
  );
};

/** The stores of an application, every call counted and stalled as the seed says. */
export class ErasureSearch {
  readonly counts = newCounts();
  /** Errors a caller got that are neither a refusal nor a stalled call's. */
  readonly unexpected: string[] = [];
  readonly #callers = new AsyncLocalStorage<Caller | "eraser">();
  /** Held while the seed's stalls last; `undefined`: every call goes on. */
  #gate: { readonly opened: Promise<void>; readonly open: () => void } | undefined;
  #workerStallAt = Infinity;
  #workerCalls = 0;

  constructor(private readonly app: TestApp) {
    for (const contract of STORES) this.#watch(app.resolve(contract));
  }

  #watch(store: object): void {
    for (const name of methodsOf(store)) {
      const real = (Reflect.get(store, name) as (...args: unknown[]) => unknown).bind(store);
      // a method that answers at once is no store call: only what gives a promise may wait
      if (!/^(?:save|append|create|claim|complete|put|add|find|acquire|mark|stamp)/u.test(name))
        continue;
      vi.spyOn(store as Record<string, never>, name as never).mockImplementation(
        (...args: unknown[]) => {
          const wait = this.#stallOf(name, args) ?? this.#sweepBefore(name);
          return wait === undefined ? real(...args) : wait.then(() => real(...args));
        },
      );
    }
  }

  #stallOf(name: string, args: readonly unknown[]): Promise<void> | undefined {
    const caller = this.#callers.getStore();
    if (caller === "eraser" || this.#gate === undefined) return undefined;
    if (caller === undefined) {
      this.#workerCalls += 1;
      if (this.#workerCalls !== this.#workerStallAt) return undefined;
      this.counts.stalledWorkers += 1;
      return this.#gate.opened;
    }
    if (name === "claimExecutionId")
      caller.trees.push((args[0] as { readonly executionId: string }).executionId);
    caller.calls += 1;
    if (caller.calls !== caller.stallAt) return undefined;
    this.counts.stalled += 1;
    return this.#gate.opened;
  }

  /** The idle sweep a caller's first record meets, when the seed says so. */
  #sweepBefore(name: string): Promise<void> | undefined {
    const caller = this.#callers.getStore();
    if (caller === undefined || caller === "eraser") return undefined;
    if (name !== "append" || !caller.isSweptBeforeRecord) return undefined;
    caller.isSweptBeforeRecord = false;
    const cutoffs = new Map([[WORKFLOW, new Date("2999-01-01")]]);
    return this.app
      .resolve(ExecutionRecordRepository)
      .deleteIdleThreads(cutoffs, () => Promise.resolve(true))
      .then((swept) => {
        this.counts.sweptThreads += swept;
      });
  }

  /** The seed's callers, its erasure and the end; the values of erased trees — with a thread that is there yet —, and those of others. */
  async trial(seed: number): Promise<{
    readonly erased: string[];
    readonly threads: string[];
    readonly kept: string[];
  }> {
    const draw = drawsOf(seed);
    const tenantId = `tenant-${String(seed)}`;
    const callers: Caller[] = [];
    let open = (): void => undefined;
    const opened = new Promise<void>((resolve) => (open = resolve));
    this.#gate = { opened, open };
    this.#workerCalls = 0;
    this.#workerStallAt = draw() < 0.5 ? 1 + Math.floor(draw() * 60) : Infinity;
    const running: Promise<void>[] = [];
    const starts = (count: number, canStall: boolean): void => {
      for (let at = 0; at < count; at += 1) {
        const stallAt = canStall && draw() < 0.8 ? 1 + Math.floor(draw() * 45) : Infinity;
        const value = `secret~${String(seed)}~${String(callers.length)}~`;
        const isSweptBeforeRecord = canStall && draw() < 0.4;
        const caller: Caller = { value, trees: [], calls: 0, stallAt, isSweptBeforeRecord };
        callers.push(caller);
        const options = {
          tenant: { tenantId },
          ownerId: draw() < 0.7 ? "ann" : "bob",
          ...(draw() < 0.6 ? { threadId: threadOf(value) } : {}),
        };
        const call = this.#callOf(value, options, { how: draw(), isAnswered: draw() < 0.7 });
        running.push(this.#callers.run(caller, call));
      }
    };
    starts(3, true);
    await settle(Math.floor(draw() * 60));
    if (draw() < 0.3) await this.app.clock.advance(seconds(31));
    const isOwner = draw() < 0.6;
    this.counts[isOwner ? "byOwner" : "byTenant"] += 1;
    await this.#callers.run("eraser", () =>
      this.#erased(isOwner ? { tenantId, ownerId: "ann" } : { tenantId }),
    );
    starts(1, false);
    open();
    this.#gate = undefined;
    await Promise.all(running);
    await this.app.clock.advance(seconds(31));
    await settle(40);
    return this.#valuesOf(tenantId, callers);
  }

  async #erased(selection: { readonly tenantId: string; readonly ownerId?: string }) {
    const report = await erasedOn(this.app, selection as { readonly tenantId: string }, {
      undoDrainTimeout: ms(0),
      abandonUndo: true,
    });
    if (report.status !== EraseStatus.Completed) throw new Error(`erasure: ${report.status}`);
  }

  /** One caller: it queues a root, or starts one and answers its pause. */
  #callOf(
    value: string,
    options: {
      readonly tenant: { readonly tenantId: string };
      readonly ownerId: string;
      readonly threadId?: string;
    },
    { how, isAnswered }: { readonly how: number; readonly isAnswered: boolean },
  ): () => Promise<void> {
    const text = how < 0.5 ? `charge ${value}` : value;
    const run = async (): Promise<void> => {
      if (how > 0.8) {
        await this.app.enqueue(Start, { text } as never, options);
        this.counts.queued += 1;
        return;
      }
      const done: ExecutionOutput = await execute(this.app, Start, { text }, options);
      if (done.status !== ExecutionStatus.Paused) {
        this.counts.finished += 1;
        return;
      }
      this.counts.paused += 1;
      if (!isAnswered) return;
      const { tenant, ownerId } = options;
      await this.app.resume(answerOf(done, { approved: true }), { ...tenant, ownerId });
      this.counts.resumed += 1;
    };
    return () =>
      run().catch((error: unknown) => {
        this.counts.refused += 1;
        const text = String((error as Error).stack);
        if (!/Eras|Cancel|Unknown|Closed|NotPaused|Fenced|LeaseLost|CallTimeout/u.test(text))
          this.unexpected.push(text);
      });
  }

  async #valuesOf(tenantId: string, callers: readonly Caller[]) {
    const leases = this.app.resolve(ExecutionLeaseRepository);
    const erased: string[] = [];
    const threads: string[] = [];
    const kept: string[] = [];
    const records = this.app.resolve(ExecutionRecordRepository);
    for (const { trees, value } of callers) {
      const marks = await Promise.all(
        trees.map((executionId) => leases.treeGoneOf({ tenantId, executionId })),
      );
      const gone = marks.filter((mark) => mark !== undefined).length;
      this.counts.erasedTrees += gone;
      if (gone === 0 && trees.length > 0) kept.push(value);
      if (gone === 0 || gone < trees.length) continue;
      erased.push(value);
      const threadId = threadOf(value);
      if (await records.hasThread(WORKFLOW, tenantId, threadId)) threads.push(threadId);
    }
    this.counts.keptValues += kept.length;
    return { erased, threads, kept };
  }
}
