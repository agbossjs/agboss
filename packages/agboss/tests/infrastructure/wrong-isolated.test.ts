/** #1616 (review, round 4): the published cases refuse a child queue that is right for its general children and wrong for the isolated ones. */
import { describe, expect, it } from "vitest";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { refusedBy } from "./fixtures/refused-by.js";
import { CutBeforeTurnsChildren, StandingDepthChildren } from "./fixtures/wrong-isolated.js";

describe("#1616: the contracts refuse a child queue that", () => {
  it.each([
    {
      name: "cuts the isolated children to the limit before their turns",
      Children: CutBeforeTurnsChildren,
      by: "the turns are made of every queued isolated child, and the list cut after them: a long backlog hides no tenant",
    },
    {
      name: "leaves the depth's virtual time where it was at an isolated claim",
      Children: StandingDepthChildren,
      by: "the claim of an isolated child moves its depth's virtual time: a tenant that comes after it has no credit",
    },
  ])("$name", async ({ Children, by }) => {
    expect(await refusedBy(InMemoryRootExecutionQueueRepository, Children)).toEqual({
      queue: [],
      children: [by],
      shared: [],
    });
  });
});
