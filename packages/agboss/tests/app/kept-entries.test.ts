/**
 * #1763 — the refund of a step cancelled in flight is known to its instance's memory only. Whatever ends that instance's
 * work on the tree with a hold keeps it in the checkpoint first; when that fails the tree is held all the same, and told.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, vi } from "vitest";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { SqliteCheckpointSaver } from "../../src/infrastructure/sqlite/sqlite-checkpoint-saver.js";
import { ExecutionStatus, InterruptMode } from "../../src/index.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { execute } from "../helpers/flow.js";
import { logged, resetLogged } from "../helpers/log.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  booking,
  paid,
  ran,
  SeedStart,
  UndoStart,
  UnsealedCallApplication,
} from "./fixtures/unsealed-call.workflow.js";

const file = sqliteFilePerTest();
const test = testWith(UnsealedCallApplication, { storage: "listed" });
const THREAD = "t-kept";
const ENVELOPE = String.raw`\"d\":\"`;
const LOST = `${ENVELOPE}AAAA`;

afterEach(() => {
  vi.restoreAllMocks();
  paid.length = 0;
  ran.length = 0;
  booking.during = undefined;
  resetLogged();
});

function changeCalls(from: string, to: string): void {
  const database = new DatabaseSync(file.path);
  try {
    database.prepare("UPDATE outbound_calls SET record = replace(record, ?, ?)").run(from, to);
  } finally {
    database.close();
  }
}

/** The booking, whose undo needs a payment no key opens, with `during` run while it books. */
async function bookedWhile(app: TestApp, during: () => Promise<unknown>) {
  await execute(app, SeedStart, { text: "order 42" });
  changeCalls(ENVELOPE, LOST);
  booking.during = during;
  return execute(app, UndoStart, { text: "order 42" }, { threadId: THREAD });
}

const lastStatus = async (app: TestApp) =>
  (await app.getStatusHistory(THREAD)).map((change) => change.toStatus).at(-1);

describe("#1763: the undo of a step cancelled in flight, met by a hold", () => {
  test("the checkpoint refuses the write: held all the same, and what may be lost is told", async ({
    app,
    clock,
  }) => {
    let isCancelling = false;
    const putWrites = Reflect.get(SqliteCheckpointSaver.prototype, "putWrites");
    vi.spyOn(SqliteCheckpointSaver.prototype, "putWrites").mockImplementation(function (
      this: SqliteCheckpointSaver,
      ...args: Parameters<SqliteCheckpointSaver["putWrites"]>
    ) {
      if (isCancelling || args[2].startsWith("agboss-held-undo"))
        return Promise.reject(new Error("disk full"));
      return putWrites.apply(this, args);
    });

    const wait = { done: false };
    const pending = bookedWhile(app, () => {
      isCancelling = true;
      return app.cancel(THREAD);
    }).finally(() => {
      wait.done = true;
    });
    for (let i = 0; i < 20 && !wait.done; i += 1) {
      await new Promise(setImmediate);
      await clock.advance(1000 as never);
    }
    const output = await pending;

    expect(output).toMatchObject({ status: ExecutionStatus.Paused, isHeld: true });
    expect((await app.listHeld()).items).toHaveLength(1);
    expect(await lastStatus(app)).toBe("held");
    const told = logged.filter((line) => line.code === "execution.undo-not-kept");
    expect(told).toHaveLength(1);
    expect(told[0]?.message).toContain("book-action");
    expect(told[0]?.message).not.toContain("disk full");
  });

  test("a cancel put off by an Immediate pause: the refund is made once the hold is lifted", async ({
    app,
    clock,
  }) => {
    const output = await bookedWhile(app, async () => {
      await app.pause(THREAD, { mode: InterruptMode.Immediate });
      await app.cancel(THREAD);
    }).catch((error: unknown) => error);
    expect({ output, status: await lastStatus(app) }).toMatchObject({ status: "held" });
    changeCalls(LOST, ENVELOPE);
    const [held] = (await app.listHeld()).items;

    await app.liftHold({ executionId: held?.executionId ?? "" });
    for (let sweep = 0; sweep < 6; sweep += 1) await clock.advance(SWEEP_EVERY);

    expect({ ran, paid }).toEqual({ ran: ["booked", "refunded"], paid: ["primary"] });
    expect(await lastStatus(app)).toBe("cancelled");
  });
});
