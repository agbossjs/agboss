/**
 * #1934 — a worker that runs queued children and holds no root pass drops each child's mirrored undo entries, writers and
 * sequence when the child's worker finishes, however the child ended (finished, failed, cancelled, handed over, paused), on
 * both built-in stores. When the root's pass runs on the same instance, entries stay until that pass ends so a failure after
 * the child's end still undoes the child's action once; a child taken again after a pause undoes what it did before the pause.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import {
  Action,
  Application,
  ChildPlacement,
  ExecutionContext,
  ExecutionRole,
  ExternalTask,
  Idempotency,
  PauseRespondent,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import type { Class } from "../../src/components/injection.js";
import { WorkflowStartTextDto } from "../../src/dto/index.js";
import { CompensationRegistry } from "../../src/flow/runtime/compensation/registry.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart } from "../helpers/flow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { until } from "../helpers/until.js";

sqliteFilePerTest();

const state = {
  undone: [] as string[],
  charged: [] as string[],
  cancelOnce: undefined as (() => Promise<unknown>) | undefined,
  handoffOnce: undefined as (() => Promise<unknown>) | undefined,
};

beforeEach(() => {
  state.undone.length = 0;
  state.charged.length = 0;
  state.cancelOnce = undefined;
  state.handoffOnce = undefined;
});

@Action({
  name: "undo-item-action",
  description: "Undoes a booked item",
  effect: "idempotent",
  timeout: seconds(15),
  input: { message: WorkflowStartTextDto },
})
class UndoItemAction {
  execute({ message }: { readonly message: WorkflowStartTextDto }): Promise<void> {
    state.undone.push(message.text);
    return Promise.resolve();
  }
}

@Action({
  name: "book-item-action",
  description: "Books an item with an undo",
  effect: "idempotent",
  timeout: seconds(15),
  input: { message: WorkflowStartTextDto },
  compensateWith: UndoItemAction,
  deps: [ExecutionContext, Idempotency],
})
class BookItemAction {
  constructor(
    private readonly executionContext: ExecutionContext,
    private readonly idempotency: Idempotency,
  ) {}

  async execute({ message }: { readonly message: WorkflowStartTextDto }): Promise<void> {
    await this.idempotency.runOnce({
      name: "book",
      ttl: Ttl.Forever,
      execute: () => ({ text: message.text }),
    });
    state.charged.push(message.text);
    if (message.text === "cancel") {
      await state.cancelOnce?.();
      this.executionContext.signal.throwIfAborted();
    }
    if (message.text === "handover") {
      await state.handoffOnce?.();
      throw new Error("worker lost lease");
    }
  }
}

@Action({
  name: "maybe-fail-action",
  description: "Fails when asked",
  effect: "read-only",
  timeout: seconds(15),
  input: { message: WorkflowStartTextDto },
})
class MaybeFailAction {
  execute({ message }: { readonly message: WorkflowStartTextDto }): Promise<void> {
    if (
      message.text === "fail" ||
      message.text === "fail-after-pause" ||
      message.text === "fail-root"
    )
      return Promise.reject(new Error("boom"));
    return Promise.resolve();
  }
}

@ExternalTask({
  name: "wait-gate-external-task",
  description: "Pauses the child",
  respondent: PauseRespondent.Owner,
  timeout: hours(1),
  input: WorkflowStartTextDto,
  output: WorkflowStartTextDto,
})
class WaitGateTask {}

function makeApp(name: string, isSqlite: boolean) {
  @WorkflowStart({
    name: `${name}-child-workflow-start`,
    description: "child start",
    input: WorkflowStartTextDto,
  })
  class ChildStart {}
  @WorkflowFinish({
    name: `${name}-child-workflow-finish`,
    description: "child finish",
    output: WorkflowStartTextDto,
  })
  class ChildFinish {}
  @Workflow({
    name: `${name}-child-workflow`,
    version: "1.0.0",
    runTtl: days(1),
    historyTtl: Ttl.Forever,
    placement: ChildPlacement.AnyWorker,
    flow: [
      onStart(ChildStart).toAction(BookItemAction).toAction(MaybeFailAction).toFinish(ChildFinish),
    ] as never,
  })
  class ChildWorkflow {}

  @WorkflowStart({
    name: `${name}-paused-workflow-start`,
    description: "paused start",
    input: WorkflowStartTextDto,
  })
  class PausedStart {}
  @WorkflowFinish({
    name: `${name}-paused-workflow-finish`,
    description: "paused finish",
    output: WorkflowStartTextDto,
  })
  class PausedFinish {}
  @Workflow({
    name: `${name}-paused-workflow`,
    version: "1.0.0",
    runTtl: days(1),
    historyTtl: Ttl.Forever,
    placement: ChildPlacement.AnyWorker,
    flow: [
      onStart(PausedStart)
        .toAction(BookItemAction)
        .toExternalTask(WaitGateTask)
        .toAction(MaybeFailAction)
        .toFinish(PausedFinish),
    ] as never,
  })
  class PausedWorkflow {}

  @WorkflowStart({
    name: `${name}-root-workflow-start`,
    description: "root start",
    input: WorkflowStartTextDto,
  })
  class RootStart {}
  @WorkflowFinish({
    name: `${name}-root-workflow-finish`,
    description: "root finish",
    output: WorkflowStartTextDto,
  })
  class RootFinish {}
  @Workflow({
    name: `${name}-root-workflow`,
    version: "1.0.0",
    runTtl: days(1),
    historyTtl: Ttl.Forever,
    flow: [
      onStart(RootStart).toWorkflow(ChildWorkflow).toAction(MaybeFailAction).toFinish(RootFinish),
    ] as never,
  })
  class RootWorkflow {}

  @WorkflowStart({
    name: `${name}-root-paused-workflow-start`,
    description: "root paused start",
    input: WorkflowStartTextDto,
  })
  class RootPausedStart {}
  @WorkflowFinish({
    name: `${name}-root-paused-workflow-finish`,
    description: "root paused finish",
    output: WorkflowStartTextDto,
  })
  class RootPausedFinish {}
  @Workflow({
    name: `${name}-root-paused-workflow`,
    version: "1.0.0",
    runTtl: days(1),
    historyTtl: Ttl.Forever,
    flow: [onStart(RootPausedStart).toWorkflow(PausedWorkflow).toFinish(RootPausedFinish)] as never,
  })
  class RootPausedWorkflow {}

  @Application({
    name: `${name}-application`,
    version: "1.0.0",
    modelProvider: TestModelProvider,
    ...(isSqlite ? { storage: sqliteTestStorage({ pii: { secret: "REG_PII_SECRET" } }) } : {}),
    workflows: [ChildWorkflow, PausedWorkflow, RootWorkflow, RootPausedWorkflow],
    budgets: TEST_BUDGETS,
    retention: { executionRecords: days(1) },
  })
  class RegTestApplication {}

  return {
    application: RegTestApplication,
    rootStart: RootStart as Class,
    rootPausedStart: RootPausedStart as Class,
  };
}

/** Tracks which `CompensationRegistry` instances handle roots vs queued children during `run`. */
async function trackRegistries<T>(run: () => Promise<T>): Promise<{
  readonly value: T;
  readonly childRegistries: Set<CompensationRegistry>;
  readonly rootRegistries: Set<CompensationRegistry>;
  readonly childEntries: number;
}> {
  const childRegistries = new Set<CompensationRegistry>();
  const rootRegistries = new Set<CompensationRegistry>();
  let childEntries = 0;
  const childDescriptor = Object.getOwnPropertyDescriptor(
    CompensationRegistry.prototype,
    "enterChild",
  );
  const rootDescriptor = Object.getOwnPropertyDescriptor(
    CompensationRegistry.prototype,
    "enterRoot",
  );
  const realEnterChild = childDescriptor?.value as CompensationRegistry["enterChild"] | undefined;
  const realEnterRoot = rootDescriptor?.value as CompensationRegistry["enterRoot"] | undefined;
  const childSpy = vi.spyOn(CompensationRegistry.prototype, "enterChild");
  const rootSpy = vi.spyOn(CompensationRegistry.prototype, "enterRoot");
  childSpy.mockImplementation(function (this: CompensationRegistry, tree, scopeKey) {
    childRegistries.add(this);
    childEntries += 1;
    if (realEnterChild === undefined) throw new Error("enterChild missing on prototype");
    return realEnterChild.call(this, tree, scopeKey);
  });
  rootSpy.mockImplementation(function (this: CompensationRegistry, tree) {
    rootRegistries.add(this);
    if (realEnterRoot === undefined) throw new Error("enterRoot missing on prototype");
    return realEnterRoot.call(this, tree);
  });
  try {
    const value = await run();
    return { value, childRegistries, rootRegistries, childEntries };
  } finally {
    childSpy.mockRestore();
    rootSpy.mockRestore();
  }
}

for (const store of ["memory", "sqlite"] as const) {
  const { application, rootStart, rootPausedStart } = makeApp(
    `reg1934-${store}`,
    store === "sqlite",
  );

  describe(`#1934: compensation registry cleanup on ${store}`, () => {
    const pair = testWith(application, {
      storage: "listed",
      instances: [{ role: ExecutionRole.Worker }, { role: ExecutionRole.Worker }],
    });

    pair(
      "a root and its child on one instance: failure after the child's end undoes the child's action once",
      async ({ apps }) => {
        const [only] = apps as [TestApp, TestApp];
        await only.ready();
        const { childRegistries } = await trackRegistries(() =>
          execute(only, rootStart, { text: "fail-root" }, { threadId: "t-root-fail" }).catch(
            () => undefined,
          ),
        );
        expect(state.charged).toEqual(["fail-root"]);
        expect(state.undone).toEqual(["fail-root"]);
        for (const registry of childRegistries) expect(registry.trackedTrees).toBe(0);
      },
    );

    pair(
      "a child taken again after a pause undoes what it did before the pause, leaving registry empty",
      async ({ apps }) => {
        const [root] = apps as [TestApp, TestApp];
        await root.ready();
        const { value: paused, childRegistries } = await trackRegistries(() =>
          execute(
            root,
            rootPausedStart,
            { text: "fail-after-pause" },
            { threadId: "t-pause", ownerId: "o-1" },
          ),
        );
        expect(paused.status).toBe("paused");
        const pauseId = (await root.listPauses({ tenantId: "default", includePauseIds: true }))
          .items[0]?.pauseId;
        if (pauseId === undefined) throw new Error("expected a pauseId");
        await root
          .resume(
            { pauseId, decision: { text: "fail-after-pause" } },
            { tenantId: "default", ownerId: "o-1" },
          )
          .catch((error: unknown) => {
            expect(String(error)).toContain("boom");
          });
        expect(state.charged).toEqual(["fail-after-pause"]);
        expect(state.undone).toEqual(["fail-after-pause"]);
        for (const registry of childRegistries) expect(registry.trackedTrees).toBe(0);
      },
    );

    const purePair = testWith(application, {
      storage: "listed",
      instances: [{ role: ExecutionRole.Api }, { role: ExecutionRole.Worker }],
    });

    purePair(
      "pure worker: finished, failed, cancelled, handed-over and paused children leave its registry empty",
      async ({ apps, clock, leases }) => {
        const [api, worker] = apps as [TestApp, TestApp];
        await api.ready();
        await worker.ready();
        const { childRegistries, rootRegistries, childEntries } = await trackRegistries(
          async () => {
            await execute(api, rootStart, { text: "ok" }, { threadId: "t-ok" });
            await execute(api, rootStart, { text: "fail" }, { threadId: "t-fail" }).catch(
              () => undefined,
            );
            let releaseCancel: (() => void) | undefined;
            const cancelGate = new Promise<void>((resolve) => {
              releaseCancel = resolve;
            });
            state.cancelOnce = () => cancelGate;
            const cancelRun = execute(
              api,
              rootStart,
              { text: "cancel" },
              { threadId: "t-cancel", ownerId: "o-1" },
            ).catch(() => undefined);
            await until(() => state.charged.includes("cancel"), "cancel child booked");
            const cancelling = api.cancel("t-cancel", { ownerId: "o-1" });
            releaseCancel?.();
            for (let i = 0; i < 4; i += 1) await clock.advance(seconds(5));
            await cancelling;
            await cancelRun;
            let releaseHandover: (() => void) | undefined;
            const handoverGate = new Promise<void>((resolve) => {
              releaseHandover = resolve;
            });
            state.handoffOnce = () => handoverGate;
            const handoverRun = execute(
              api,
              rootStart,
              { text: "handover" },
              { threadId: "t-handover", ownerId: "o-1" },
            ).catch(() => undefined);
            await until(() => state.charged.includes("handover"), "handover child booked");
            let handoverDone = false;
            void handoverRun.finally(() => {
              handoverDone = true;
            });
            leases.freeze(worker);
            try {
              for (let i = 0; i < 8; i += 1) await clock.advance(seconds(10));
            } finally {
              leases.thaw(worker);
            }
            releaseHandover?.();
            await until(async () => {
              await clock.advance(seconds(5));
              return handoverDone;
            }, "handover run to settle");
            await handoverRun;
            const paused = await execute(
              api,
              rootPausedStart,
              { text: "pause" },
              { threadId: "t-p", ownerId: "o-1" },
            );
            expect(paused.status).toBe("paused");
          },
        );
        expect(state.charged).toContain("ok");
        expect(state.charged).toContain("fail");
        expect(state.charged).toContain("cancel");
        expect(state.charged).toContain("handover");
        expect(state.charged).toContain("pause");
        expect(state.undone).toContain("fail");
        expect(childEntries).toBeGreaterThanOrEqual(5);
        expect(childRegistries.size).toBe(1);
        for (const registry of childRegistries) {
          expect(rootRegistries.has(registry)).toBe(false);
        }
        await until(() => {
          for (const registry of childRegistries) {
            if (registry.trackedTrees !== 0) return false;
          }
          return true;
        }, "worker registry to drop all tracked trees");
        for (const registry of childRegistries) expect(registry.trackedTrees).toBe(0);
      },
    );
  });
}
