import { testUnit } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { SubtopicsAction } from "../../../src/topic/actions/subtopics.action.js";

describe("subtopics-action", () => {
  const subtopics = ["a", "b", "c", "d", "e", "f", "g"];

  it("takes five subtopics from the first level and three from the deeper ones, each one level down", async () => {
    const split = testUnit(SubtopicsAction);

    const first = await split({ topic: { title: "T", level: 0 }, tooBroad: { subtopics } });
    const deeper = await split({ topic: { title: "T", level: 1 }, tooBroad: { subtopics } });

    expect(first.output).toHaveLength(5);
    expect(first.output[0]).toEqual({ title: "a", level: 1 });
    expect(deeper.output).toHaveLength(3);
    expect(deeper.output[0]).toEqual({ title: "a", level: 2 });
  });
});
