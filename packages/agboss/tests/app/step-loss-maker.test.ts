/**
 * Money-join #2: step-loss.ts checks the winning attempt's maker (`makerOfAttempt`), not
 * `record.executionId`. Both directions, in memory and on SQLite:
 * 1. A recorded attempt 1 (definite fail), B won attempt 2 and undid it, lost A retries ->
 *    NOT held (EffectUndone).
 * 2. B recorded attempt 1 (definite fail), A won attempt 2 and its undo began (or was refused),
 *    lost A retries -> HELD, never settled silently.
 */
import { beforeEach, describe, expect } from "vitest";
import {
  Action,
  Application,
  ExecutionLeaseRepository,
  HoldReason,
  Idempotency,
  Injectable,
  OutboundCallRepository,
  OutboundRecovery,
  Reconciliation,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { EffectUndoState } from "../../src/infrastructure/effect-undo.js";
import {
  IN_MEMORY_DATABASE,
  type InMemoryDatabase,
} from "../../src/infrastructure/in-memory-database.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { SqliteConnection } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { TestConcurrency, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { MODEL_PROVIDERS } from "../judges/fixtures/judged.workflow.js";

sqliteFilePerTest();

const control = {
  mode: "fail-definitely" as
    | "fail-definitely"
    | "succeed-and-fail-after"
    | "lose-after-definite-fail"
    | "lose-after-win-succeed",
  sent: [] as string[],
  refunded: [] as string[],
  onHook: undefined as (() => Promise<void>) | undefined,
};

function resetControl(): void {
  control.mode = "fail-definitely";
  control.sent.length = 0;
  control.refunded.length = 0;
  control.onHook = undefined;
}

class DefiniteFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DefiniteFailure";
  }
}

@Action({
  name: "slm-refund-step-action",
  description: "Refunds payment",
  timeout: seconds(10),
  effect: "idempotent",
  deps: [Idempotency],
  input: { message: WorkflowStartTextDto },
})
class RefundStep {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(input: { message: WorkflowStartTextDto }): Promise<void> {
    await this.idempotency.runOnce({
      name: "slm-refund-record",
      ttl: Ttl.Forever,
      execute: () => {
        control.refunded.push(input.message.text);
        return Promise.resolve(true);
      },
    });
  }
}

@Action({
  name: "slm-pay-step-action",
  description: "Pays under a shared business key",
  timeout: seconds(10),
  effect: "idempotent",
  deps: [Idempotency],
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
  compensateWith: RefundStep,
})
class PayStep {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(input: { message: WorkflowStartTextDto }): Promise<WorkflowFinishTextDto> {
    const key = input.message.text.slice(2);
    const outcome = await this.idempotency
      .sendOnce({
        name: "slm-pay-shared",
        key,
        target: "bank",
        operation: "charge",
        request: { key },
        timeout: seconds(5),
        ttl: Ttl.Forever,
        isDefiniteFailure: (err) => err instanceof DefiniteFailure,
        recovery: OutboundRecovery.permanentLookup<{ text: string }>(() =>
          Promise.resolve(Reconciliation.notExecuted()),
        ),
        send: () => {
          control.sent.push(input.message.text);
          if (control.mode === "fail-definitely" || control.mode === "lose-after-definite-fail") {
            return Promise.reject(new DefiniteFailure("declined before charge"));
          }
          return Promise.resolve({ text: `paid:${input.message.text}` });
        },
      })
      .catch(async (error: unknown) => {
        if (control.mode === "lose-after-definite-fail" && error instanceof DefiniteFailure) {
          await control.onHook?.();
        }
        throw error;
      });
    if (control.mode === "lose-after-win-succeed" && input.message.text.startsWith("A:")) {
      await control.onHook?.();
    }
    return { text: outcome.result.text };
  }
}

@Action({
  name: "slm-fail-after-pay-action",
  description: "Fails after paying so undo runs",
  timeout: seconds(10),
  effect: "at-least-once",
  reason: "test fixture: always throws to trigger undo",
  input: { paid: WorkflowFinishTextDto },
  output: WorkflowFinishTextDto,
})
class FailAfterPay {
  execute(): Promise<WorkflowFinishTextDto> {
    return Promise.reject(new Error("downstream failure forces undo"));
  }
}

@WorkflowStart({
  name: "slm-pay-workflow-start",
  description: "Starts",
  input: WorkflowStartTextDto,
})
class PayStart {}

@WorkflowFinish({
  name: "slm-pay-workflow-finish",
  description: "Finishes",
  output: WorkflowFinishTextDto,
})
class PayFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  name: "slm-step-loss-maker-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(PayStart).toAction(PayStep).toAction(FailAfterPay).toFinish(PayFinish)],
})
class StepLossMakerWorkflow {}

@Injectable({ deps: [IN_MEMORY_DATABASE] })
class MemoryDbHandle {
  constructor(readonly db: InMemoryDatabase) {}
}

function applicationOf(isSqlite: boolean) {
  @Application({
    name: `slm-app-${isSqlite ? "sqlite" : "memory"}-application`,
    version: "1.0.0",
    modelProvider: TestModelProvider,
    workflows: [StepLossMakerWorkflow],
    providers: isSqlite ? [...MODEL_PROVIDERS] : [...MODEL_PROVIDERS, MemoryDbHandle],
    budgets: TEST_BUDGETS,
    ...(isSqlite ? { storage: sqliteTestStorage() } : {}),
  })
  class StepLossMakerApplication {}
  return StepLossMakerApplication;
}

const instance = (apps: readonly TestApp[], index: number): TestApp => {
  const found = apps[index];
  if (found === undefined) throw new Error(`missing instance ${String(index)}`);
  return found;
};

async function markUndoBegun(
  app: TestApp,
  rootExecutionId: string,
  isSqlite: boolean,
): Promise<void> {
  if (isSqlite) {
    app
      .resolve(SqliteConnection)
      .database.prepare(
        "UPDATE outbound_calls SET undo_state = 'begun', undo_begun_by = 'u-a' WHERE root_execution_id = ?",
      )
      .run(rootExecutionId);
  } else {
    const { db } = app.resolve(MemoryDbHandle);
    for (const [k, row] of db.outboundCalls.entries()) {
      if (row.rootExecutionId === rootExecutionId) {
        db.outboundCalls.set(k, { ...row, undoState: EffectUndoState.Begun, undoBegunBy: "u-a" });
      }
    }
  }
  const marked = await app
    .resolve(OutboundCallRepository)
    .findAllByTenantIdAndRootExecutionId("default", rootExecutionId);
  expect(marked[0]?.undoState).toBe(EffectUndoState.Begun);
}

beforeEach(resetControl);

for (const isSqlite of [false, true]) {
  const test = testWith(applicationOf(isSqlite), {
    instances: 2,
    concurrency: TestConcurrency.Real,
    storage: "listed",
  });

  describe(
    isSqlite
      ? "step-loss winning attempt maker (SQLite)"
      : "step-loss winning attempt maker (memory)",
    () => {
      test("B won attempt 2 and undid it, lost A retries -> NOT held (EffectUndone)", async ({
        apps,
        clock,
      }) => {
        const a = instance(apps, 0);
        const b = instance(apps, 1);
        await a.ready();
        await b.ready();
        const leasesA = a.resolve(ExecutionLeaseRepository);
        const origRenew = leasesA.renew.bind(leasesA);

        let releaseA: (() => void) | undefined;
        const aFrozen = new Promise<void>((resolve) => {
          releaseA = resolve;
        });

        control.mode = "lose-after-definite-fail";
        control.onHook = async () => {
          leasesA.renew = (...args) =>
            args[0].rootExecutionId === "execution-1"
              ? Promise.resolve(undefined as never)
              : origRenew(...args);
          await aFrozen;
        };

        try {
          const runA = execute(a, PayStart, { text: "A:order:win-b" }, { threadId: "t-a" }).catch(
            (e: unknown) => e,
          );
          await until(() => control.sent.includes("A:order:win-b"), "A sends order:win-b");

          control.mode = "succeed-and-fail-after";
          control.onHook = undefined;
          await execute(b, PayStart, { text: "B:order:win-b" }, { threadId: "t-b" }).catch(
            (e: unknown) => e,
          );

          expect(control.refunded).toEqual(["B:order:win-b"]);
          const callsA = await b.outboundCallsOf({
            tenantId: "default",
            rootExecutionId: "execution-1",
          });
          expect(callsA).toHaveLength(1);
          expect(callsA[0]).toMatchObject({
            executionId: "execution-1",
            attempt: 2,
            status: "completed",
            undoState: "begun",
          });
          expect(callsA[0]?.attemptOwner).toContain('"execution-2"');

          leasesA.renew = origRenew;
          await clock.advance(seconds(60));
          for (let i = 0; i < 4; i += 1) await clock.advance(SWEEP_EVERY);
          releaseA?.();
          await runA;

          const held = await b.listHeld({ tenantId: "default" });
          expect(held.items).toEqual([]);
        } finally {
          leasesA.renew = origRenew;
          releaseA?.();
        }
      });

      test("B recorded attempt 1 (definite fail), A won attempt 2 and its undo began or was refused, lost A retries -> HELD", async ({
        apps,
        clock,
      }) => {
        const a = instance(apps, 0);
        const b = instance(apps, 1);
        await a.ready();
        await b.ready();

        // B creates the call record (attempt 1 fails definitely: record.executionId = execution-1).
        control.mode = "fail-definitely";
        await execute(b, PayStart, { text: "B:order:win-a" }, { threadId: "t-b" }).catch(
          (e: unknown) => e,
        );

        const callsB = await b.outboundCallsOf({
          tenantId: "default",
          rootExecutionId: "execution-1",
        });
        expect(callsB).toHaveLength(1);
        expect(callsB[0]).toMatchObject({
          executionId: "execution-1",
          attempt: 1,
          status: "failed",
        });

        // A wins attempt 2 (record.executionId stays execution-1, attemptOwner names execution-2),
        // then freezes before PayStep checkpoints so its lease expires and PayStep is retried.
        const leasesA = a.resolve(ExecutionLeaseRepository);
        const origRenew = leasesA.renew.bind(leasesA);
        let releaseA: (() => void) | undefined;
        const aFrozen = new Promise<void>((resolve) => {
          releaseA = resolve;
        });

        control.mode = "lose-after-win-succeed";
        control.onHook = async () => {
          leasesA.renew = (...args) =>
            args[0].rootExecutionId === "execution-2"
              ? Promise.resolve(undefined as never)
              : origRenew(...args);
          await aFrozen;
        };

        try {
          const runA = execute(a, PayStart, { text: "A:order:win-a" }, { threadId: "t-a" }).catch(
            (e: unknown) => e,
          );
          await until(() => control.sent.includes("A:order:win-a"), "A sends order:win-a");

          const callsAfter = await b
            .resolve(OutboundCallRepository)
            .findAllByTenantIdAndRootExecutionId("default", "execution-1");
          expect(callsAfter[0]).toMatchObject({
            executionId: "execution-1",
            attempt: 2,
            status: "completed",
          });
          expect(callsAfter[0]?.attemptOwner).toContain('"execution-2"');

          await markUndoBegun(b, "execution-1", isSqlite);

          // Expire A's lease so instance 1 takes over A and retries PayStep -> hits EffectUndone.
          control.onHook = undefined;
          leasesA.renew = origRenew;
          await clock.advance(seconds(60));
          for (let i = 0; i < 4; i += 1) await clock.advance(SWEEP_EVERY);
          releaseA?.();
          await runA;

          const held = await b.listHeld({ tenantId: "default" });
          expect(held.items).toMatchObject([
            { threadId: "t-a", reason: HoldReason.EffectOutcomeUnknown },
          ]);
        } finally {
          leasesA.renew = origRenew;
          releaseA?.();
        }
      });
    },
  );
}
