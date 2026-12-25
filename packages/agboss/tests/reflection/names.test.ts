/** #1664 (Q5): the names a delta is keyed by are validated where the recorder builds it, so the store never sees a refused one. */
import { describe, expect, it } from "vitest";
import { MAX_NAME_LENGTH, nameOf } from "../../src/reflection/names.js";

describe("the names of a rollup (#1664)", () => {
  it.each(["triage", "critic-agent#2", "limit.tool-spin", "Ünï", "a b"])(
    "accepts %s as it is",
    (name) => {
      expect(nameOf(name)).toBe(name);
    },
  );

  it.each(["__proto__", "constructor", "prototype", "toString", "hasOwnProperty", ""])(
    "refuses %j: an entry named like a member of Object would shadow it",
    (name) => {
      expect(nameOf(name)).toBeUndefined();
    },
  );

  it("refuses a name past the length limit, and a name with a control character", () => {
    expect(nameOf("x".repeat(MAX_NAME_LENGTH))).toBeDefined();
    expect(nameOf("x".repeat(MAX_NAME_LENGTH + 1))).toBeUndefined();
    expect(nameOf("line\nbreak")).toBeUndefined();
    expect(nameOf("nul\u0000")).toBeUndefined();
  });
});
