/**
 * #1860: an undo that fails fails the execution, whoever ran it. A child undoes its own steps in its parent's step; a cancel ends that
 * step's run first, so nobody read the child's failure and the call resolved `cancelled`, with the refund missing.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { errorRecordOf, RecordedError } from "../../src/core/error-record.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { treeErrorOf } from "../../src/app/compensation/tree-failures.js";
import {
  CompensationEntryStatus,
  CompensationReason,
  CompensationStatus,
  type CompensationEntry,
  type CompensationRecord,
} from "../../src/flow/compensation.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { ExecutionHistoryRepository } from "../../src/index.js";
import { TestConcurrency, testWith } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { outbound, resetOutbound, undoApplicationOf } from "./fixtures/undo-outbound.fixture.js";

sqliteFilePerTest();
beforeEach(resetOutbound);

const THREAD = "t-undo";
const PARTS = ["root", "child", "grandchild", "far", "join", "joinInFlight"] as const;
/** Who was at work when the first branch of the part's join ended. */
const togetherIn = (part: (typeof PARTS)[number]) =>
  part.startsWith("join") ? ["charge", "sibling"] : [];

for (const store of ["memory", "sqlite"] as const) {
  const { application, starts } = undoApplicationOf(`failing-${store}`, "none", store === "sqlite");

  describe(`an undo that throws; ${store}`, () => {
    const test = testWith(application, { storage: "listed", concurrency: TestConcurrency.Real });

    for (const part of PARTS)
      for (const end of ["failure", "cancel"] as const)
        test(`${part}, ${end}: the execution fails and names the step, once`, async ({ app }) => {
          outbound.isRefundFailing = true;
          if (end === "cancel") outbound.afterCharge = () => app.cancel(THREAD);

          const failure: unknown = await execute(
            app,
            starts[part],
            { text: "pay" },
            { threadId: THREAD },
          ).catch((error: unknown) => error);

          expect(failure).toMatchObject({
            code: "execution.compensation-failed",
            message: expect.stringContaining("refund-action (compensates charge-action)") as string,
            failures: [
              {
                status: "failed",
                compensated: { component: { name: "charge-action" } },
                error: { message: "the bank is closed" },
              },
            ],
          });
          expect((failure as { failures: unknown[] }).failures).toHaveLength(1);
          expect(outbound.sent).toEqual(["charge"]);
          expect(outbound.workedTogether).toEqual(togetherIn(part));
          const [kept] = await app
            .resolve(ExecutionHistoryRepository)
            .findAllByExecutionId("execution-1");
          expect(kept).toMatchObject({ status: "failed" });
          expect(JSON.stringify(kept)).toContain("refund-action (compensates charge-action)");
        });

    for (const end of ["failure", "cancel"] as const)
      test(`a refund on the flow's own side path that failed and was dealt with, then ${end}: not told again`, async ({
        app,
      }) => {
        outbound.isRefundFailing = true;
        if (end === "cancel") outbound.afterNotice = () => app.cancel(THREAD);

        const call = execute(app, starts.byHand, { text: "pay" }, { threadId: THREAD });
        const ended = await call.then(
          ({ status }) => status,
          (error: unknown) => String((error as { code?: unknown }).code),
        );

        expect(ended).toBe(end === "cancel" ? "cancelled" : "step.action");
      });

    for (const part of [...PARTS, "finished"] as const)
      test(`${part}: a cancel that comes while the undo of a failure runs, and that undo fails: told`, async ({
        app,
      }) => {
        outbound.isRefundFailing = true;
        outbound.beforeRefund = () => app.cancel(THREAD);

        await expect(
          execute(app, starts[part], { text: "pay" }, { threadId: THREAD }),
        ).rejects.toMatchObject({
          code: "execution.compensation-failed",
          failures: [{ compensated: { component: { name: "charge-action" } } }],
        });
      });

    for (const part of ["cut", "cutQuorum"] as const) {
      test(`${part}: a child its sibling cut short, whose refund fails, fails the join past its .onError`, async ({
        app,
      }) => {
        outbound.isRefundFailing = true;

        await expect(
          execute(app, starts[part], { text: "pay" }, { threadId: THREAD }),
        ).rejects.toMatchObject({
          code: "execution.compensation-failed",
          failures: [
            {
              compensated: { component: { name: "charge-action" } },
              error: { message: "the bank is closed" },
            },
          ],
        });
        expect(outbound.sent).toEqual(["charge"]);
      });

      test(`${part}: with its refund made, the flow goes on`, async ({ app }) => {
        const ended = await execute(app, starts[part], { text: "pay" }, { threadId: THREAD });

        expect(ended.status).toBe("finished");
        expect(outbound.sent).toEqual(
          part === "cut" ? ["charge", "refund", "notice"] : ["charge", "refund"],
        );
      });
    }
  });
}

describe("treeErrorOf", () => {
  const recordOf = (name: string) => ({
    name,
    kind: ComponentKind.Action,
    promptHash: undefined,
    schemaHash: undefined,
  });
  /** An undo of the step `key`. */
  const undoOf = (
    key: string,
    status = CompensationStatus.Failed,
    reason = CompensationReason.ExecutionCancelled,
  ): CompensationRecord => ({
    compensated: {
      component: recordOf(`${key}-action`),
      nodeId: `${key}-action`,
      visitNumber: 1,
      idempotencyKey: key,
      callId: undefined,
      itemIndex: undefined,
      copyNumber: 1,
      toolLoopIteration: undefined,
      validationAttempts: 0,
    },
    compensator: recordOf("refund-action"),
    reason,
    status,
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: "2026-01-01T00:00:01.000Z",
  });
  const entryOf = (
    undo: CompensationRecord | undefined,
    status = CompensationEntryStatus.Closed,
  ): Pick<CompensationEntry, "status" | "undo"> => ({
    status,
    ...(undo === undefined ? {} : { undo }),
  });
  const failuresOf = (error: unknown): readonly CompensationRecord[] =>
    (error as { readonly failures: readonly CompensationRecord[] }).failures;
  const cause = new Error("cancelled");

  it("is the cause itself when every undo succeeded, and for a step nothing undid", () => {
    const entries = [
      entryOf(undoOf("a", CompensationStatus.Compensated)),
      entryOf(undefined),
      entryOf(undoOf("b"), CompensationEntryStatus.Open),
    ];

    expect(treeErrorOf(cause, entries, [])).toBe(cause);
  });

  it("names every failed undo, a child's too, caused by what ended the tree", () => {
    const [own, childs] = [undoOf("own"), undoOf("childs")];

    const error = treeErrorOf(cause, [entryOf(childs), entryOf(own)], [own]);

    expect(error).toBeInstanceOf(ExecutionError.CompensationFailed);
    expect(error).toMatchObject({ cause });
    expect(failuresOf(error)).toEqual([childs, own]);
  });

  it("a failed undo the flow ran on a side path is the flow's: not told; this unwind's own always is", () => {
    const failed = undoOf("handled", CompensationStatus.Failed, CompensationReason.SidePath);

    expect(treeErrorOf(cause, [entryOf(failed)], [])).toBe(cause);
    expect(failuresOf(treeErrorOf(cause, [entryOf(failed)], [failed]))).toEqual([failed]);
  });

  it.each([
    CompensationReason.JoinFailed,
    CompensationReason.QuorumExcluded,
    CompensationReason.StepFailed,
    CompensationReason.ExecutionFailed,
  ])("a failed undo no side path takes is told, once: %s", (reason) => {
    const failed = undoOf("lost", CompensationStatus.Failed, reason);

    expect(failuresOf(treeErrorOf(cause, [entryOf(failed)], []))).toEqual([failed]);
    expect(failuresOf(treeErrorOf(cause, [entryOf(failed)], [failed]))).toEqual([failed]);
  });

  it("a failure the cause names already is not told twice; another one joins it", () => {
    const [told, other] = [undoOf("told"), undoOf("other")];
    const failed = new ExecutionError.CompensationFailed({ failures: [told], cause });

    expect(treeErrorOf(failed, [entryOf(told)], [])).toBe(failed);
    expect(failuresOf(treeErrorOf(failed, [entryOf(told), entryOf(other)], []))).toEqual([
      told,
      other,
    ]);
  });

  it("a cause rebuilt from its record names its failures in its text: only this unwind's own are added", () => {
    const [told, own] = [undoOf("told"), undoOf("own")];
    const failed = new ExecutionError.CompensationFailed({ failures: [told], cause });
    const rebuilt = new RecordedError(errorRecordOf(failed));

    expect(treeErrorOf(rebuilt, [entryOf(told)], [])).toBe(rebuilt);
    expect(failuresOf(treeErrorOf(rebuilt, [entryOf(told), entryOf(own)], [own]))).toEqual([own]);
  });
});
