/**
 * #1458: what the runtime throws when it must not run a step: the code, the reason that holds the tree, the
 * names it carries and the exact words — ids and names, never a value.
 */
import { describe, expect, it } from "vitest";
import { HoldReason } from "../../../src/infrastructure/execution-hold.js";
import {
  HeldStepError,
  RequiredInputMissingError,
  RestoredValueInvalidError,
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
});
