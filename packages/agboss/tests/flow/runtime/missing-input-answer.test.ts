/**
 * #1571 AC2: an answer to the ask for a missing input is validated as the node's field: a DTO, a list (a polymorphic
 * one's items told apart and wrapped as the scope keeps them) or the current value of a history. A value that does not
 * fit is `ValidationError.DtoInvalid`.
 */
import { describe, expect, it } from "vitest";
import { answerValidatorOf } from "../../../src/channels/decision.js";
import { HOLD_MISSING_INPUT_TARGET } from "../../../src/channels/hold-targets.js";
import { ValidationError } from "../../../src/core/error-families/effect-errors.js";
import { Integer, Text } from "../../../src/dto/decorators.js";
import { historyOf, listOf, optional } from "../../../src/flow/dto-wrappers.js";
import { missingInputValueOf } from "../../../src/flow/runtime/missing-input-answer.js";

class AmountDto {
  @Integer({ prompt: "an amount", min: 0 })
  amount!: number;
}

class NoteDto {
  @Text({ prompt: "a note" })
  note!: string;
}

describe("#1571 AC2: the answer is the field's own value", () => {
  it("a DTO: valid is returned, invalid is refused", () => {
    expect(missingInputValueOf(AmountDto, { amount: 3 })).toMatchObject({ amount: 3 });
    expect(() => missingInputValueOf(AmountDto, { amount: "x" })).toThrow(
      ValidationError.DtoInvalid,
    );
    expect(() => missingInputValueOf(AmountDto, undefined)).toThrow(ValidationError.DtoInvalid);
  });

  it("a history field takes the current value; an optional one its inner shape", () => {
    expect(missingInputValueOf(historyOf(AmountDto), { amount: 1 })).toMatchObject({ amount: 1 });
    expect(() => missingInputValueOf(historyOf(AmountDto), {})).toThrow(ValidationError.DtoInvalid);
    expect(missingInputValueOf(optional(AmountDto), { amount: 2 })).toMatchObject({ amount: 2 });
  });

  it("a list of one class: an array of valid items, plain", () => {
    expect(missingInputValueOf(listOf(AmountDto), [{ amount: 1 }, { amount: 2 }])).toMatchObject([
      { amount: 1 },
      { amount: 2 },
    ]);
    expect(missingInputValueOf(listOf(AmountDto), [])).toEqual([]);
  });

  it("a list that is not an array, or has a bad item, is refused with the path", () => {
    expect(() => missingInputValueOf(listOf(AmountDto), { amount: 1 })).toThrow(/must be a list/);
    expect(() => missingInputValueOf(listOf(AmountDto), [{ amount: 1 }, { amount: -1 }])).toThrow(
      ValidationError.DtoInvalid,
    );
  });

  it("a polymorphic list: each item is told apart by its strict schema and wrapped with its class name", () => {
    const shape = listOf(AmountDto, NoteDto);

    const value = missingInputValueOf(shape, [{ amount: 1 }, { note: "hi" }]) as {
      variant: string;
      value: unknown;
    }[];

    expect(value.map((item) => item.variant)).toEqual(["AmountDto", "NoteDto"]);
    expect(value[1]?.value).toMatchObject({ note: "hi" });
  });

  it("a polymorphic list item that fits no class, or two at once, is refused", () => {
    const shape = listOf(AmountDto, NoteDto);

    expect(() => missingInputValueOf(shape, [{ other: 1 }])).toThrow(
      /is none of AmountDto, NoteDto/,
    );
    expect(() => missingInputValueOf(shape, [{ amount: 1, note: "x" }])).toThrow(
      ValidationError.DtoInvalid,
    );
  });
});

describe("#1571 AC2: app.resume validates the ask's answer against the live field", () => {
  const pause = (field: unknown) =>
    ({
      pauseId: "p1",
      target: HOLD_MISSING_INPUT_TARGET,
      kind: "external-task",
      workflow: "wf",
      nodeId: "pay-action",
      step: "pay-action",
      input: { field },
    }) as never;
  const tools = (): never => {
    throw new Error("no tools");
  };
  const checks = {
    tools,
    missingInputs: (workflow: string, node: string, field: string) =>
      workflow === "wf" && node === "pay-action" && field === "limit"
        ? (decision: unknown) => missingInputValueOf(AmountDto, decision)
        : undefined,
  };

  it("a decision that fits is accepted; one that does not is DtoInvalid, before anything is recorded", () => {
    const validate = answerValidatorOf(pause("limit"), checks);

    expect(validate({ amount: 4 })).toMatchObject({ amount: 4 });
    expect(() => validate({ amount: -1 })).toThrow(ValidationError.DtoInvalid);
  });

  it("a pause of a field the tree does not have is no pause of this build", () => {
    expect(() => answerValidatorOf(pause("gone"), checks)).toThrow(/has no such input/);
    expect(() => answerValidatorOf(pause(7), checks)).toThrow(/has no such input/);
  });
});
