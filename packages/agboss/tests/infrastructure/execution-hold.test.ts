/** #1458: the cursor of a listing of held trees — the keyset `(tenantId, rootExecutionId)` — round-trips and refuses nothing it cannot read. */
import { describe, expect, it } from "vitest";
import {
  heldCursorOf,
  heldCursorParsed,
  HoldReason,
  KNOWN_HOLD_WORDS,
} from "../../src/infrastructure/execution-hold.js";

describe("#1458: the held-tree cursor", () => {
  it("names the tenant and the root, and reads back exactly them — ids with any text", () => {
    const tree = { tenantId: "acme\u0000corp", rootExecutionId: 'run-"1"' };

    expect(heldCursorParsed(heldCursorOf(tree))).toEqual(tree);
    expect(heldCursorOf({ tenantId: "a", rootExecutionId: "b" })).toBe('["a","b"]');
  });

  it("no cursor, and a cursor that is no pair of texts, start the listing over", () => {
    expect(heldCursorParsed(undefined)).toBeUndefined();
    expect(heldCursorParsed("not json")).toBeUndefined();
    expect(heldCursorParsed('["only-one"]')).toBeUndefined();
    expect(heldCursorParsed('["a","b","c"]')).toBeUndefined();
    expect(heldCursorParsed('["a",2]')).toBeUndefined();
    expect(heldCursorParsed('{"tenantId":"a"}')).toBeUndefined();
    expect(heldCursorParsed("[1,2]")).toBeUndefined();
    expect(heldCursorParsed('[1,"b"]')).toBeUndefined();
  });

  it("KNOWN_HOLD_WORDS lists every HoldReason except Unrecognised", () => {
    expect(KNOWN_HOLD_WORDS).not.toContain(HoldReason.Unrecognised);
    expect(KNOWN_HOLD_WORDS).toEqual(
      Object.values(HoldReason).filter((one) => one !== HoldReason.Unrecognised),
    );
  });
});
