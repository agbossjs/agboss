/**
 * #1571 AC2: an answer to the ask for a missing input is validated as the node's field: a DTO, a list (a polymorphic
 * one's items told apart and wrapped as the scope keeps them) or the current value of a history. A value that does not
 * fit is `ValidationError.DtoInvalid`.
 */
import { describe, expect, it } from "vitest";
import { answerValidatorOf } from "../../../src/channels/decision.js";
import { HOLD_MISSING_INPUT_TARGET } from "../../../src/channels/hold-targets.js";
import { ValidationError } from "../../../src/core/error-families/effect-errors.js";
import { Integer, Nested, Text } from "../../../src/dto/decorators.js";
import { historyOf, listOf, optional } from "../../../src/flow/dto-wrappers.js";
import {
  missingInputsValueOf,
  missingInputValueOf,
} from "../../../src/flow/runtime/missing-input-answer.js";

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

describe("#1571 AC2: what a refused list answer tells", () => {
  const refused = (shape: Parameters<typeof missingInputValueOf>[0], decision: unknown) => {
    try {
      missingInputValueOf(shape, decision);
    } catch (error) {
      return error;
    }
    throw new Error("the answer was accepted");
  };

  it("a polymorphic item of no class names the list, the item's index and every class", () => {
    const error = refused(listOf(AmountDto, NoteDto), [{ amount: 1 }, { note: "x" }, { other: 1 }]);

    expect(error).toBeInstanceOf(ValidationError.DtoInvalid);
    expect(error).toMatchObject({
      dto: "listOf(AmountDto, NoteDto)",
      issues: [{ path: "[2]", reason: "is none of AmountDto, NoteDto" }],
    });
  });

  it("an answer that is no list names the list's one class, or all of them, and says why", () => {
    expect(refused(listOf(AmountDto), "x")).toMatchObject({
      dto: "listOf(AmountDto)",
      issues: [{ path: "(root)", reason: "must be a list" }],
    });
    expect(refused(listOf(AmountDto, NoteDto), {})).toMatchObject({
      dto: "listOf(AmountDto, NoteDto)",
    });
  });

  it("a polymorphic item with an unknown nested key names its list index in the error path", () => {
    class OuterDto {
      @Nested(AmountDto)
      inner!: AmountDto;
    }
    const error = refused(listOf(OuterDto, NoteDto), [
      { note: "ok" },
      { inner: { amount: 1, extra: 2 } },
    ]);

    expect(error).toMatchObject({
      dto: "OuterDto",
      issues: [{ path: "[1].inner.extra", reason: "is no field of it" }],
    });
  });
});

describe("#1571 HIGH 1: the answer names every missing field, each validated as its live shape", () => {
  const fields = [
    { name: "limit", shape: AmountDto },
    { name: "notes", shape: listOf(NoteDto) },
  ];

  it("every field answered and valid: the values by field", () => {
    expect(
      missingInputsValueOf(fields, { limit: { amount: 4 }, notes: [{ note: "a" }] }),
    ).toMatchObject({ limit: { amount: 4 }, notes: [{ note: "a" }] });
  });

  it("a key the field's DTO does not have is refused, never dropped, at any depth", () => {
    const issuesOf = (decision: unknown) => {
      try {
        missingInputsValueOf(fields, decision);
      } catch (error) {
        return (error as ValidationError.DtoInvalid).issues.map(({ path }) => path);
      }
      return [];
    };

    expect(issuesOf({ limit: { amount: 4, amuont: 5 }, notes: [{ note: "a" }] })).toEqual([
      "limit.amuont",
    ]);
    expect(issuesOf({ limit: { amount: 4 }, notes: [{ note: "a" }, { note: "b", x: 1 }] })).toEqual(
      ["notes.[1].x"],
    );
  });

  it("not an object keyed by field is refused at its root", () => {
    for (const bad of [undefined, null, [], "x", 3])
      expect(() => missingInputsValueOf(fields, bad)).toThrow(
        "invalid the answer to the missing inputs: (root): must be an object keyed by the missing fields",
      );
  });

  it("every issue at once, under its field: a field missing, one invalid, one that is no missing field", () => {
    let caught: unknown;
    try {
      missingInputsValueOf(fields, { limit: { amount: -1 }, other: 1 });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ValidationError.DtoInvalid);
    expect((caught as ValidationError.DtoInvalid).issues).toEqual([
      { path: "other", reason: "is no missing field of the node" },
      { path: "limit.amount", reason: expect.any(String) as string },
      { path: "notes", reason: "is missing" },
    ]);
  });

  it("a field whose whole value is wrong is named by the field itself", () => {
    expect(() => missingInputsValueOf(fields, { limit: { amount: 1 }, notes: {} })).toThrow(
      "notes: must be a list",
    );
  });

  it("an error that is no DTO's is not swallowed", () => {
    const throwing = {
      name: "boom",
      get shape(): never {
        throw new RangeError("not a validation");
      },
    };

    expect(() => missingInputsValueOf([throwing as never], { boom: 1 })).toThrow(RangeError);
  });
});

describe("#1571 AC2: app.resume validates the ask's answer against the live fields", () => {
  const pause = (fields: unknown) =>
    ({
      pauseId: "p1",
      target: HOLD_MISSING_INPUT_TARGET,
      kind: "external-task",
      workflow: "wf",
      nodeId: "pay-action",
      step: "pay-action",
      input: { fields },
    }) as never;
  const tools = (): never => {
    throw new Error("no tools");
  };
  const asked: (readonly string[])[] = [];
  const checks = {
    tools,
    missingInputs: (workflow: string, node: string, names: readonly string[]) => {
      asked.push(names);
      return workflow === "wf" && node === "pay-action" && names.join() === "limit"
        ? (decision: unknown) =>
            missingInputsValueOf([{ name: "limit", shape: AmountDto }], decision)
        : undefined;
    },
  };

  it("a decision that fits is accepted; one that does not is DtoInvalid, before anything is recorded", () => {
    const validate = answerValidatorOf(pause(["limit"]), checks);

    expect(validate({ limit: { amount: 4 } })).toMatchObject({ limit: { amount: 4 } });
    expect(() => validate({ limit: { amount: -1 } })).toThrow(ValidationError.DtoInvalid);
    expect(asked.at(-1)).toEqual(["limit"]);
  });

  it("a pause of fields the tree does not have, or no list of names, is no pause of this build", () => {
    asked.length = 0;
    expect(() => answerValidatorOf(pause(["gone"]), checks)).toThrow(/has no such input/);
    expect(() => answerValidatorOf(pause("limit"), checks)).toThrow(/has no such input/);
    expect(() => answerValidatorOf(pause(["limit", 7]), checks)).toThrow(/has no such input/);
    expect(asked).toEqual([["gone"]]);
  });
});
