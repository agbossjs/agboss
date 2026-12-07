import { testUnit } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { SearchShippingPolicyTool } from "../../../src/desk/tools/search-shipping-policy.tool.js";

describe("search-shipping-policy-tool", () => {
  it("is the knowledge base's search behind the standard search DTOs", async () => {
    const { output } = await testUnit(SearchShippingPolicyTool)({
      query: "is a late order refunded?",
    });

    expect(output.results.map((result) => result.source)).toContain("help/refunds.md");
  });
});
