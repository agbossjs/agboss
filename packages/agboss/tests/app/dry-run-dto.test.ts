/**
 * #1620 AC2 — the answer of a write nobody stubbed is a value of the component's own output DTO:
 * the same seed gives the same value, a list holds `minItems` elements, an optional field is left
 * out, a `oneOf` is its first variant, and the value passes the DTO's own validation.
 */
import { describe, expect, it } from "vitest";
import { synthesizedOutput } from "../../src/app/dry-run-dto.js";
import { validate } from "../../src/dto/schema.js";
import { Integer, Text } from "../../src/dto/index.js";
import { listOf, oneOf } from "../../src/flow/dto-wrappers.js";

class AlphaDto {
  @Text({ prompt: "a name" })
  name!: string;

  @Text({ prompt: "a note", optional: true })
  note?: string;
}

class BetaDto {
  @Integer({ prompt: "a count" })
  count!: number;
}

describe("#1620 AC2 synthesized outputs", () => {
  it("AC2: the same seed gives the same value, another seed another", () => {
    expect(synthesizedOutput(AlphaDto, "a")).toEqual(synthesizedOutput(AlphaDto, "a"));
    expect(synthesizedOutput(AlphaDto, "a")).not.toEqual(synthesizedOutput(AlphaDto, "b"));
  });

  it("AC2: a value passes its DTO's validation; an optional field is left out", () => {
    const value = synthesizedOutput(AlphaDto, "x");

    expect(validate(AlphaDto, value)).toBeDefined();
    expect(value).not.toHaveProperty("note");
  });

  it("AC2: a oneOf is its first variant", () => {
    const value = synthesizedOutput(oneOf(AlphaDto, BetaDto), "x");

    expect(validate(AlphaDto, value)).toBeDefined();
  });

  it("AC2: a list output holds one element of its DTO", () => {
    const value = synthesizedOutput(listOf(BetaDto), "x") as unknown[];

    expect(value).toHaveLength(1);
    expect(validate(BetaDto, value[0])).toBeDefined();
  });
});
