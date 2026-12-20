import { describe, expect, it } from "vitest";
import type { ActionEndEvent } from "../../../src/core/observability.js";
import { CompensationReason, CompensationStatus } from "../../../src/flow/compensation.js";
import type { CompensationEndEvent } from "../../../src/flow/observers/compensation-events.js";
import { TestEnvironment } from "../../../src/testing/environment.js";
import { undoViolations } from "../../../src/testing/fuzz/path-checks.js";
import { UndoLedger } from "../../../src/testing/fuzz/undo-ledger.js";
import { FuzzShopApplication } from "./fixtures/fuzz-shop.application.js";

/**
 * #1623 — the undo checks bite: a run whose undos the runtime would order wrongly (fed to the ledger
 * by hand, as a broken runtime would report them) or leave open fails them.
 */

const place = { workflow: "shop-workflow", pathIndex: 3, seed: 42 };

const stepOf = (nodeId: string, key: string) => ({
  nodeId,
  idempotencyKey: key,
  component: { name: nodeId },
});

const ended = (nodeId: string, key: string): ActionEndEvent =>
  ({ step: stepOf(nodeId, key) }) as unknown as ActionEndEvent;

const undone = (nodeId: string, key: string, compensator: string): CompensationEndEvent =>
  ({
    step: stepOf(compensator, `${key}:compensation`),
    compensated: stepOf(nodeId, key),
    reason: CompensationReason.ExecutionFailed,
    status: CompensationStatus.Compensated,
  }) as unknown as CompensationEndEvent;

async function ledgerOf(): Promise<UndoLedger> {
  const environment = await TestEnvironment.of(FuzzShopApplication);
  const graphs = environment.assembled.workflows.map((workflow) => workflow.graph);
  const ledger = new UndoLedger(() => graphs);
  ledger.onActionEnd(ended("reserve-stock-action", "k1"));
  ledger.onActionEnd(ended("charge-card-action", "k2"));
  return ledger;
}

describe("the undo checks", () => {
  it("pass undos newest first", async () => {
    const ledger = await ledgerOf();
    ledger.onCompensationEnd(undone("charge-card-action", "k2", "refund-charge-action"));
    ledger.onCompensationEnd(undone("reserve-stock-action", "k1", "release-stock-action"));
    expect(undoViolations(ledger, true, place)).toEqual([]);
  });

  it("fail undos oldest first with compensation-order-violated", async () => {
    const ledger = await ledgerOf();
    ledger.onCompensationEnd(undone("reserve-stock-action", "k1", "release-stock-action"));
    ledger.onCompensationEnd(undone("charge-card-action", "k2", "refund-charge-action"));
    const [violation] = undoViolations(ledger, true, place);
    expect(violation).toMatchObject({
      code: "fuzz.compensation-order-violated",
      pathIndex: 3,
      seed: 42,
    });
    expect(violation?.message).toMatch(
      /release-stock-action undoing reserve-stock-action \(sequence 1, execution-failed\) ran before refund-charge-action/,
    );
  });

  it("fail an action a run without a finish left open with dangling-compensation", async () => {
    const ledger = await ledgerOf();
    ledger.onCompensationEnd(undone("charge-card-action", "k2", "refund-charge-action"));
    expect(undoViolations(ledger, true, place)).toEqual([
      expect.objectContaining({
        code: "fuzz.dangling-compensation",
        message: "reserve-stock-action (sequence 1) was left open: neither committed nor undone",
      }),
    ]);
    // a run that reached a finish committed what it left open
    expect(undoViolations(ledger, false, place)).toEqual([]);
  });

  it("closes the newest open entry by a side path's undo step", async () => {
    const ledger = await ledgerOf();
    ledger.onActionEnd(ended("release-stock-action", "k3"));
    ledger.onActionEnd(ended("refund-charge-action", "k4"));
    expect(ledger.undos.map((undo) => [undo.compensator, undo.sequence])).toEqual([
      ["release-stock-action", 1],
      ["refund-charge-action", 2],
    ]);
    expect(ledger.dangling()).toEqual([]);
  });
});
