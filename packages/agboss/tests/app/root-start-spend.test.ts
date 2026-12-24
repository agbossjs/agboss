/**
 * #1609: a memory's compaction is paid for before a queued root's first checkpoint. When a store does not answer after it, the
 * root is begun again: its record and the budgets hold every payment that was made, each once. In-memory stores and SQLite.
 */
import { afterAll, afterEach, beforeAll, describe, expect, vi } from "vitest";
import { Budget, BudgetPeriod, BudgetScope } from "../../src/budgets/budget.js";
import { budgetKeyOf, counterOf } from "../../src/budgets/budget-check.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { CostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { StoreOutcomeSource } from "../../src/infrastructure/store-call-timeout.js";
import { BaseCheckpointSaver } from "../../src/langchain-adapter/index.js";
import { replyWith, testWith, type WorkflowFixtures } from "../../src/testing/index.js";
import { seconds, usd, type Usd } from "../../src/units/index.js";
import { TestApplicationDailyBudget } from "../flow/fixtures/budgets.js";
import {
  DeskStart,
  NoteAgent,
  NoteMemory,
  NotesDeskWorkflow,
} from "../memory/compaction.fixture.js";
import {
  SEALED_ROOT_IDEMPOTENCY_VARIABLE,
  SEALED_ROOT_PII_VARIABLE,
  sealedJobSearchApplication,
} from "./fixtures/root-worker.fixture.js";
import { ROOT_WORKER_INSTANCES } from "./root-worker.cases.js";

beforeAll(() => {
  vi.stubEnv(SEALED_ROOT_PII_VARIABLE, "start-spend-seal-key");
  vi.stubEnv(SEALED_ROOT_IDEMPOTENCY_VARIABLE, "start-spend-idempotency-key");
});
afterAll(() => {
  vi.unstubAllEnvs();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const SUMMARY = 0.003;

@Budget({ name: "summary-budget", scope: BudgetScope.Execution })
class SummaryBudget {
  maxSpend(): Usd {
    return usd(SUMMARY);
  }
}

const BUDGETS = [
  { name: "test-execution-budget", scope: BudgetScope.Execution },
  { name: "test-tenant-daily-budget", scope: BudgetScope.Tenant, period: BudgetPeriod.Day },
  {
    name: "test-application-daily-budget",
    scope: BudgetScope.Application,
    period: BudgetPeriod.Day,
  },
] as const;

const givenUp = (operation: string) =>
  new StoreError.CallTimeout({
    store: "TestStore",
    operation,
    timeout: seconds(15),
    source: StoreOutcomeSource.Framework,
  });

/** Two instances, and a thread of two turns: the next root's memory summarises the first. */
async function desk({
  apps,
  clock,
  mockModel,
}: Pick<WorkflowFixtures, "apps" | "clock" | "mockModel">) {
  mockModel(NoteAgent).thenReturnAlways(replyWith("ok"));
  mockModel(NoteMemory).thenReturnAlways(replyWith("note", { cost: usd(SUMMARY) }));
  const [ingress, worker] = apps;
  if (ingress === undefined || worker === undefined) throw new Error("two instances");
  await ingress.ready();
  await worker.ready();
  const records = ingress.resolve(ExecutionRecordRepository);
  const recordOf = (id: string) => records.findByTenantIdAndRunId("default", id);
  const ended = async (id: string, status: string) => {
    await expect
      .poll(
        async () => {
          await clock.advance(seconds(5));
          return (await recordOf(id))?.status;
        },
        { timeout: 8000 },
      )
      .toBe(status);
    return recordOf(id);
  };
  const { executionId, threadId } = await ingress.enqueue(DeskStart, { text: "t1" } as never);
  await ended(executionId, "answered");
  const asked = (text: string) => ingress.enqueue(DeskStart, { text } as never, { threadId });
  await ended((await asked("t2")).executionId, "answered");
  /** What the counters of the three budgets hold for `id`. */
  const counted = async (id: string) => {
    const keys = {
      applicationName: "job-search-sealed-application",
      tenantId: "default",
      executionId: id,
    };
    const ledger = ingress.resolve(CostLedgerRepository);
    const spends: number[] = [];
    for (const { name, ...budget } of BUDGETS) {
      const record = { ...budget, budget: { name }, key: budgetKeyOf(budget.scope, keys) };
      const usage = await ledger.findUsageByCounter(counterOf(record, clock.now()));
      spends.push(usage.spent);
    }
    return spends;
  };
  const payments = () => mockModel(NoteMemory).requests.length;
  return { ingress, records, asked, ended, counted, payments };
}

/** The next `times` calls of a store's operation are given up on, on any instance. */
function unanswered(store: object, operation: string, times = 1) {
  const spy = vi.spyOn(Object.getPrototypeOf(store) as Record<string, () => unknown>, operation);
  for (let call = 0; call < times; call += 1)
    spy.mockImplementationOnce(() => Promise.reject(givenUp(operation)));
}

for (const storage of ["memory", "sqlite"] as const)
  describe(`#1609: what a queued root spent before its first checkpoint (${storage})`, () => {
    const test = (budgets?: Parameters<typeof sealedJobSearchApplication>[2]) =>
      testWith(sealedJobSearchApplication(storage, [NotesDeskWorkflow], budgets), {
        instances: ROOT_WORKER_INSTANCES,
      });

    for (const times of [1, 3])
      test()(
        `the first checkpoint given up on ${String(times)} times: the summary is stored, paid for once and counted once, in the record and in every budget`,
        async ({ apps, clock, mockModel }) => {
          const { ingress, asked, ended, counted, payments } = await desk({
            apps,
            clock,
            mockModel,
          });
          unanswered(ingress.resolve(BaseCheckpointSaver), "put", times);
          const { executionId } = await asked("t3");

          expect((await ended(executionId, "answered"))?.costUsd).toBeCloseTo(SUMMARY, 9);
          expect(payments()).toBe(1);
          for (const spent of await counted(executionId)) expect(spent).toBeCloseTo(SUMMARY, 9);
        },
      );

    test()(
      "the summary's own write given up on: it is paid for twice, and both payments are in the record and in every budget",
      async ({ apps, clock, mockModel }) => {
        const { records, asked, ended, counted, payments } = await desk({ apps, clock, mockModel });
        unanswered(records, "addSummary");
        const { executionId } = await asked("t3");

        expect((await ended(executionId, "answered"))?.costUsd).toBeCloseTo(2 * SUMMARY, 9);
        expect(payments()).toBe(2);
        for (const spent of await counted(executionId)) expect(spent).toBeCloseTo(2 * SUMMARY, 9);
      },
    );

    test([TestApplicationDailyBudget, SummaryBudget])(
      "a budget the first try used up refuses the next one: the root ends failed with what it spent",
      async ({ apps, clock, mockModel }) => {
        const { ingress, asked, ended, payments } = await desk({ apps, clock, mockModel });
        unanswered(ingress.resolve(BaseCheckpointSaver), "put");
        const { executionId } = await asked("t3");

        const record = await ended(executionId, "failed");
        expect(record?.costUsd).toBeCloseTo(SUMMARY, 9);
        expect(record?.stopReason).toContain("summary-budget");
        expect(payments()).toBe(1);
      },
    );
  });
