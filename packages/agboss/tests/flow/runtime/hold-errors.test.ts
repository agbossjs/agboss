/**
 * #1458: what the runtime throws when it must not run a step: the code, the reason that holds the tree, the
 * names it carries and the exact words — ids and names, never a value.
 */
import { describe, expect, it } from "vitest";
import { HoldReason } from "../../../src/infrastructure/execution-hold.js";
import {
  HeldStepError,
  ModelSnapshotMismatchError,
  RequiredInputMissingError,
  RestoredValueInvalidError,
  VariantUnavailableError,
} from "../../../src/flow/runtime/hold-errors.js";

describe("#1458: the errors of a step that must not run", () => {
  it("HeldStepError carries its reason and the code execution.hold", () => {
    const error = new HeldStepError(HoldReason.CheckpointUnreadable, "held");

    expect(error.reason).toBe(HoldReason.CheckpointUnreadable);
    expect(error.message).toBe("held");
    expect(HeldStepError.code).toBe("execution.hold");
    expect(error.code).toBe("execution.hold");
  });

  it("RequiredInputMissingError names the node, the field and the producers expected", () => {
    const error = new RequiredInputMissingError({
      node: "refund",
      field: "amount",
      producers: ["quote", "price"],
    });

    expect(error).toBeInstanceOf(HeldStepError);
    expect(error.reason).toBe(HoldReason.RequiredInputMissing);
    expect(error.code).toBe("execution.hold.required-input-missing");
    expect(RequiredInputMissingError.code).toBe("execution.hold.required-input-missing");
    expect([error.node, error.field, error.producers]).toEqual([
      "refund",
      "amount",
      ["quote", "price"],
    ]);
    expect(error.message).toBe(
      "node refund is held: its required input field amount has no value (expected from quote, price) — the step did not run",
    );
  });

  it("RequiredInputMissingError with no producer says so", () => {
    const error = new RequiredInputMissingError({ node: "refund", field: "amount", producers: [] });

    expect(error.message).toBe(
      "node refund is held: its required input field amount has no value (no producer) — the step did not run",
    );
    expect(error.producers).toEqual([]);
  });

  it("RestoredValueInvalidError names the DTO, the slot and the failing fields by path", () => {
    const error = new RestoredValueInvalidError({
      dto: "Quote",
      slot: "quote:1",
      fields: ["amount", "lines.0.sku"],
    });

    expect(error).toBeInstanceOf(HeldStepError);
    expect(error.reason).toBe(HoldReason.RestoredValueInvalid);
    expect(error.code).toBe("execution.hold.restored-value-invalid");
    expect(RestoredValueInvalidError.code).toBe("execution.hold.restored-value-invalid");
    expect([error.dto, error.slot, error.fields]).toEqual([
      "Quote",
      "quote:1",
      ["amount", "lines.0.sku"],
    ]);
    expect(error.message).toBe(
      "the value of slot quote:1 restored from the checkpoint no longer fits Quote (amount, lines.0.sku) — the execution is held",
    );
  });

  it("RestoredValueInvalidError with no field path says its shape fails", () => {
    const error = new RestoredValueInvalidError({ dto: "Quote", slot: "quote:1", fields: [] });

    expect(error.message).toBe(
      "the value of slot quote:1 restored from the checkpoint no longer fits Quote (its shape) — the execution is held",
    );
  });

  it("VariantUnavailableError names what the tree is pinned to (#1665)", () => {
    const error = new VariantUnavailableError('the profile "economy"');

    expect(error).toBeInstanceOf(HeldStepError);
    expect(error.reason).toBe(HoldReason.VariantUnavailable);
    expect(error.code).toBe("execution.hold.variant-unavailable");
    expect(error.message).toBe(
      'the tree is pinned to the profile "economy", which no instance runs',
    );
  });

  it("ModelSnapshotMismatchError names the slot and the two snapshots", () => {
    const error = new ModelSnapshotMismatchError({
      slot: "agent:model",
      sealed: "gpt-1",
      served: "gpt-2",
    });

    expect(error).toBeInstanceOf(HeldStepError);
    expect(error.reason).toBe(HoldReason.ModelSnapshotMismatch);
    expect(error.code).toBe("model.snapshot-mismatch");
    expect(ModelSnapshotMismatchError.code).toBe("model.snapshot-mismatch");
    expect([error.slot, error.sealed, error.served]).toEqual(["agent:model", "gpt-1", "gpt-2"]);
    expect(error.message).toBe(
      "[model.snapshot-mismatch] agent:model: the provider served gpt-2, the attested build sealed gpt-1 — the reply was discarded and the execution is held; re-attest the build, roll the provider back, or start on purpose with the override",
    );
  });
});
