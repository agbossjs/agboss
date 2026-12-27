/** #1763 — what hides the `sensitive` fields of a workflow's tree outside its records: by name, and by the values at hand. */
import { describe, expect, it, vi } from "vitest";
import { Text } from "../../src/dto/index.js";
import type { DtoClass } from "../../src/dto/types.js";
import { PiiAction } from "../../src/pii/index.js";
import { NOT_HIDDEN } from "../../src/pii/hidden-on-failure.js";
import { HIDDEN_TEXT } from "../../src/pii/sensitive-names.js";
import { treeRulesOf } from "../../src/pii/tree-rules.js";

const CARD = "4111-1111-1111-1111";

class AskDto {
  @Text({ prompt: "the card", sensitive: PiiAction.mask() })
  cardNumber!: string;
}
class PlainDto {
  @Text({ prompt: "a note" })
  note!: string;
}

const workflowOf = (dto: DtoClass) => ({
  graph: { nodes: new Map(), dtos: new Map([[dto.name, dto]]) },
});
const rulesOf = (...dtos: readonly DtoClass[]) => treeRulesOf(() => dtos.map(workflowOf));

describe("#1763: what hides a tree's sensitive fields", () => {
  it.each([
    ["an object", { cardNumber: CARD }],
    ["a list of nested ones", [{ order: { cardNumber: CARD } }]],
    ["a JSON text inside it", { parts: JSON.stringify([{ data: { cardNumber: CARD } }]) }],
  ])("%s, as a text or as it is: the field is its placeholder", (_, value) => {
    const { named } = rulesOf(AskDto);
    const text = JSON.stringify(value);
    const hidden = text.replace(CARD, "<card-number>");

    expect(named(text)).toBe(hidden);
    expect(named(value)).toEqual(JSON.parse(hidden));
  });

  it("a text that is no JSON and names the field is replaced whole", () => {
    expect(rulesOf(AskDto).named(` {"cardNumber":"${CARD}`)).toBe(HIDDEN_TEXT);
  });

  it.each(["", "a note", '{"note":"x","n":null,"m":1}', "[step] cut"])(
    "%j stays as it is",
    (text) => {
      expect(rulesOf(AskDto).named(text)).toBe(text);
    },
  );

  it("a value held under such a name is hidden wherever a text quotes it", () => {
    const hide = rulesOf(AskDto).known([{ order: { cardNumber: CARD } }]);

    expect(hide(`refused ${CARD}`)).toBe("refused <card-number>");
    expect(hide({ note: [`refused ${CARD}`] })).toEqual({ note: ["refused <card-number>"] });
    expect(hide("refused")).toBe("refused");
  });

  it("a value that cannot be read hides all: nothing is known of what a text may quote", () => {
    const held = Object.defineProperty({}, "cardNumber", {
      enumerable: true,
      get: () => {
        throw new Error("no");
      },
    });

    expect(rulesOf(AskDto).known(held)("refused")).toBe(NOT_HIDDEN);
  });

  it("the fields of every workflow of the tree count, whichever comes first", () => {
    const { named } = rulesOf(PlainDto, AskDto);

    expect(named({ cardNumber: CARD, note: "x" })).toEqual({
      cardNumber: "<card-number>",
      note: "x",
    });
  });

  it("a tree with no sensitive field hides nothing", () => {
    const { named, known } = rulesOf(PlainDto);

    expect(named({ cardNumber: CARD })).toEqual({ cardNumber: CARD });
    expect(known({ cardNumber: CARD })(`refused ${CARD}`)).toBe(`refused ${CARD}`);
  });

  it("the tree is read once, and not before the first use: its workflows are built one after another", () => {
    const tree = vi.fn(() => [workflowOf(AskDto)]);
    const { named, known } = treeRulesOf(tree);
    expect(tree).not.toHaveBeenCalled();

    named("a");
    known("b")("c");

    expect(tree).toHaveBeenCalledOnce();
  });

  it("an empty workflow list does not throw and leaves values unchanged", () => {
    const { named, known } = treeRulesOf(() => []);

    expect(named("a")).toBe("a");
    expect(known("b")("c")).toBe("c");
  });

  it("fails closed when hiding a value throws even after known values were read", () => {
    const badValue = Object.defineProperty({}, "note", {
      enumerable: true,
      get: () => {
        throw new Error("cannot read value");
      },
    });

    expect(rulesOf(AskDto).known({ cardNumber: CARD })(badValue)).toBe(NOT_HIDDEN);
  });
});
