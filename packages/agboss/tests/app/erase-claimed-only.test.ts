/**
 * #1471 — a start that was refused, or whose process died, after its execution id was claimed and before it had a thread
 * leaves a tree with keys and nothing else. It is erased like any other, by owner and by tenant, on both stores of the
 * core: its fence row gets the mark, its id starts nothing afterwards, and the report counts it as what it is.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { EraseStatus } from "../../src/app/erase-types.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { LimitError } from "../../src/core/error-families/limit-errors.js";
import type { ExecutionOptions } from "../../src/index.js";
import {
  ErasureKind,
  type ErasureScope,
  type ScopedTree,
} from "../../src/infrastructure/execution-erasure.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import {
  ExecutionRecordRepository,
  type NewThread,
} from "../../src/infrastructure/execution-record.repository.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { usd } from "../../src/units/index.js";
import { TestTenantDailyBudget } from "../flow/fixtures/budgets.js";
import { execute } from "../helpers/flow.js";
import { SqliteCheckoutApplication } from "../infrastructure/sqlite/fixtures/checkout.application.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  CheckoutApplication,
  Clerk,
  ReceiptDto,
  resetSeen,
  seen,
  Start,
} from "./fixtures/run-context.workflow.js";
import { erasedOn, erasedWhileAtWork } from "../helpers/erased.js";

sqliteFilePerTest();
beforeEach(resetSeen);
afterEach(() => vi.restoreAllMocks());

const TENANT: ErasureScope = { kind: ErasureKind.Tenant, tenantId: "default" };
const INPUT = { text: "go" };

const start = (app: TestApp, options: ExecutionOptions) => execute(app, Start, INPUT, options);

const treesOf = async (app: TestApp): Promise<readonly ScopedTree[]> =>
  (await app.resolve(ExecutionLeaseRepository).treesOfScope(TENANT, { limit: 10 })).items;

/** A start an exhausted budget refuses: its id was claimed. */
async function refusedByBudget(app: TestApp, options: ExecutionOptions): Promise<void> {
  const limit = vi.spyOn(TestTenantDailyBudget.prototype, "maxSpend").mockReturnValue(usd(0));
  await expect(start(app, options)).rejects.toBeInstanceOf(LimitError.Budget);
  limit.mockRestore();
}

/** A start whose process is gone between the claim and the thread. */
async function diedBeforeItsThread(app: TestApp, options: ExecutionOptions): Promise<void> {
  const created = vi
    .spyOn(app.resolve(ExecutionRecordRepository), "createThread")
    .mockRejectedValueOnce(new Error("the process is gone"));
  await expect(start(app, options)).rejects.toThrow("the process is gone");
  created.mockRestore();
}

const applications = [
  ["in memory", testWith(CheckoutApplication)],
  ["on SQLite", testWith(SqliteCheckoutApplication, { storage: "listed" })],
] as const;

describe.each(applications)("#1471: a tree with a claimed id and no thread (%s)", (_name, test) => {
  for (const [what, leave] of [
    ["a start an exhausted budget refused", refusedByBudget],
    ["a start that died before its thread", diedBeforeItsThread],
  ] as const)
    for (const [by, selection, options] of [
      ["its owner", { ownerId: "ann" }, { ownerId: "ann" }],
      ["its tenant", {}, { ownerId: "ann" }],
      ["its tenant, claimed with no key at all", {}, {}],
    ] as const)
      test(`${what} is erased by ${by}, and a second time`, async ({ app, mockModel }) => {
        mockModel(Clerk).thenReturnAlways(replyWith(ReceiptDto, { text: "Done." }));
        await app.ready();
        await leave(app, options);
        const [left] = await treesOf(app);
        expect(left).toMatchObject({ isErased: false });
        expect(left?.threadId).toBeUndefined();

        const report = await erasedOn(app, selection);

        expect(report).toMatchObject({
          status: EraseStatus.Completed,
          trees: { total: 1, cancelled: 0 },
          unfinishedUndo: [],
        });
        const executionId = left?.rootExecutionId ?? "";
        expect(await treesOf(app)).toMatchObject([
          { rootExecutionId: executionId, isErased: true },
        ]);
        await expect(
          app
            .resolve(ExecutionLeaseRepository)
            .claimExecutionId({ executionId, tenantId: "default", ...options, threadId: "late" }),
        ).rejects.toBeInstanceOf(ExecutionError.Erased);
        // the block is gone with the request: the owner starts again, and is erased again
        await start(app, options);
        expect((await erasedOn(app, selection)).status).toBe(EraseStatus.Completed);
        expect((await treesOf(app)).map((tree) => tree.isErased)).toEqual([true, true]);
      });

  for (const options of [{ ownerId: "ann" }, { ownerId: "ann", threadId: "th" }] as const)
    test(`a start that is slow between its claim and its thread is refused once it was erased (${Object.keys(options).join(", ")})`, async ({
      app,
      mockModel,
    }) => {
      mockModel(Clerk).thenReturnAlways(replyWith(ReceiptDto, { text: "Done." }));
      await app.ready();
      const records = app.resolve(ExecutionRecordRepository);
      const createThread = records.createThread.bind(records);
      const threads: string[] = [];
      const asked: NewThread[] = [];
      let erasure: Awaited<ReturnType<typeof erasedWhileAtWork>> | undefined;
      vi.spyOn(records, "createThread").mockImplementationOnce(async (thread) => {
        asked.push(thread);
        erasure = await erasedWhileAtWork(app, { ownerId: "ann" });
        threads.push(await createThread(thread));
        return threads[0] ?? "";
      });

      await expect(start(app, options)).rejects.toBeInstanceOf(ExecutionError.Erased);
      expect((await erasure?.completed())?.status).toBe(EraseStatus.Completed);

      // its late write is refused in the store: no thread comes back after the report
      expect(threads).toEqual([]);
      expect(seen.payments).toHaveLength(0);
      // and the refused start leaves nothing: no thread, no record, no tree that is not marked erased
      expect(asked).toHaveLength(1);
      for (const { workflow, tenantId, threadId } of asked)
        // with no thread named the store would have made its id: the refusal above is all there is to see
        if (threadId !== undefined)
          expect(await records.hasThread(workflow, tenantId, threadId)).toBe(false);
      const trees = await treesOf(app);
      expect(trees.map(({ isErased }) => isErased)).toEqual([true]);
      for (const { tenantId, rootExecutionId } of trees)
        expect(await records.findByTenantIdAndRunId(tenantId, rootExecutionId)).toBeUndefined();
    });
});
