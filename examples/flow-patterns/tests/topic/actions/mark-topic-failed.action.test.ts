import { testUnit } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { MarkTopicFailedAction } from "../../../src/topic/actions/mark-topic-failed.action.js";

describe("mark-topic-failed-action", () => {
  it("records the topic that could not be researched as a result of its own", async () => {
    const { output } = await testUnit(MarkTopicFailedAction)({
      topic: { title: "Tides", level: 1 },
    });

    expect(output).toEqual({ title: "Tides" });
  });
});
