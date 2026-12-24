/**
 * #1925: a cancel bound to a hold of an execution the store keeps no paused run of — a newer one rests on its thread — is
 * refused with `ExecutionError.HoldUndoBlocked` when a checkpoint of its tree cannot be opened, the root's or only its
 * child's: `app.cancelHeld` and the hold policy's timed cancel alike. Nothing is changed, the tree stays held.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { executionControlOf } from "../../src/app/execution-control.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { ExecutionLeaseRepository } from "../../src/index.js";
import { definedOf } from "../../src/infrastructure/clock.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { logged, resetLogged } from "../helpers/log.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  HELD_CHILD_KEY,
  HELD_TTL,
  HeldChildApplication,
  HeldParentStart,
  reserved,
} from "./held-child.fixture.js";

const file = sqliteFilePerTest();
const test = testWith(HeldChildApplication, { storage: "listed" });
const THREAD = { threadId: "held-thread", ownerId: "owner-1" };

beforeEach(() => {
  vi.stubEnv(HELD_CHILD_KEY, "key-one");
  resetLogged();
  Object.assign(reserved, { done: 0, undone: 0 });
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const DESK = { id: "desk" };

/** Whose checkpoint is damaged: `=` the root's own thread, `<>` its child's. */
const DAMAGED = [
  { whose: "the root's checkpoint", threads: "=" },
  { whose: "only the child's checkpoint", threads: "<>" },
] as const;

/** Every sealed value of those checkpoints no longer opens; how many rows that changed. */
function damage(rootExecutionId: string, threads: "=" | "<>"): number {
  const database = new DatabaseSync(file.path);
  try {
    const { changes } = database
      .prepare(
        `UPDATE checkpoints SET checkpoint = CAST(replace(CAST(checkpoint AS TEXT), '"d":"', '"d":"AAAA') AS BLOB)
         WHERE root_id = ? AND thread_id ${threads} root_id AND instr(CAST(checkpoint AS TEXT), '"d":"') > 0`,
      )
      .run(rootExecutionId);
    return Number(changes);
  } finally {
    database.close();
  }
}

/** A tree at its child's question whose checkpoint is damaged, a newer execution's paused run stored for its thread; its id. */
async function withoutRow(app: TestApp, threads: "=" | "<>"): Promise<string> {
  const older = await execute(app, HeldParentStart, { text: "mail dana@acme.com" }, THREAD);
  const newer = await execute(app, HeldParentStart, { text: "mail dana@acme.com" }, THREAD);
  const row = await app
    .resolve(PausedExecutionRepository)
    .findByTenantIdAndThreadId("default", THREAD.threadId);
  expect(row?.run.runId).toBe(newer.executionId);
  expect(damage(older.executionId, threads)).toBeGreaterThan(0);
  return older.executionId;
}
/** The same tree, held. */
async function heldWithoutRow(app: TestApp, threads: "=" | "<>"): Promise<string> {
  const rootExecutionId = await withoutRow(app, threads);
  await app
    .resolve(ExecutionLeaseRepository)
    .raiseFrameworkHold(
      { tenantId: "default", rootExecutionId },
      { reason: HoldReason.RestoredValueInvalid },
    );
  return rootExecutionId;
}

/** The tree is held as it was, and no cancel is asked of it. */
async function expectUntouched(app: TestApp, executionId: string): Promise<void> {
  const tree = { tenantId: "default", rootExecutionId: executionId };
  const leases = app.resolve(ExecutionLeaseRepository);
  expect(reserved.undone).toBe(0);
  expect(await leases.isCancelRequested(tree)).toBe(false);
  expect((await leases.pauseOf(tree)).hold).toMatchObject({
    reason: HoldReason.RestoredValueInvalid,
    holdEpoch: 1,
  });
}

describe("#1925: a cancel of a held execution without a stored paused run, its undo unreadable", () => {
  for (const { whose, threads } of DAMAGED) {
    test(`app.cancelHeld, ${whose}: refused as a blocked undo`, async ({ app }) => {
      const executionId = await heldWithoutRow(app, threads);

      const { items } = await app.cancelHeld({ executionId, actor: DESK });

      expect(items).toMatchObject([
        { outcome: "failed", code: "execution.hold-undo-blocked", executionId },
      ]);
      await expectUntouched(app, executionId);
    });

    test(`cancelExecution, ${whose}: refused the same way, nothing undone`, async ({ app }) => {
      const rootExecutionId = await withoutRow(app, threads);
      const control = definedOf(executionControlOf(app), "the control");

      const cancelled = control.cancelExecution({
        ...{ tenantId: "default", rootExecutionId },
        threadId: THREAD.threadId,
      });

      await expect(cancelled).rejects.toBeInstanceOf(ExecutionError.HoldUndoBlocked);
      expect(reserved).toEqual({ done: 2, undone: 0 });
    });

    test(`the hold policy's timed cancel, ${whose}: told as a blocked undo`, async ({
      app,
      clock,
    }) => {
      const executionId = await heldWithoutRow(app, threads);

      await clock.advance(HELD_TTL);
      await vi.waitFor(async () => {
        await clock.advance(seconds(5));
        expect(logged.map((line) => line.code)).toContainEqual(
          expect.stringMatching(/^hold\.ttl-/u),
        );
      });

      const told = logged.filter((line) => line.code.startsWith("hold.ttl-"));
      expect(told[0]?.message).toContain("(execution.hold-undo-blocked)");
      expect(told[0]).toMatchObject({ code: "hold.ttl-undo-blocked", executionId });
      await expectUntouched(app, executionId);
    });
  }
});
