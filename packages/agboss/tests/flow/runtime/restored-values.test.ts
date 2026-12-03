/**
 * #1458 AC2: a value restored from a checkpoint written under another configuration is checked against the DTO it is
 * now read as; a value that lacks a field its DTO now requires holds the execution (`RestoredValueInvalidError`: the
 * slot, the DTO and the failing fields by path, never a value) and nothing is repaired.
 */
import { describe, expect, it } from "vitest";
import { Text } from "../../../src/dto/index.js";
import { slotOfField } from "../../../src/flow/analyse/scope.js";
import { RestoredValueInvalidError } from "../../../src/flow/runtime/hold-errors.js";
import type { RuntimeGraph, RuntimeNode } from "../../../src/flow/runtime/graph-model.js";
import { assertRestoredValuesFit } from "../../../src/flow/runtime/restored-values.js";
import type { ScopeRecords } from "../../../src/flow/runtime/records.js";
import { HoldReason } from "../../../src/infrastructure/execution-hold.js";
import { holdReasonOf } from "../../../src/app/framework-hold.js";

class OfferDto {
  @Text({ prompt: "the offer", minLength: 1 })
  title!: string;

  @Text({ prompt: "the buyer's note" })
  note!: string;
}

const { slot } = slotOfField(OfferDto);

const graph = {
  dtos: new Map([["OfferDto", OfferDto]]),
  nodes: new Map([
    [
      "reader",
      {
        id: "reader",
        fields: [
          {
            name: "offer",
            label: "reader.offer (OfferDto)",
            shape: OfferDto,
            slot,
            isRequired: true,
            isList: false,
            isPassThrough: false,
          },
        ],
      } as never,
    ],
  ]),
} as never;

const scopeOf = (value: unknown): ScopeRecords => ({
  [slot]: { valueId: "v1", slot, producer: "writer", value, builtFrom: [] },
});

describe("#1458 AC2: restored values are checked against their DTO", () => {
  it("a value that fits passes; a scope with no value for the slot passes (presence is readInput's)", () => {
    expect(() => {
      assertRestoredValuesFit(graph, scopeOf({ title: "T", note: "N" }));
    }).not.toThrow();
    expect(() => {
      assertRestoredValuesFit(graph, {});
    }).not.toThrow();
  });

  it("a value lacking a field its DTO now requires is RestoredValueInvalidError: slot, DTO and field by path, no value", () => {
    const secret = "S3CRET-NOTE-VALUE";
    const check = () => {
      assertRestoredValuesFit(graph, scopeOf({ title: "T", extra: secret }));
    };

    expect(check).toThrow(RestoredValueInvalidError);
    try {
      check();
    } catch (error) {
      expect(error).toMatchObject({ dto: "OfferDto", slot, fields: ["note"] });
      expect(holdReasonOf(error)).toBe(HoldReason.RestoredValueInvalid);
      expect((error as Error).message).not.toContain(secret);
    }
  });

  it("a value that breaks a rule its DTO now has (an empty title) is held too", () => {
    expect(() => {
      assertRestoredValuesFit(graph, scopeOf({ title: "", note: "N" }));
    }).toThrow(RestoredValueInvalidError);
  });
});
