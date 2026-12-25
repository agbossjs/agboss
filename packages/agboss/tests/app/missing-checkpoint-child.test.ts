/**
 * #1843 — a child execution with a call in doubt whose checkpoint is missing from the root's tree:
 * cancelling the root holds the execution for a person (named with the child's execution id, with
 * `needsUndoByHand: true` and `compensation.undo-not-learned`), and both `app.stop` and
 * `app.liftHold` end it.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { BaseCheckpointSaver } from "../../src/langchain-adapter/checkpoints.js";
import { ExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { testWith, type VirtualClock } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { logged, resetLogged } from "../helpers/log.js";
import { resetOrder, sent } from "./fixtures/cancelled-call.workflow.js";
import {
  AboveStart,
  bank,
  OwedUndoApplication,
  resetOwed,
  unanswered,
} from "./fixtures/owed-undo.workflow.js";

const test = testWith(OwedUndoApplication, { storage: "listed" });
const THREAD = "t-child-missing-cp";
const TENANT = { tenantId: "default" };
const ORDER = { text: "order 42" };

beforeEach(() => {
  resetOrder();
  resetOwed();
  resetLogged();
});

const statusOf = async (app: TestApp) => (await app.getStatusHistory(THREAD)).at(-1)?.toStatus;
const heldOf = async (app: TestApp) => (await app.listHeld(TENANT)).items;
const swept = async (clock: VirtualClock): Promise<void> => {
  for (let sweep = 0; sweep < 4; sweep += 1) await clock.advance(SWEEP_EVERY);
};

async function cancelledChildWithoutCheckpoint(app: TestApp, clock: VirtualClock) {
  await app.ready();
  const trees = app.resolve(ExecutionTreeRepository);
  const save = trees.saveIfAbsentInTree.bind(trees);
  let failUnknownWrite = true;
  vi.spyOn(trees, "saveIfAbsentInTree").mockImplementation((tree, key, value) => {
    if (failUnknownWrite && key.startsWith("@agboss/effects-unknown/"))
      return Promise.reject(new Error("list write lost"));
    return save(tree, key, value);
  });

  // Hide child checkpoints while keeping the root checkpoint visible.
  const saver = app.resolve(BaseCheckpointSaver);
  const list = saver.list.bind(saver);
  let hideChild = false;
  vi.spyOn(saver, "list").mockImplementation(async function* (config, options) {
    for await (const tuple of list(config, options)) {
      const ns = String(tuple.config.configurable?.checkpoint_ns ?? "");
      if (hideChild && ns !== "") continue;
      yield tuple;
    }
  });

  bank.charge = unanswered;
  const placed = execute(app, AboveStart, ORDER, { threadId: THREAD });
  await vi.waitFor(() => {
    expect(sent).toHaveLength(1);
  });
  const [call] = (await app.pendingOutboundCallsOf(TENANT)).calls;
  if (call === undefined) throw new Error("child pending call missing");
  const childExecutionId = call.executionId;
  expect(childExecutionId).not.toBe(call.rootExecutionId);

  hideChild = true;
  await app.cancel(THREAD).catch(() => undefined);
  await placed.catch(() => undefined);
  // Restore tree writes so the hold's needsUndoByHand entry persists.
  failUnknownWrite = false;
  await swept(clock);
  return { rootExecutionId: call.rootExecutionId, childExecutionId, callId: call.idempotencyKey };
}

describe("#1843: root cancelled over a child call whose checkpoint is missing", () => {
  test("holds with the child's execution id and needsUndoByHand, warns, and app.stop ends it", async ({
    app,
    clock,
  }) => {
    const { rootExecutionId, childExecutionId, callId } = await cancelledChildWithoutCheckpoint(
      app,
      clock,
    );

    expect(await statusOf(app)).toBe("held");
    expect(await heldOf(app)).toMatchObject([
      {
        executionId: rootExecutionId,
        reason: "effect-outcome-unknown",
        unknownEffects: [
          {
            name: "charge",
            callId,
            executionId: childExecutionId,
            needsUndoByHand: true,
          },
        ],
      },
    ]);
    // First warning logged on the failing write attempt; second logged when the sweep persists it.
    expect(
      logged.filter(({ code }) => code === "compensation.undo-not-learned").length,
    ).toBeGreaterThanOrEqual(1);

    expect(await app.stop(THREAD)).toEqual({ state: "stopped" });
    expect(await heldOf(app)).toEqual([]);
  });

  test("app.liftHold ends it once the operator saw needsUndoByHand", async ({ app, clock }) => {
    const { rootExecutionId, childExecutionId, callId } = await cancelledChildWithoutCheckpoint(
      app,
      clock,
    );

    expect(await heldOf(app)).toMatchObject([
      {
        executionId: rootExecutionId,
        unknownEffects: [{ callId, executionId: childExecutionId, needsUndoByHand: true }],
      },
    ]);

    await clock.advance(seconds(1));
    await app.liftHold({ executionId: rootExecutionId });
    await swept(clock);

    expect(await statusOf(app)).toBe("cancelled");
    expect(await heldOf(app)).toEqual([]);
  });
});
