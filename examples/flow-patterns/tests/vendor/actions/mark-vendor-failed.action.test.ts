import { testUnit } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { MarkVendorFailedAction } from "../../../src/vendor/actions/mark-vendor-failed.action.js";

describe("mark-vendor-failed-action", () => {
  it("turns a failed check into the vendor's own result, with a reason", async () => {
    const { output } = await testUnit(MarkVendorFailedAction)({ vendor: { name: "Acme" } });

    expect(output).toEqual({ name: "Acme", reason: "the check failed" });
  });
});
