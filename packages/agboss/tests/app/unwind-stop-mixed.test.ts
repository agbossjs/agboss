/**
 * Money-join #1: when a held stop ends the unwind loop after a mixed step was put aside,
 * the mixed entry is not dropped: it is named in compensations as left undone, never undone
 * now, and its marks stay kept as a person's. In memory and on SQLite.
 */
import { beforeEach, describe, expect } from "vitest";
import {
  Action,
  Application,
  ExecutionLeaseRepository,
  ExecutionTreeRepository,
  HoldReason,
  Idempotency,
  Observer,
  OutboundCallRepository,
  OutboundRecovery,
  Reconciliation,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { HELD_STOP_KEY } from "../../src/app/interrupt-requests.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { TestConcurrency, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart } from "../helpers/flow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { MODEL_PROVIDERS } from "../judges/fixtures/judged.workflow.js";

sqliteFilePerTest();

const control = {
  role: "B" as "B" | "A",
  refunded: [] as string[],
  errorCompensations: [] as { nodeId: string; code?: string | undefined }[],
};

function resetControl(): void {
  control.role = "B";
  control.refunded.length = 0;
  control.errorCompensations.length = 0;
}

@Observer({ name: "mixed-stop-observer" })
class MixedStopObserver {
  onExecutionError(event: {
    readonly compensations?: readonly {
      readonly compensated: { readonly nodeId: string };
      readonly error?: { readonly code: string } | undefined;
    }[];
  }): Promise<void> {
    if (control.role === "A") {
      control.errorCompensations.push(
        ...(event.compensations ?? []).map((c) => ({
          nodeId: c.compensated.nodeId,
          code: c.error?.code,
        })),
      );
    }
    return Promise.resolve();
  }
}

@Action({
  name: "ms-undo-clean-action",
  description: "Undoes clean payment",
  timeout: seconds(10),
  effect: "idempotent",
  deps: [Idempotency],
  input: { message: WorkflowStartTextDto },
})
class UndoClean {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<void> {
    await this.idempotency.runOnce({
      name: "ms-undo-clean-rec",
      ttl: Ttl.Forever,
      execute: () => {
        control.refunded.push("clean");
        return Promise.resolve(true);
      },
    });
  }
}

@Action({
  name: "ms-first-clean-action",
  description: "Clean own payment (older entry)",
  timeout: seconds(10),
  effect: "idempotent",
  deps: [Idempotency],
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
  compensateWith: UndoClean,
})
class FirstClean {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<WorkflowFinishTextDto> {
    await this.idempotency.sendOnce({
      name: "ms-clean-pay",
      key: control.role === "B" ? "ms-clean:b" : "ms-clean:a",
      target: "bank",
      operation: "charge",
      request: { role: control.role },
      timeout: seconds(5),
      ttl: Ttl.Forever,
      recovery: OutboundRecovery.permanentLookup<{ ok: boolean }>(() =>
        Promise.resolve(Reconciliation.notExecuted()),
      ),
      send: () => Promise.resolve({ ok: true }),
    });
    return { text: "clean" };
  }
}

@Action({
  name: "ms-undo-mixed-action",
  description: "Undoes mixed payment",
  timeout: seconds(10),
  effect: "idempotent",
  deps: [Idempotency],
  input: { message: WorkflowStartTextDto },
})
class UndoMixed {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<void> {
    await this.idempotency.runOnce({
      name: "ms-undo-mixed-rec",
      ttl: Ttl.Forever,
      execute: () => {
        control.refunded.push("mixed");
        return Promise.resolve(true);
      },
    });
  }
}

@Action({
  name: "ms-second-mixed-action",
  description: "Replays foreign payment and adds own payment (newer entry)",
  timeout: seconds(10),
  effect: "idempotent",
  deps: [Idempotency],
  input: { clean: WorkflowFinishTextDto },
  output: WorkflowFinishTextDto,
  compensateWith: UndoMixed,
})
class SecondMixed {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<WorkflowFinishTextDto> {
    await this.idempotency.sendOnce({
      name: "ms-shared-pay",
      key: "ms-shared:1",
      target: "bank",
      operation: "charge",
      request: { shared: 1 },
      timeout: seconds(5),
      ttl: Ttl.Forever,
      recovery: OutboundRecovery.permanentLookup<{ ok: boolean }>(() =>
        Promise.resolve(Reconciliation.notExecuted()),
      ),
      send: () => Promise.resolve({ ok: true }),
    });
    if (control.role === "A") {
      await this.idempotency.sendOnce({
        name: "ms-own-pay",
        key: "ms-own:a",
        target: "bank",
        operation: "charge",
        request: { own: "a" },
        timeout: seconds(5),
        ttl: Ttl.Forever,
        recovery: OutboundRecovery.permanentLookup<{ ok: boolean }>(() =>
          Promise.resolve(Reconciliation.notExecuted()),
        ),
        send: () => Promise.resolve({ ok: true }),
      });
    }
    return { text: "mixed" };
  }
}

@Action({
  name: "ms-fail-after-mixed-action",
  description: "Fails to trigger unwind",
  timeout: seconds(10),
  effect: "at-least-once",
  reason: "test fixture: triggers unwind",
  input: { mixed: WorkflowFinishTextDto },
  output: WorkflowFinishTextDto,
})
class FailAfterMixed {
  execute(): Promise<WorkflowFinishTextDto> {
    if (control.role === "B") return Promise.resolve({ text: "b-done" });
    return Promise.reject(new Error("boom triggers unwind"));
  }
}

@WorkflowStart({ name: "ms-workflow-start", description: "Starts", input: WorkflowStartTextDto })
class MixedStopStart {}

@WorkflowFinish({
  name: "ms-workflow-finish",
  description: "Finishes",
  output: WorkflowFinishTextDto,
})
class MixedStopFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  name: "ms-unwind-stop-mixed-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(MixedStopStart)
      .toAction(FirstClean)
      .toAction(SecondMixed)
      .toAction(FailAfterMixed)
      .toFinish(MixedStopFinish),
  ],
})
class UnwindStopMixedWorkflow {}

function applicationOf(isSqlite: boolean) {
  @Application({
    name: `ms-unwind-stop-${isSqlite ? "sqlite" : "memory"}-application`,
    version: "1.0.0",
    modelProvider: TestModelProvider,
    workflows: [UnwindStopMixedWorkflow],
    providers: [...MODEL_PROVIDERS],
    observers: [MixedStopObserver],
    budgets: TEST_BUDGETS,
    ...(isSqlite ? { storage: sqliteTestStorage() } : {}),
  })
  class UnwindStopMixedApplication {}
  return UnwindStopMixedApplication;
}

const instance = (apps: readonly TestApp[], index: number): TestApp => {
  const found = apps[index];
  if (found === undefined) throw new Error(`missing instance ${String(index)}`);
  return found;
};

beforeEach(resetControl);

for (const isSqlite of [false, true]) {
  const test = testWith(applicationOf(isSqlite), {
    instances: 2,
    concurrency: TestConcurrency.Real,
    storage: "listed",
  });

  describe(
    isSqlite ? "unwind stop keeps mixed entry (SQLite)" : "unwind stop keeps mixed entry (memory)",
    () => {
      test("a mixed entry pushed before HELD_STOP_KEY arrives is named left undone and kept as a person's", async ({
        apps,
      }) => {
        const a = instance(apps, 0);
        const b = instance(apps, 1);
        await a.ready();
        await b.ready();

        control.role = "B";
        await execute(b, MixedStopStart, { text: "b" }, { threadId: "t-b" });

        const calls = a.resolve(OutboundCallRepository);
        const trees = a.resolve(ExecutionTreeRepository);
        const origMark = calls.markUndoBegun.bind(calls);
        const origSave = trees.saveIfAbsentInTree.bind(trees);
        const keptMarks: { key: string; value: unknown }[] = [];
        let stopped = false;
        trees.saveIfAbsentInTree = async (tree, key, value) => {
          keptMarks.push({ key, value });
          return origSave(tree, key, value);
        };
        calls.markUndoBegun = async (key, req) => {
          const answer = await origMark(key, req);
          if (key.name === "ms-own-pay" && !stopped) {
            stopped = true;
            const tree = { tenantId: "default", rootExecutionId: "execution-2" };
            const leases = a.resolve(ExecutionLeaseRepository);
            // Decided rule (#1341): held-stop state lives on the fence row (isHeldStop).
            await leases.raiseFrameworkHold(tree, { reason: HoldReason.EffectOutcomeUnknown });
            await leases.requestStop(tree, InterruptMode.Immediate);
            await trees.saveIfAbsentInTree(tree, HELD_STOP_KEY, {
              kind: "stop",
              mode: "immediate",
              requestedAt: new Date().toISOString(),
              ownerId: null,
            });
          }
          return answer;
        };

        try {
          control.role = "A";
          await execute(a, MixedStopStart, { text: "a" }, { threadId: "t-a" }).catch(
            (e: unknown) => e,
          );

          expect(stopped).toBe(true);
          expect(control.refunded).toEqual([]);
          expect(control.errorCompensations).toEqual([
            { nodeId: "ms-second-mixed-action", code: "execution.hold-undo-blocked" },
            { nodeId: "ms-first-clean-action", code: "execution.hold-undo-blocked" },
          ]);
          const effectsMark = keptMarks.find((m) => m.key === "@agboss/effects-unknown/0");
          expect(effectsMark?.value).toMatchObject({
            of: "execution-2",
            effects: [
              {
                name: "ms-second-mixed-action",
                mixed: { own: ["ms-own-pay"], others: [{ name: "ms-shared-pay" }] },
              },
            ],
          });
          const callsA = await a.outboundCallsOf({
            tenantId: "default",
            rootExecutionId: "execution-2",
          });
          expect(callsA.find((c) => c.name === "ms-own-pay")?.undoState).toBe("refused");
          expect(callsA.find((c) => c.name === "ms-clean-pay")?.undoState).toBeUndefined();
        } finally {
          calls.markUndoBegun = origMark;
          trees.saveIfAbsentInTree = origSave;
        }
      });
    },
  );
}
