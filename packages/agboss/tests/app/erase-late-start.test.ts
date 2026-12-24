/**
 * #1471 — a start that is slow, or whose instance stalls, goes on after the erasure of its owner has completed. Nothing it
 * writes then is kept: the store looks at its tree's mark inside each write. Its thread was opened again meanwhile by a new
 * request, so nothing that is gone keeps the late write out. On both stores of the core.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { EraseStatus } from "../../src/app/erase-types.js";
import { ExecutionLeaseLostError } from "../../src/index.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { ErasureKind } from "../../src/infrastructure/execution-erasure.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { ms, usd } from "../../src/units/index.js";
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
import { until } from "../helpers/until.js";

sqliteFilePerTest();
beforeEach(resetSeen);
afterEach(() => vi.restoreAllMocks());

const TENANT = "default";
const WORKFLOW = "checkout-workflow";
const OWNER = { ownerId: "ann" };
const LATE = { text: "late personal text" };

/** The owner's erasure, which gives up on a start that cannot answer its cancel. */
async function erasedOwner(app: TestApp): Promise<void> {
  const report = await erasedOn(app, OWNER, { undoDrainTimeout: ms(0), abandonUndo: true });
  expect(report.status).toBe(EraseStatus.Completed);
}

/** The same erasure at the point where everything is erased and it waits for the holders: a write goes on before its own timeout. */
const erasedAtWork = (app: TestApp) =>
  erasedWhileAtWork(app, OWNER, { undoDrainTimeout: ms(0), abandonUndo: true });

/** A new request of the owner opened the thread again: what the late start would write has a thread to land on. */
const reopened = (app: TestApp, threadId: string): Promise<string> =>
  app
    .resolve(ExecutionRecordRepository)
    .createThread({ workflow: WORKFLOW, tenantId: TENANT, threadId, ...OWNER });

/** The start stalls once at `method` of the record store; `meanwhile` erases; then it goes on. What the stalled write gave, or was refused with. */
function stalledAt(
  app: TestApp,
  method: "createThread" | "append",
  meanwhile: (given: unknown) => Promise<void>,
): unknown[] & { readonly refusals: unknown[] } {
  const records = app.resolve(ExecutionRecordRepository);
  const original = (Reflect.get(records, method) as (...args: unknown[]) => unknown).bind(records);
  const written = Object.assign([] as unknown[], { refusals: [] as unknown[] });
  vi.spyOn(records, method).mockImplementationOnce(async (...args: unknown[]) => {
    await meanwhile(args[0]);
    try {
      const value = await original(...args);
      written.push(value);
      return value as never;
    } catch (error) {
      written.refusals.push(error);
      throw error;
    }
  });
  return written;
}

/** The records and threads the store keeps of the erased starts. */
async function keptOf(app: TestApp, threads: readonly string[]): Promise<readonly unknown[]> {
  const records = app.resolve(ExecutionRecordRepository);
  const trees = await app
    .resolve(ExecutionLeaseRepository)
    .treesOfScope({ kind: ErasureKind.Tenant, tenantId: TENANT }, { limit: 10 });
  const ofTrees = await Promise.all(
    trees.items.map((tree) => records.findByTenantIdAndRunId(TENANT, tree.rootExecutionId)),
  );
  const ofThreads = await Promise.all(threads.map((id) => records.lastTurns(TENANT, id, 10)));
  return [...ofTrees, ...ofThreads.flat()].filter((kept) => kept !== undefined);
}

const applications = [
  ["in memory", testWith(CheckoutApplication)],
  ["on SQLite", testWith(SqliteCheckoutApplication, { storage: "listed" })],
] as const;

describe.each(applications)("#1471: a start that goes on after its erasure (%s)", (_name, test) => {
  for (const [what, options] of [
    ["a thread it named", { ...OWNER, threadId: "th" }],
    ["a minted thread", OWNER],
  ] as const)
    test(`on ${what}, stalled before it creates it: the thread is not created`, async ({
      app,
      mockModel,
    }) => {
      mockModel(Clerk).thenReturnAlways(replyWith(ReceiptDto, { text: "Done." }));
      await app.ready();
      let erasure: Awaited<ReturnType<typeof erasedAtWork>> | undefined;
      const threads = stalledAt(app, "createThread", async () => {
        erasure = await erasedAtWork(app);
      });

      await expect(execute(app, Start, LATE, options)).rejects.toBeInstanceOf(
        ExecutionError.Erased,
      );
      expect((await erasure?.completed())?.status).toBe(EraseStatus.Completed);

      expect(threads).toHaveLength(0);
      expect(await keptOf(app, ["th"])).toEqual([]);
      expect(seen.payments).toHaveLength(0);
    });

  for (const [what, isNew] of [
    ["a thread it created", true],
    ["a thread that was there", false],
  ] as const)
    test(`on ${what}, stalled before its record: no record of it is kept on the thread opened again`, async ({
      app,
      mockModel,
    }) => {
      mockModel(Clerk).thenReturnAlways(replyWith(ReceiptDto, { text: "Done." }));
      await app.ready();
      if (!isNew) await execute(app, Start, { text: "before" }, { ...OWNER, threadId: "th" });
      const payments = seen.payments.length;
      const written = stalledAt(app, "append", async () => {
        await erasedOwner(app);
        await reopened(app, "th");
      });

      // stalled for longer than its lease: the caller hears that, and the store refuses the write itself
      await expect(execute(app, Start, LATE, { ...OWNER, threadId: "th" })).rejects.toBeInstanceOf(
        ExecutionLeaseLostError,
      );
      await until(() => written.refusals.length > 0, "the late write is refused");
      expect(written.refusals[0]).toBeInstanceOf(ExecutionError.Erased);
      expect(written).toHaveLength(0);

      expect(await keptOf(app, ["th"])).toEqual([]);
      expect(seen.payments).toHaveLength(payments);
      // the owner's new requests go on as before, on the same thread
      await execute(app, Start, { text: "after" }, { ...OWNER, threadId: "th" });
      expect(await keptOf(app, ["th"])).toHaveLength(2);
    });

  for (const [what, options] of [
    ["a thread it named", { ...OWNER, threadId: "th" }],
    ["a minted thread", OWNER],
  ] as const)
    test(`on ${what} that the idle sweep took before its record, stalled before it makes it again: no thread is left`, async ({
      app,
      mockModel,
    }) => {
      mockModel(Clerk).thenReturnAlways(replyWith(ReceiptDto, { text: "Done." }));
      await app.ready();
      const records = app.resolve(ExecutionRecordRepository);
      const again: unknown[][] = [];
      let erasure: Awaited<ReturnType<typeof erasedAtWork>> | undefined;
      let threadId = "";
      stalledAt(app, "append", async (turn) => {
        threadId = (turn as { readonly threadId: string }).threadId;
        await records.deleteIdleThreads(new Map([[WORKFLOW, new Date("2999-01-01")]]), () =>
          Promise.resolve(true),
        );
        again.push(
          stalledAt(app, "createThread", async () => {
            erasure = await erasedAtWork(app);
          }),
        );
      });

      await expect(execute(app, Start, LATE, options)).rejects.toBeInstanceOf(
        ExecutionError.Erased,
      );
      expect((await erasure?.completed())?.status).toBe(EraseStatus.Completed);

      expect(again.map((made) => made.length)).toEqual([0]);
      expect(await records.hasThread(WORKFLOW, TENANT, threadId)).toBe(false);
      expect(await records.threadOwner(WORKFLOW, TENANT, threadId)).toBeUndefined();
      expect(await keptOf(app, [threadId])).toEqual([]);
      expect(seen.payments).toHaveLength(0);
    });

  test("on a thread that was there, stalled while its budgets open: nothing of it is kept", async ({
    app,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturnAlways(replyWith(ReceiptDto, { text: "Done." }));
    await app.ready();
    await execute(app, Start, { text: "before" }, { ...OWNER, threadId: "th" });
    vi.spyOn(TestTenantDailyBudget.prototype, "maxSpend").mockImplementationOnce((async () => {
      await erasedOwner(app);
      await reopened(app, "th");
      return usd(1000);
    }) as never);

    await expect(execute(app, Start, LATE, { ...OWNER, threadId: "th" })).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );

    expect(await keptOf(app, ["th"])).toEqual([]);
  });
});
