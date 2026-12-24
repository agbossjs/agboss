import { afterEach, describe, expect, vi } from "vitest";
import { FileError } from "../../../src/core/error-families/remote-errors.js";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { FileUnavailableReason } from "../../../src/files/file-errors.js";
import type { UsageRecord } from "../../../src/finops/usage.js";
import { ExecutionRecordRepository, type App } from "../../../src/index.js";
import { InMemoryCostLedgerRepository } from "../../../src/infrastructure/cost-ledger.repository.js";
import { InMemoryExecutionHistoryRepository } from "../../../src/infrastructure/execution-history.repository.js";
import { testWith } from "../../../src/testing/index.js";
import { versionOf } from "../../../src/turns/index.js";
import { execute } from "../../helpers/flow.js";
import {
  shared,
  SharedApplication,
  SharedParentStart,
  SharedStart,
} from "./fixtures/shared-error.workflow.js";

/**
 * #899: what a failure carries is one step's of one execution, never the error object's: two tenants whose
 * steps throw the very same object share nothing, one after the other or at once, as a root and as a child.
 */

const test = testWith(SharedApplication);

/** Errors a project may keep and throw again: one with no `usage` of its own, one that has it. */
const ERRORS: Readonly<Record<string, () => Error>> = {
  "an error without usage": () =>
    new FileError.Unavailable({
      message: "the store is down",
      reason: FileUnavailableReason.NotFound,
    }),
  "a step's own error": () =>
    new StepError.Action({ action: "shared-pay-action", cause: new Error("down") }),
};

const kept = () => {
  const saved = vi.spyOn(InMemoryExecutionHistoryRepository.prototype, "save");
  const written = vi.spyOn(InMemoryCostLedgerRepository.prototype, "saveAll");
  return {
    recordOf: (tenantId: string) => {
      const record = saved.mock.calls.map(([one]) => one).findLast((r) => r.tenantId === tenantId);
      if (record === undefined) throw new Error(`no history of ${tenantId}`);
      return record;
    },
    ledgerUsd: () =>
      written.mock.calls.flatMap(([, entries]) => entries).reduce((sum, e) => sum + e.costUsd, 0),
  };
};

const as = (tenantId: string) => ({ tenant: { tenantId } });

/** Both pay before either throws. */
const together = (): (() => Promise<void>) => {
  let waiting = 0;
  let release = (): void => undefined;
  const both = new Promise<void>((resolve) => {
    release = resolve;
  });
  return () => {
    waiting += 1;
    if (waiting === 2) release();
    return both;
  };
};

const failRoot = (app: Pick<App, "execute">, tenantId: string, amount: number) =>
  expect(execute(app, SharedStart, { amount }, as(tenantId))).rejects.toBe(shared.error);

describe("#899: one error object thrown in two executions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    shared.paid = () => Promise.resolve();
  });

  describe.each(Object.entries(ERRORS))("%s", (_name, made) => {
    describe.each(["one after the other", "at once"])("%s", (order) => {
      const both = async (run: (tenantId: string, amount: number) => Promise<void>) => {
        shared.error = made();
        if (order === "at once") shared.paid = together();
        const first = run("acme", 60);
        if (order !== "at once") await first;
        await Promise.all([first, run("globex", 50)]);
      };

      test("as roots: each tenant's history and turn hold its own step and spend", async ({
        app,
      }) => {
        const stores = kept();

        await both((tenantId, amount) => failRoot(app, tenantId, amount));

        expect(stores.ledgerUsd()).toBe(110);
        for (const [tenantId, amount] of [
          ["acme", 60],
          ["globex", 50],
        ] as const) {
          const record = stores.recordOf(tenantId);
          expect(record.spend).toMatchObject({ totalUsd: amount, calls: 1 });
          expect(record.actionCalls).toHaveLength(1);
          const steps = record.steps.filter(({ step }) => step.nodeId === "shared-pay-action");
          expect(steps).toHaveLength(1);
          expect(steps[0]).toMatchObject({
            inputHash: versionOf({ payment: { amount } }),
            spend: { totalUsd: amount },
          });
          const turn = await app
            .resolve(ExecutionRecordRepository)
            .findByTenantIdAndRunId(tenantId, record.executionId);
          expect(turn?.costUsd).toBe(amount);
        }
      });

      test("as children: neither parent holds the other's spend, and no budget stops it", async ({
        app,
      }) => {
        const stores = kept();

        await both(async (tenantId, amount) => {
          const result = await execute(app, SharedParentStart, { amount }, as(tenantId));
          expect(result.spend).toMatchObject({ totalUsd: amount, calls: 1 });
          const [child] = result.children;
          expect(child?.spend).toMatchObject({ totalUsd: amount, calls: 1 });
          expect(child?.actionCalls).toHaveLength(1);
          expect(child?.steps.filter(({ step }) => step.nodeId === "shared-pay-action")).toEqual([
            expect.objectContaining({ inputHash: versionOf({ payment: { amount } }) }),
          ]);
        });

        expect(stores.ledgerUsd()).toBe(110);
      });
    });
  });

  test("the error shows no tenant the other's spend", async ({ app }) => {
    const error = new StepError.Action({ action: "shared-pay-action", cause: new Error("down") });
    shared.error = error;
    const shown = (): readonly UsageRecord[] => error.usage;

    await failRoot(app, "acme", 60);
    expect(shown().map(({ costUsd }) => costUsd)).toEqual([60]);
    await failRoot(app, "globex", 50);
    expect(shown()).toEqual([]);
  });
});
