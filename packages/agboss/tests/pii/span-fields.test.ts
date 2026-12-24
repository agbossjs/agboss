/** #1763 — a workflow's `sensitive` fields in a span's texts: found by name in JSON, and in the JSON texts inside it. */
import { describe, expect, it } from "vitest";
import { Text } from "../../src/dto/index.js";
import type { DtoClass } from "../../src/dto/types.js";
import { PiiAction } from "../../src/pii/index.js";
import { HIDDEN_TEXT } from "../../src/pii/sensitive-names.js";
import { spanFieldsOf } from "../../src/pii/span-fields.js";

const CARD = "4111-1111-1111-1111";

class AskDto {
  @Text({ prompt: "the card", sensitive: PiiAction.mask() })
  cardNumber!: string;
}
class PlainDto {
  @Text({ prompt: "a note" })
  note!: string;
}

const fieldsOf = (dto: DtoClass) =>
  spanFieldsOf({ graph: { nodes: new Map(), dtos: new Map([[dto.name, dto]]) } });

describe("#1763: a span's text", () => {
  it.each([
    ["an object", { cardNumber: CARD }],
    ["a list of nested ones", [{ order: { cardNumber: CARD } }]],
    ["a JSON text inside it", { parts: JSON.stringify([{ data: { cardNumber: CARD } }]) }],
  ])("%s: the field is its placeholder", (_, value) => {
    const hidden = fieldsOf(AskDto);
    const text = JSON.stringify(value);

    expect(hidden?.(text)).toBe(text.replace(CARD, "<card-number>"));
  });

  it("a text that is no JSON and names the field is replaced whole", () => {
    const hidden = fieldsOf(AskDto);
    const cut = ` {"cardNumber":"${CARD}`;

    expect(hidden?.(cut)).toBe(HIDDEN_TEXT);
  });

  it.each(["", "a note", '{"note":"x","n":null,"m":1}', "[step] cut"])(
    "%j stays as it is",
    (text) => {
      const hidden = fieldsOf(AskDto);

      expect(hidden?.(text)).toBe(text);
    },
  );

  it("a workflow with no sensitive field hides nothing", () => {
    expect(fieldsOf(PlainDto)).toBeUndefined();
  });
});
