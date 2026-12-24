/**
 * #1614 — the sweep that finishes a requested stop does not need the checkpoint: a tree whose undo was held, and whose
 * checkpoint is damaged since, still ends stopped instead of failing at every sweep.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect } from "vitest";
import { HELD_STOP_KEY } from "../../src/app/interrupt-requests.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import type { ExecutionTree } from "../../src/infrastructure/execution-tree.repository.js";
import { CompensationReason } from "../../src/flow/compensation.js";
import {
  markUnwinding,
  UNWINDING_KEY,
} from "../../src/flow/runtime/compensation/unwinding-marks.js";
import { ExecutionStatus, InterruptMode } from "../../src/index.js";
import { testWith, type VirtualClock } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { execute } from "../helpers/flow.js";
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
const THREAD = "t-damaged";

afterEach(() => {
  paid.length = 0;
  ran.length = 0;
  booking.during = undefined;
});

function changed(statement: string): number {
  const database = new DatabaseSync(file.path);
  try {
    return Number(database.prepare(statement).run().changes);
  } finally {
    database.close();
  }
}

/** A tree at rest after its booking, whose undo needs a payment no key opens. */
async function booked(app: TestApp) {
  await execute(app, SeedStart, { text: "order 42" });
  changed(
    String.raw`UPDATE outbound_calls SET record = replace(record, '\"d\":\"', '\"d\":\"AAAA')`,
  );
  booking.during = () => app.pause(THREAD, { mode: InterruptMode.AfterStep });
  const paused = await execute(app, UndoStart, { text: "order 42" }, { threadId: THREAD });
  expect(paused.status).toBe(ExecutionStatus.Paused);
  return { tenantId: "default", rootExecutionId: paused.executionId };
}

/** Every checkpoint of the file damaged (no key is at fault), then the stop's request alone, and what the sweeps make of it. */
async function endOfStop(app: TestApp, clock: VirtualClock, tree: ExecutionTree) {
  expect(changed("UPDATE checkpoints SET checkpoint = CAST('{' AS BLOB)")).toBeGreaterThan(0);
  await app.resolve(ExecutionLeaseRepository).requestStop(tree, InterruptMode.AfterStep);
  const value = { kind: "stop", requestedAt: "2026-01-05T09:00:00.000Z", ownerId: null };
  await app.resolve(ExecutionTreeRepository).saveIfAbsentInTree(tree, HELD_STOP_KEY, value);
  for (let sweep = 0; sweep < 6; sweep += 1) await clock.advance(SWEEP_EVERY);
  return (await app.getStatusHistory(THREAD)).at(-1)?.toStatus;
}

test("a tree held mid-undo, its checkpoint damaged: the sweep ends it stopped, nothing undone", async ({
  app,
  clock,
}) => {
  const tree = await booked(app);
  await expect(app.cancel(THREAD)).rejects.toBeInstanceOf(ExecutionError.HoldUndoBlocked);

  expect(await endOfStop(app, clock, tree)).toBe("stopped");
  expect((await app.listHeld()).items).toEqual([]);
  expect({ ran, paid }).toEqual({ ran: ["booked"], paid: ["primary"] });
});

test("a tree whose holder died mid-undo, its checkpoint damaged: the sweep ends it stopped, nothing undone", async ({
  app,
  clock,
}) => {
  const tree = await booked(app);
  // what a process that died in the undo leaves: the mark, and a record that still says it runs
  await markUnwinding(
    { trees: app.resolve(ExecutionTreeRepository), tree, key: UNWINDING_KEY },
    { reason: CompensationReason.ExecutionCancelled, cause: { name: "Error", message: "gone" } },
  );
  expect(
    changed(`UPDATE terns SET status = 'running' WHERE run_id = '${tree.rootExecutionId}'`),
  ).toBe(1);

  expect(await endOfStop(app, clock, tree)).toBe("stopped");
  expect({ ran, paid }).toEqual({ ran: ["booked"], paid: ["primary"] });
  // its end is whole: neither its keys nor its checkpoints stay behind
  const keys = app.resolve(ExecutionTreeRepository);
  expect(await keys.findByIdInTree(tree, HELD_STOP_KEY)).toBeUndefined();
  expect(await keys.findByIdInTree(tree, UNWINDING_KEY)).toBeUndefined();
  expect(changed("UPDATE checkpoints SET checkpoint = checkpoint")).toBe(0);
});
