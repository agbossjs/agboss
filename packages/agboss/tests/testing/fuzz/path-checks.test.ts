import { describe, expect, it } from "vitest";
import { ExecutionStatus } from "../../../src/app/types.js";
import type { ActionEndEvent } from "../../../src/core/observability.js";
import { CompensationReason, CompensationStatus } from "../../../src/flow/compensation.js";
import type { CompensationEndEvent } from "../../../src/flow/observers/compensation-events.js";
import { TestEnvironment } from "../../../src/testing/environment.js";
import { undoViolations } from "../../../src/testing/fuzz/path-checks.js";
import { UndoLedger } from "../../../src/testing/fuzz/undo-ledger.js";
import type { RuntimeGraph } from "../../../src/flow/runtime/graph-model.js";
import {
  FuzzShopApplication,
  ReleaseStockAction,
  ShipParcelAction,
  UnpackLineAction,
} from "./fixtures/fuzz-shop.application.js";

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
    expect(undoViolations(ledger, "failed", place)).toEqual([]);
  });

  it("fail undos oldest first with compensation-order-violated", async () => {
    const ledger = await ledgerOf();
    ledger.onCompensationEnd(undone("reserve-stock-action", "k1", "release-stock-action"));
    ledger.onCompensationEnd(undone("charge-card-action", "k2", "refund-charge-action"));
    const [violation] = undoViolations(ledger, "failed", place);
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
    expect(undoViolations(ledger, "failed", place)).toEqual([
      expect.objectContaining({
        code: "fuzz.dangling-compensation",
        message: "reserve-stock-action (sequence 1) was left open: neither committed nor undone",
      }),
    ]);
    // a run that reached a finish committed what it left open
    expect(undoViolations(ledger, ExecutionStatus.Finished, place)).toEqual([]);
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

/** An undo event of `reason` for the step `key` of `nodeId`, as `status`. */
const undoneAs = (
  nodeId: string,
  key: string,
  reason: CompensationReason,
  status = CompensationStatus.Compensated,
): CompensationEndEvent => ({ ...undone(nodeId, key, "an-undo"), reason, status });

/** A graph of the undoable `action`, its undo `compensator` and, when named, its `committer`. */
const graphOf = (action: string, compensator: unknown, committer?: unknown): RuntimeGraph =>
  ({
    nodes: new Map([
      [
        action,
        {
          id: action,
          declaration: { options: { compensateWith: compensator, committedBy: committer } },
        },
      ],
      ["plain-step", { id: "plain-step", declaration: { options: {} } }],
    ]),
  }) as unknown as RuntimeGraph;

describe("the undo checks, wave by wave", () => {
  it("orders the undos of each wave on its own, and refuses an undo of one step twice", async () => {
    const ledger = await ledgerOf();
    ledger.onCompensationEnd(undoneAs("reserve-stock-action", "k1", CompensationReason.SidePath));
    ledger.onCompensationEnd(undoneAs("charge-card-action", "k2", CompensationReason.JoinFailed));
    expect(undoViolations(ledger, ExecutionStatus.Finished, place)).toEqual([]);
    const twice = await ledgerOf();
    twice.onCompensationEnd(undoneAs("charge-card-action", "k2", CompensationReason.JoinFailed));
    twice.onCompensationEnd(undoneAs("charge-card-action", "k2", CompensationReason.JoinFailed));
    expect(undoViolations(twice, ExecutionStatus.Finished, place).map((one) => one.code)).toEqual([
      "fuzz.compensation-order-violated",
    ]);
  });

  it("reports an undo that failed", async () => {
    const ledger = await ledgerOf();
    ledger.onCompensationEnd(
      undoneAs(
        "charge-card-action",
        "k2",
        CompensationReason.ExecutionFailed,
        CompensationStatus.Failed,
      ),
    );
    expect(undoViolations(ledger, ExecutionStatus.Finished, place)).toEqual([
      {
        ...place,
        code: "fuzz.dangling-compensation",
        message:
          "an undo failed: an-undo undoing charge-card-action (sequence 2, execution-failed)",
      },
    ]);
  });
});

describe("UndoLedger", () => {
  it("leaves out an action its committer committed, and only once that ran", () => {
    const ledger = new UndoLedger(() => [
      graphOf("reserve-stock-action", ReleaseStockAction, ShipParcelAction),
    ]);
    ledger.onActionEnd(ended("reserve-stock-action", "k1"));
    ledger.onActionEnd(ended("plain-step", "k0"));
    expect(ledger.dangling()).toEqual([
      expect.objectContaining({ action: "reserve-stock-action" }),
    ]);
    ledger.onActionEnd({
      step: { ...stepOf("ship-parcel-action", "k2") },
    } as unknown as ActionEndEvent);
    expect(ledger.dangling()).toEqual([]);
    // a committed step is no longer closed by its undo's name on a side path
    ledger.onActionEnd({ step: stepOf("release-stock-action", "k3") } as unknown as ActionEndEvent);
    expect(ledger.undos).toEqual([]);
  });

  it("closes the newest step still open by a side path's undo, and ignores an automatic undo's own step", () => {
    const ledger = new UndoLedger(() => [graphOf("pack-line-action", UnpackLineAction)]);
    ledger.onActionEnd(ended("pack-line-action", "k1"));
    ledger.onActionEnd(ended("pack-line-action", "k2"));
    const automatic = {
      step: {
        ...stepOf("unpack-line-action", "k2:compensation"),
        compensates: stepOf("pack-line-action", "k2"),
      },
    } as unknown as ActionEndEvent;
    ledger.onActionEnd(automatic);
    expect(ledger.undos).toEqual([]);
    ledger.onActionEnd(ended("unpack-line-action", "u1"));
    ledger.onActionEnd(ended("unpack-line-action", "u2"));
    ledger.onActionEnd(ended("unpack-line-action", "u3"));
    expect(ledger.undos.map((undo) => [undo.key, undo.sequence, undo.reason])).toEqual([
      ["k2", 2, CompensationReason.SidePath],
      ["k1", 1, CompensationReason.SidePath],
    ]);
  });
});
