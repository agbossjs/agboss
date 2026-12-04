/**
 * #1230: the key of the pause a raw row is of, for an unreadable-record error to name: the same one-way key a
 * readable pause's error names (never a bare pause id, which is a credential), and none when the row's columns
 * are no text — a BLOB, a number, a missing column.
 */
import { describe, expect, it } from "vitest";
import { pauseKeyOf, pauseKeyOfColumns } from "../../src/infrastructure/pause-record.js";

describe("#1230: pauseKeyOfColumns", () => {
  it("is the pause key of the row's tenant and pause id", () => {
    expect(pauseKeyOfColumns({ tenant_id: "default", pause_id: "p1" })).toBe(
      pauseKeyOf("default", "p1"),
    );
    expect(pauseKeyOfColumns({ tenant_id: "default", pause_id: "p1" })).not.toContain("p1");
  });

  it.each([
    ["no columns", {}],
    ["no tenant", { pause_id: "p1" }],
    ["no pause id", { tenant_id: "default" }],
    ["a tenant that is a BLOB", { tenant_id: new Uint8Array([1]), pause_id: "p1" }],
    ["a pause id that is a number", { tenant_id: "default", pause_id: 7 }],
    ["both of the wrong type", { tenant_id: null, pause_id: 7 }],
  ])("names none for %s", (_name, columns) => {
    expect(pauseKeyOfColumns(columns)).toBeUndefined();
  });
});
