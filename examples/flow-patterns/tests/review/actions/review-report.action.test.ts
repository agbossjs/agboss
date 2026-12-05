import { testUnit } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { ReviewReportAction } from "../../../src/review/actions/review-report.action.js";

describe("review-report-action", () => {
  it("reports the plan, the style notes and the claims both fact checks found", async () => {
    const { output } = await testUnit(ReviewReportAction)({
      plan: { rework: "Method", ready: "Intro" },
      style: { notes: "too formal" },
      facts: [{ claim: "sales doubled" }, { claim: "none" }],
    });

    expect(output).toEqual({ rework: "Method", style: "too formal", claims: 1 });
  });
});
