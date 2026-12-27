/**
 * #1621 — a fork's own cap, `maxSpendUsd` and `maxTokens`: it ends the fork like any exhausted budget, under the name
 * `fork-budget`, next to the application's budgets, and says nothing of the source's spend. A cap that is no amount is
 * refused before anything is read: it would bound nothing.
 */
import { describe, expect, vi } from "vitest";
import { Application, ExecutionStatus, LimitError } from "../../../src/index.js";
import { replyWith, testWith } from "../../../src/testing/index.js";
import { usd, type Usd } from "../../../src/units/index.js";
import { OfferDraftDto } from "../../flow/fixtures/dtos.js";
import { TestExecutionBudget, TestTenantDailyBudget } from "../../flow/fixtures/budgets.js";
import { ForkLoopApplication, approvedReply } from "./fork-fixture.js";
import { ranLoop } from "./fork-loop-run.js";

const test = testWith(ForkLoopApplication);
const FROM = { fromStep: "edit-kit-agent:2" } as const;
const dear = () => replyWith(OfferDraftDto, { text: "d3" }, { cost: usd(0.5) });

describe("#1621: a fork's own cap", () => {
  test("stops it before the next step, as fork-budget", async ({ app, mockModel }) => {
    const { source, edit, review } = await ranLoop({ app, mockModel });
    edit.thenReturn(dear());

    const refused: unknown = await app
      .fork({ ...FROM, executionId: source.executionId, maxSpendUsd: usd(0.4) })
      .catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(LimitError.Budget);
    expect(refused).toMatchObject({ budget: { name: "fork-budget" }, spent: 0.5 });
    expect(review.requests).toHaveLength(3);
  });

  test("with room left does not end it", async ({ app, mockModel }) => {
    const { source, edit, review } = await ranLoop({ app, mockModel });
    edit.thenReturn(dear());
    review.thenReturn(approvedReply());

    const forked = await app.fork({
      ...FROM,
      executionId: source.executionId,
      maxSpendUsd: usd(0.6),
      maxTokens: 600_000,
    });

    expect(forked.status).toBe(ExecutionStatus.Finished);
  });

  test("never loosens the application's own budgets: the tenant's counts what the source spent, the execution's holds", async ({
    app,
    mockModel,
  }) => {
    const { source, edit } = await ranLoop({ app, mockModel });
    const request = { ...FROM, executionId: source.executionId, maxSpendUsd: usd(10) };
    const execution = vi.spyOn(TestExecutionBudget.prototype, "maxSpend").mockReturnValue(usd(0.3));
    edit.thenReturn(dear());

    await expect(app.fork(request)).rejects.toMatchObject({
      budget: { name: "test-execution-budget" },
    });
    execution.mockRestore();
    // the first fork spent 0.5 of the tenant's day
    vi.spyOn(TestTenantDailyBudget.prototype, "maxSpend").mockReturnValue(usd(0.5));
    await expect(app.fork(request)).rejects.toMatchObject({
      budget: { name: "test-tenant-daily-budget" },
    });
    expect(edit.requests).toHaveLength(3);
  });

  for (const [what, cap] of [
    ["maxSpendUsd NaN", { maxSpendUsd: Number.NaN as Usd }],
    ["maxSpendUsd 0", { maxSpendUsd: 0 as Usd }],
    ["maxSpendUsd -1", { maxSpendUsd: -1 as Usd }],
    ["maxTokens NaN", { maxTokens: Number.NaN }],
    ["maxTokens 1.5", { maxTokens: 1.5 }],
    ["maxTokens 0", { maxTokens: 0 }],
  ] as const)
    test(`that is no amount is refused before the source is read: ${what}`, async ({ app }) => {
      await expect(app.fork({ ...FROM, executionId: "nobody", ...cap })).rejects.toThrow(
        /app\.fork: (maxSpendUsd|maxTokens) must be/u,
      );
    });
});
