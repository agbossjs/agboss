import { testUnit } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { EditorialPlanAction } from "../../../src/review/actions/editorial-plan.action.js";

describe("editorial-plan-action", () => {
  it("splits the sections into those to rework and those that are ready, in order", async () => {
    const { output } = await testUnit(EditorialPlanAction)({
      reviews: [
        { title: "Intro", ready: true, notes: "fine" },
        { title: "Method", ready: false, notes: "unclear" },
        { title: "Results", ready: false, notes: "thin" },
      ],
    });

    expect(output).toEqual({ rework: "Method, Results", ready: "Intro" });
  });
});
