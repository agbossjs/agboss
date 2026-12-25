/** `app.stop` keeps what a tree finished: a step that fails after the stop was accepted undoes nothing (#1341). */
import { beforeEach, describe, expect } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { CompensationStatus, ExecutionStatus } from "../../src/index.js";
import { TestConcurrency, testWith, type TestApp } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  kept,
  PART_SHAPES,
  resetKept,
  SHAPES,
  SqliteStopKeepsApplication,
  StopKeepsApplication,
} from "./fixtures/stop-keeps-finished.workflow.js";

sqliteFilePerTest();
beforeEach(resetKept);

const refunds = (): number => kept.ran.filter((name) => name === "refund").length;
const atWork = (): Promise<void> =>
  until(
    () => kept.ran.includes("failing") && kept.ran.includes("pay"),
    "the payment, and the step in flight",
  );
const historyOf = async (app: TestApp): Promise<readonly string[]> =>
  (await app.getStatusHistory("t")).map((change) => change.toStatus);

describe.each([
  ["in memory", StopKeepsApplication, undefined],
  ["SQLite", SqliteStopKeepsApplication, "listed" as const],
] as const)("app.stop keeps what was finished (%s)", (_store, application, storage) => {
  const test = testWith(application, {
    concurrency: TestConcurrency.Real,
    ...(storage === undefined ? {} : { storage }),
  });
  const started = (app: TestApp, start: (typeof SHAPES)[number][1]): Promise<string> =>
    execute(app, start, { note: "n" }, { threadId: "t" }).then(
      (output) => output.status,
      (error: unknown) => `threw ${String(error)}`,
    );

  for (const [shape, start] of SHAPES) {
    for (const mode of [InterruptMode.AfterStep, InterruptMode.Immediate])
      test(`${shape}: it fails after an ${mode} stop, and nothing is undone`, async ({ app }) => {
        const call = started(app, start);
        await atWork();
        const stopping = app.stop("t", { mode });
        await until(async () => (await historyOf(app)).includes("stopping"), "the stop's mark");
        kept.fail();
        expect(await call).toBe(ExecutionStatus.Stopped);
        await stopping;
        expect(refunds()).toBe(0);
        expect(kept.ran).not.toContain("after");
        expect((await historyOf(app)).at(-1)).toBe("stopped");
      });

    test(`${shape}: it fails with no stop, and the payment is given back once`, async ({ app }) => {
      const call = started(app, start);
      await atWork();
      kept.fail();
      await call;
      expect(refunds()).toBe(1);
    });

    test(`${shape}: a cancel with no stop gives the payment back once`, async ({ app }) => {
      const call = started(app, start);
      await atWork();
      const cancelling = app.cancel("t");
      await until(async () => (await historyOf(app)).includes("cancelling"), "the cancel's mark");
      kept.fail();
      expect(await call).toBe(ExecutionStatus.Cancelled);
      await cancelling;
      expect(refunds()).toBe(1);
    });

    test(`${shape}: a cancel after the stop still gives the payment back once`, async ({ app }) => {
      const call = started(app, start);
      await atWork();
      const stopping = app.stop("t");
      await until(async () => (await historyOf(app)).includes("stopping"), "the stop's mark");
      const cancelling = app.cancel("t");
      await until(async () => (await historyOf(app)).includes("cancelling"), "the cancel's mark");
      kept.fail();
      expect(await call).toBe(ExecutionStatus.Cancelled);
      await Promise.all([stopping, cancelling]);
      expect(refunds()).toBe(1);
    });
  }

  for (const [shape, start] of PART_SHAPES)
    for (const [answer, bank, status] of [
      ["pays it", () => Promise.resolve(), CompensationStatus.Compensated],
      [
        "declines it",
        () => Promise.reject(new Error("the bank refused")),
        CompensationStatus.Failed,
      ],
    ] as const)
      test(`${shape}: a stop comes while the refund runs, the bank ${answer}: stopped, the refund named as it ended`, async ({
        app,
      }) => {
        let answered = (): void => undefined;
        const answering = new Promise<void>((resolve) => {
          answered = resolve;
        });
        kept.bank = () => answering.then(bank);
        const call = execute(app, start, { note: "n" }, { threadId: "t" });
        await atWork();
        kept.fail();
        await until(() => refunds() === 1, "the refund");
        const stopping = app.stop("t");
        await until(async () => (await historyOf(app)).includes("stopping"), "the stop's mark");
        answered();

        const { status: end, compensations } = await call;
        await stopping;
        expect(end).toBe(ExecutionStatus.Stopped);
        expect(compensations.map((undo) => undo.status)).toEqual([status]);
        expect(refunds()).toBe(1);
        expect(kept.ran).not.toContain("after");
      });
});
