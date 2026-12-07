import { describe, expect, it } from "vitest";
import { listOf, optional } from "../../../src/flow/dto-wrappers.js";
import { valueWrite } from "../../../src/flow/analyse/flow-graph.js";
import type { SlotKey } from "../../../src/flow/analyse/scope.js";
import { slotOfWrite } from "../../../src/flow/analyse/scope.js";
import {
  isPolymorphicList,
  twinSlotsOf,
  variantNamesOfSlot,
  withSlices,
} from "../../../src/flow/analyse/slices.js";
import { OfferDraftDto, OfferSentDto, ShortlistDto } from "../fixtures/dtos.js";

/** #1457 (shard `flow-data`): the typed slices of a polymorphic list — what is one, what it gives, which slots are twins. */

const slot = (text: string): SlotKey => text as SlotKey;

describe("isPolymorphicList", () => {
  it("is a list of at least two classes, nothing else", () => {
    expect(isPolymorphicList(listOf(OfferDraftDto, OfferSentDto))).toBe(true);
    expect(isPolymorphicList(listOf(OfferDraftDto))).toBe(false);
    expect(isPolymorphicList(OfferDraftDto)).toBe(false);
    expect(isPolymorphicList(optional(OfferDraftDto))).toBe(false);
    expect(isPolymorphicList(null)).toBe(false);
    expect(isPolymorphicList(undefined)).toBe(false);
    expect(isPolymorphicList({ variants: [1, 2] })).toBe(false);
    expect(isPolymorphicList({ kind: "optional", variants: [1, 2] })).toBe(false);
    expect(isPolymorphicList({ kind: listOf(OfferDraftDto).kind })).toBe(false);
  });
});

describe("withSlices", () => {
  it("writes a slice of one class after its list, in the order of the classes", () => {
    const list = listOf(OfferDraftDto, OfferSentDto);
    const whole = valueWrite(list, false);
    const out = withSlices([whole]);
    expect(out.map((write) => slotOfWrite(write))).toEqual([
      "list:oneOf(OfferDraftDto,OfferSentDto)",
      "list:OfferDraftDto",
      "list:OfferSentDto",
    ]);
    expect(out[0]).toBe(whole);
    for (const write of out.slice(1)) {
      expect(write.isCase).toBe(false);
      expect(write.sliceOf).toBe(list);
    }
    const [, first] = out;
    expect(first?.shape).toEqual({
      kind: list.kind,
      element: OfferDraftDto,
      variants: [OfferDraftDto],
    });
  });

  it("gives a slice no case flag even when the list is optional's value", () => {
    const out = withSlices([valueWrite(optional(listOf(OfferDraftDto, OfferSentDto)), false)]);
    expect(out).toHaveLength(3);
    expect(out.slice(1).every((write) => !write.isCase && write.sliceOf !== undefined)).toBe(true);
  });

  it("leaves a case write, a one-class list and a plain class as they are", () => {
    const cases = valueWrite(listOf(OfferDraftDto, OfferSentDto), true);
    const one = valueWrite(listOf(OfferDraftDto), false);
    const plain = valueWrite(ShortlistDto, false);
    expect(withSlices([cases, one, plain])).toEqual([cases, one, plain]);
  });
});

describe("the slots", () => {
  it("names the classes of a polymorphic list's slot and none for another", () => {
    expect(variantNamesOfSlot(slot("list:oneOf(ADto,BDto,CDto)"))).toEqual([
      "ADto",
      "BDto",
      "CDto",
    ]);
    expect(variantNamesOfSlot(slot("list:oneOf(ADto,BDto)"))).toEqual(["ADto", "BDto"]);
    expect(variantNamesOfSlot(slot("list:ADto"))).toBeUndefined();
    expect(variantNamesOfSlot(slot("ADto"))).toBeUndefined();
    expect(variantNamesOfSlot(slot("xlist:oneOf(ADto,BDto)"))).toBeUndefined();
  });
});

describe("twinSlotsOf", () => {
  const among = [
    slot("list:oneOf(ADto,BDto)"),
    slot("list:ADto"),
    slot("list:BDto"),
    slot("list:CDto"),
    slot("ADto"),
    slot("list:oneOf(BDto,CDto)"),
  ];

  it("gives the slices of a polymorphic list", () => {
    expect(twinSlotsOf(slot("list:oneOf(ADto,BDto)"), among)).toEqual(["list:ADto", "list:BDto"]);
  });

  it("gives the lists a slice belongs to", () => {
    expect(twinSlotsOf(slot("list:BDto"), among)).toEqual([
      "list:oneOf(ADto,BDto)",
      "list:oneOf(BDto,CDto)",
    ]);
    expect(twinSlotsOf(slot("list:ADto"), among)).toEqual(["list:oneOf(ADto,BDto)"]);
  });

  it("gives nothing for a plain class, and reads any iterable", () => {
    expect(twinSlotsOf(slot("ADto"), among)).toEqual([]);
    expect(twinSlotsOf(slot("list:oneOf(ADto,BDto)"), new Set(among))).toEqual([
      "list:ADto",
      "list:BDto",
    ]);
    expect(twinSlotsOf(slot("list:oneOf(ADto,BDto)"), [])).toEqual([]);
    // a class is a twin by its whole name, and a list is no twin of a list
    expect(
      twinSlotsOf(slot("list:oneOf(ADto,BDto)"), [
        slot("list:ADtoo"),
        slot("list:ADt"),
        slot("list:oneOf(ADto,BDto)"),
        slot("list:oneOf(ADto,CDto)"),
        slot("list:BDto"),
      ]),
    ).toEqual(["list:BDto"]);
  });
});
