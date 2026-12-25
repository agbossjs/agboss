/**
 * Money-join #3: `replayedFromOf` uses `isSameVisit` (including `itemIndex`), so in a `forEachItem`
 * launch item 1 is a distinct visit from item 0: after item 0 is settled `not-executed`, item 1 is
 * allowed to send. In memory and on SQLite.
 */
import { beforeEach, describe, expect } from "vitest";
import {
  Action,
  Application,
  Idempotency,
  OutboundCallError,
  OutboundRecovery,
  Reconciliation,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  listOf,
  skip,
} from "../../src/index.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { TestConcurrency, testWith } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart, toAction } from "../helpers/flow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { MODEL_PROVIDERS } from "../judges/fixtures/judged.workflow.js";

sqliteFilePerTest();

const state = {
  sent: [] as string[],
  errors: [] as string[],
  settleItem0: undefined as (() => Promise<void>) | undefined,
};

function resetState(): void {
  state.sent.length = 0;
  state.errors.length = 0;
  state.settleItem0 = undefined;
}

class ItemDto {
  @Text({ prompt: "item" })
  item!: string;
}

class ChargeResultDto {
  @Text({ prompt: "charge" })
  chargeId!: string;
}

@Action({
  name: "fis-prepare-items-action",
  description: "Prepares two items",
  timeout: seconds(10),
  effect: "at-least-once",
  reason: "test fixture: returns a constant list of two items",
  input: { message: WorkflowStartTextDto },
  output: listOf(ItemDto),
})
class PrepareItems {
  execute(): Promise<ItemDto[]> {
    return Promise.resolve([{ item: "item-0" }, { item: "item-1" }]);
  }
}

@Action({
  name: "fis-charge-item-action",
  description: "Charges under a shared business key",
  timeout: seconds(10),
  effect: "idempotent",
  deps: [Idempotency],
  input: { item: ItemDto },
  output: ChargeResultDto,
})
class ChargeItem {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(input: { item: ItemDto }): Promise<ChargeResultDto> {
    if (input.item.item === "item-1") {
      await state.settleItem0?.();
    }
    const outcome = await this.idempotency
      .sendOnce({
        name: "fis-charge-shared",
        key: "fis-order:shared",
        target: "bank",
        operation: "charge",
        request: { order: "shared" },
        timeout: seconds(5),
        ttl: Ttl.Forever,
        recovery: OutboundRecovery.permanentLookup<{ chargeId: string }>(() =>
          Promise.resolve(Reconciliation.unknown("bank unreachable")),
        ),
        send: () => {
          state.sent.push(input.item.item);
          if (input.item.item === "item-0") {
            return Promise.reject(new Error("network drop on item-0"));
          }
          return Promise.resolve({ chargeId: `ch-${input.item.item}` });
        },
      })
      .catch((error: unknown) => {
        state.errors.push(`${input.item.item}:${String((error as { code?: unknown }).code)}`);
        throw error;
      });
    return { chargeId: outcome.result.chargeId };
  }
}

@Action({
  name: "fis-done-item-action",
  description: "Finishes",
  timeout: seconds(10),
  effect: "at-least-once",
  reason: "test fixture: returns the joined charge ids",
  input: { charges: listOf(ChargeResultDto) },
  output: WorkflowFinishTextDto,
})
class DoneAction {
  execute(input: { charges: ChargeResultDto[] }): Promise<WorkflowFinishTextDto> {
    return Promise.resolve({ text: input.charges.map((c) => c.chargeId).join(",") });
  }
}

@WorkflowStart({
  name: "fis-start-workflow-start",
  description: "Starts",
  input: WorkflowStartTextDto,
})
class ForEachStart {}

@WorkflowFinish({
  name: "fis-finish-workflow-finish",
  description: "Finishes",
  output: WorkflowFinishTextDto,
})
class ForEachFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  name: "fis-foreach-settled-item-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(ForEachStart)
      .toAction(PrepareItems)
      .forEachItem(toAction(ChargeItem).onError(OutboundCallError.NotExecuted, skip()), {
        maxConcurrency: 1,
        takeFirst: 2,
      })
      .joinQuorum({ min: 1 })
      .toAction(DoneAction)
      .toFinish(ForEachFinish),
  ],
})
class ForEachSettledWorkflow {}

function applicationOf(isSqlite: boolean) {
  @Application({
    name: `fis-app-${isSqlite ? "sqlite" : "memory"}-application`,
    version: "1.0.0",
    modelProvider: TestModelProvider,
    workflows: [ForEachSettledWorkflow],
    providers: [...MODEL_PROVIDERS],
    budgets: TEST_BUDGETS,
    ...(isSqlite ? { storage: sqliteTestStorage() } : {}),
  })
  class ForEachSettledApplication {}
  return ForEachSettledApplication;
}

beforeEach(resetState);

for (const isSqlite of [false, true]) {
  const test = testWith(applicationOf(isSqlite), {
    concurrency: TestConcurrency.Real,
    storage: "listed",
  });

  describe(
    isSqlite ? "forEachItem settled itemIndex (SQLite)" : "forEachItem settled itemIndex (memory)",
    () => {
      test("after item 0 is settled not-executed, item 1 (different itemIndex) is allowed to send", async ({
        app,
        clock,
      }) => {
        state.settleItem0 = async () => {
          const { calls } = await app.pendingOutboundCallsOf({ tenantId: "default" });
          const callId = String(calls[0]?.idempotencyKey);
          await clock.advance(seconds(6));
          await app.settleOutboundCall({
            id: callId,
            outcome: "not-executed",
            actor: { id: "reviewer" },
            reason: "item 0 never reached the bank",
          });
        };

        await execute(app, ForEachStart, { text: "go" }).catch(() => undefined);

        expect(state.errors).not.toContain("item-1:outbound-call.not-executed");
        expect(state.sent).toEqual(["item-0", "item-1"]);
      });
    },
  );
}
