/**
 * #1458 AC2: which values of a restored scope are checked, and as which class: a one-value slot as its shape or
 * its variant, the elements of a list as the list's class or each one's variant, a history as its class, a slot
 * checked once however many nodes read it, a value of nothing not at all; and what the failure carries: the
 * class, the slot and the paths of the fields that fail, each once.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { asFixture } from "../../helpers/as-fixture.js";

const mocks = vi.hoisted(() => ({ validate: vi.fn() }));
vi.mock("../../../src/dto/schema.js", () => ({ validate: mocks.validate }));

import { Wrapper } from "../../../src/flow/dto-wrappers.js";
import { RestoredValueInvalidError } from "../../../src/flow/runtime/hold-errors.js";
import { assertRestoredValuesFit } from "../../../src/flow/runtime/restored-values.js";

/** Two classes that are only names to tell apart. */
class OfferDto {
  readonly kind = "offer";
}
class NoteDto {
  readonly kind = "note";
}

const graphOf = (...nodes: readonly (readonly object[])[]) =>
  ({
    dtos: new Map<string, unknown>([
      ["OfferDto", OfferDto],
      ["NoteDto", NoteDto],
    ]),
    nodes: new Map(
      nodes.map((fields, index) => [`n${String(index)}`, { id: `n${String(index)}`, fields }]),
    ),
  }) as never;

const field = (slot: string, shape: unknown, extra: object = {}) => ({
  name: "f",
  label: "n.f",
  shape,
  slot,
  isRequired: true,
  isList: false,
  isPassThrough: false,
  ...extra,
});
const listOf = (...variants: unknown[]) => ({ kind: Wrapper.List, element: variants[0], variants });
const scopeOf = (slot: string, value: unknown, variant?: string) =>
  ({
    [slot]: {
      valueId: "v",
      slot,
      producer: "p",
      value,
      builtFrom: [],
      ...(variant === undefined ? {} : { variant }),
    },
  }) as never;
const failing = (...issues: unknown[]) => {
  mocks.validate.mockImplementation(() => {
    throw Object.assign(new Error("invalid"), { issues });
  });
};
const failureOf = (call: () => void): RestoredValueInvalidError => {
  try {
    call();
  } catch (error) {
    return error as RestoredValueInvalidError;
  }
  throw new Error("it did not throw");
};

beforeEach(() => {
  mocks.validate.mockReset();
});

describe("#1458: what is checked, and as which class", () => {
  it("a one-value slot is checked as its shape's class; as its variant when it has one; a value of nothing is not checked", () => {
    assertRestoredValuesFit(graphOf([field("one", OfferDto)]), scopeOf("one", { a: 1 }));
    expect(mocks.validate).toHaveBeenCalledTimes(1);
    expect(mocks.validate).toHaveBeenCalledWith(OfferDto, { a: 1 });

    mocks.validate.mockClear();
    assertRestoredValuesFit(graphOf([field("one", OfferDto)]), scopeOf("one", { a: 1 }, "NoteDto"));
    expect(mocks.validate).toHaveBeenCalledWith(NoteDto, { a: 1 });

    mocks.validate.mockClear();
    assertRestoredValuesFit(
      graphOf([field("shapeless", { kind: Wrapper.OneOf, variants: [OfferDto, NoteDto] })]),
      scopeOf("shapeless", { a: 1 }),
    );
    assertRestoredValuesFit(graphOf([field("one", OfferDto)]), scopeOf("one", null));
    assertRestoredValuesFit(graphOf([field("one", OfferDto)]), scopeOf("one", undefined));
    assertRestoredValuesFit(
      graphOf(
        [field("one", { kind: Wrapper.OneOf, variants: [OfferDto, NoteDto] })],
        [field("two", OfferDto)],
      ),
      {},
    );
    expect(mocks.validate).not.toHaveBeenCalled();
  });

  it("every element of a one-class list is checked as the list's class, and a failing one holds with the slot", () => {
    const graph = graphOf([field("list:OfferDto", listOf(OfferDto), { isList: true })]);

    assertRestoredValuesFit(graph, scopeOf("list:OfferDto", [{ n: 1 }, { n: 2 }]));
    expect(mocks.validate.mock.calls).toEqual([
      [OfferDto, { n: 1 }],
      [OfferDto, { n: 2 }],
    ]);

    mocks.validate.mockReset();
    assertRestoredValuesFit(graph, scopeOf("list:OfferDto", []));
    expect(mocks.validate).not.toHaveBeenCalled();

    mocks.validate
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        throw new Error("second");
      });
    const error = failureOf(() => {
      assertRestoredValuesFit(graph, scopeOf("list:OfferDto", [{ n: 1 }, { n: 2 }, { n: 3 }]));
    });
    expect([error.dto, error.slot]).toEqual(["OfferDto", "list:OfferDto"]);
    expect(mocks.validate).toHaveBeenCalledTimes(2);
  });

  it("a list of several classes is checked element by element as the class each names; one that names none is not checked", () => {
    const slot = "list:oneOf(OfferDto,NoteDto)";
    const graph = graphOf([field(slot, listOf(OfferDto, NoteDto), { isList: true })]);

    assertRestoredValuesFit(
      graph,
      scopeOf(slot, [
        { variant: "OfferDto", value: { a: 1 } },
        { variant: "NoteDto", value: { b: 2 } },
        { variant: "UnknownDto", value: { c: 3 } },
      ]),
    );

    expect(mocks.validate.mock.calls).toEqual([
      [OfferDto, { a: 1 }],
      [NoteDto, { b: 2 }],
    ]);
  });

  it("a list slot that is not oneOf-named with several classes, or a shape that is a class itself, is not checked element by element", () => {
    assertRestoredValuesFit(
      graphOf([field("list:plain", listOf(OfferDto, NoteDto), { isList: true })]),
      scopeOf("list:plain", [{ a: 1 }]),
    );
    assertRestoredValuesFit(
      graphOf([field("list:bare", OfferDto, { isList: true })]),
      scopeOf("list:bare", [{ a: 1 }]),
    );

    expect(mocks.validate).not.toHaveBeenCalled();
  });

  it("a list slot whose shape is no list of one class names no class for its elements, whatever else it has", () => {
    const Listy = Object.assign(() => undefined, { kind: Wrapper.List, variants: [OfferDto] });
    const odd = { kind: Wrapper.OneOf, variants: [OfferDto] };

    assertRestoredValuesFit(
      graphOf([field("list:odd", odd, { isList: true })]),
      scopeOf("list:odd", [{ a: 1 }]),
    );
    assertRestoredValuesFit(
      graphOf([field("list:cls", Listy, { isList: true })]),
      scopeOf("list:cls", [{ a: 1 }]),
    );
    assertRestoredValuesFit(
      graphOf([
        field("list:two", { kind: Wrapper.OneOf, variants: [OfferDto, NoteDto] }, { isList: true }),
      ]),
      scopeOf("list:two", [{ a: 1 }]),
    );

    expect(mocks.validate).not.toHaveBeenCalled();
  });

  it("a history, a list field holding no array and a field that is no list are checked whole as one value", () => {
    assertRestoredValuesFit(
      graphOf([
        field("hist", { kind: Wrapper.History, dto: OfferDto }, { isList: true, history: {} }),
      ]),
      scopeOf("hist", [{ a: 1 }]),
    );
    expect(mocks.validate).toHaveBeenLastCalledWith(OfferDto, [{ a: 1 }]);

    assertRestoredValuesFit(
      graphOf([field("notarray", listOf(OfferDto), { isList: true })]),
      scopeOf("notarray", { a: 1 }),
    );
    expect(mocks.validate).toHaveBeenLastCalledWith(OfferDto, { a: 1 });
    expect(mocks.validate).toHaveBeenCalledTimes(2);
  });

  it("a slot read by several nodes, or twice by one, is checked once", () => {
    const shared = field("one", OfferDto);

    assertRestoredValuesFit(graphOf([shared, shared], [shared]), scopeOf("one", { a: 1 }));

    expect(mocks.validate).toHaveBeenCalledTimes(1);
  });
});

describe("#1458: what a failure carries", () => {
  const check = () => {
    assertRestoredValuesFit(graphOf([field("one", OfferDto)]), scopeOf("one", { a: 1 }));
  };

  it("the class's name, the slot and each failing path once, in the order they came; no value", () => {
    failing(
      { path: "title" },
      { path: "note" },
      { path: "title" },
      { path: 5 },
      { path: undefined },
      "text",
      null,
      {},
    );

    const error = failureOf(check);

    expect(error).toBeInstanceOf(RestoredValueInvalidError);
    expect([error.dto, error.slot, error.fields]).toEqual(["OfferDto", "one", ["title", "note"]]);
  });

  it("a failure with no issues, issues that are no list, or that is no error at all names no field", () => {
    mocks.validate.mockImplementation(() => {
      throw new Error("plain");
    });
    expect(failureOf(check).fields).toEqual([]);

    mocks.validate.mockImplementation(() => {
      throw Object.assign(new Error("odd"), { issues: "title" });
    });
    expect(failureOf(check).fields).toEqual([]);

    mocks.validate.mockImplementation(() => {
      throw asFixture<Error>({ issues: [{ path: "title" }] });
    });
    expect(failureOf(check).fields).toEqual([]);
  });
});
