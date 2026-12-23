/**
 * #1586 — `maskedSensitiveValue`: what a record keeps of a run's data (a child's scope, an action's input and output, an A2A
 * call's input and output) with every DTO `sensitive` field masked, wherever the DTO sits in the value.
 */
import { describe, expect, it } from "vitest";
import { Text } from "../../src/dto/index.js";
import { PiiAction } from "../../src/pii/index.js";
import { displayMask } from "../../src/dto/redact.js";
import { maskedSensitiveValue } from "../../src/pii/final-output-mask.js";
import type { DtoClass } from "../../src/dto/types.js";

class DeskMessageDto {
  @Text({ prompt: "the text" })
  text!: string;

  @Text({ prompt: "the author", sensitive: PiiAction.mask() })
  author!: string;
}

class PlainDto {
  @Text({ prompt: "the note" })
  note!: string;
}

const dtos = new Map<string, DtoClass>([
  ["DeskMessageDto", DeskMessageDto],
  ["PlainDto", PlainDto],
]);

const SECRET = "zoe-7-secret";

describe("#1586: maskedSensitiveValue", () => {
  it("masks the sensitive field of a DTO value, keeps the others", () => {
    const shown = maskedSensitiveValue(dtos, { text: "hi", author: SECRET }, displayMask);

    expect(shown).toEqual({ text: "hi", author: "<author>" });
  });

  it("finds a DTO at any depth: in a field map, in a list, in a oneOf element, in a nested record", () => {
    const message = { text: "hi", author: SECRET };
    const value = {
      message,
      list: [message, { note: "kept" }],
      element: { variant: "DeskMessageDto", value: message },
      deeper: { a: { b: [message] } },
    };

    const shown = JSON.stringify(maskedSensitiveValue(dtos, value, displayMask));

    expect(shown).not.toContain(SECRET);
    expect(shown.match(/<author>/gu)).toHaveLength(4);
    expect(shown).toContain('"note":"kept"');
  });

  it("leaves what no DTO with a sensitive field accepts as it is, scalars and nothing included", () => {
    const value = { note: "plain", extra: 1, text: "hi", author: SECRET, more: true };

    expect(maskedSensitiveValue(dtos, { note: "plain" }, displayMask)).toEqual({ note: "plain" });
    // an object with a field the DTO does not declare is no value of it (strict): the walk goes on into its fields
    expect(maskedSensitiveValue(dtos, value, displayMask)).toEqual(value);
    expect(maskedSensitiveValue(dtos, "text", displayMask)).toBe("text");
    expect(maskedSensitiveValue(dtos, undefined, displayMask)).toBeUndefined();
    expect(maskedSensitiveValue(dtos, null, displayMask)).toBeNull();
  });

  it("is the value itself when no class of the graph has a sensitive field", () => {
    const value = { text: "hi", author: SECRET };

    expect(maskedSensitiveValue(new Map([["PlainDto", PlainDto]]), value, displayMask)).toBe(value);
    expect(maskedSensitiveValue(new Map(), value, displayMask)).toBe(value);
  });

  it("keeps a list a list, element by element, at the top and in a field", () => {
    const message = { text: "hi", author: SECRET };
    const masked = { text: "hi", author: "<author>" };

    const top = maskedSensitiveValue(dtos, [message, "x", [message]], displayMask);
    const inField = maskedSensitiveValue(dtos, { list: [message, { note: "kept" }] }, displayMask);

    expect(Array.isArray(top)).toBe(true);
    expect(top).toEqual([masked, "x", [masked]]);
    expect(Array.isArray((inField as { list: unknown }).list)).toBe(true);
    expect(inField).toEqual({ list: [masked, { note: "kept" }] });
  });

  it("reads the classes of one graph's index once, however many values it masks", () => {
    let reads = 0;
    class CountingIndex extends Map<string, DtoClass> {
      override values(): MapIterator<DtoClass> {
        reads += 1;
        return super.values();
      }
    }
    const index = new CountingIndex([
      ["DeskMessageDto", DeskMessageDto],
      ["PlainDto", PlainDto],
    ]);

    const first = maskedSensitiveValue(index, { text: "hi", author: SECRET }, displayMask);
    const second = maskedSensitiveValue(index, { text: "ho", author: SECRET }, displayMask);

    expect(first).toEqual({ text: "hi", author: "<author>" });
    expect(second).toEqual({ text: "ho", author: "<author>" });
    expect(reads).toBe(1);
  });
});
