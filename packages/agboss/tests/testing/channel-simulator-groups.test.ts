/** #1520: a simulated channel verifies the groups a test says: a pause for a group is answered by its member, nobody else. */
import { beforeEach, describe, expect } from "vitest";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { testWith } from "../../src/testing/index.js";
import {
  desk,
  DeskApplication,
  DeskStart,
  DeskTask,
  resetDesk,
} from "../channel-transport/fixtures/other-builds.fixture.js";
import { execute } from "../helpers/flow.js";
import type { SimulatedAnswerOptions } from "../../src/testing/channel-simulator-acts.js";

beforeEach(resetDesk);
const test = testWith(DeskApplication, { simulateChannels: true });

describe("a simulated pause for a group", () => {
  test("its card names the group; the member's click is taken, a stranger's leaves it open", async ({
    app,
    channelSimulator,
  }) => {
    desk.assignees = [{ group: "C-DESK" }];
    await execute(app, DeskStart, { orderId: "o-1" }, { threadId: "desk-1" });
    const card = channelSimulator.openCardFor(DeskTask);
    expect(card).toMatchObject({ assigneeGroups: ["C-DESK"] });
    expect(card).not.toHaveProperty("assignees");

    // the types of this fixture are not generated: what a card's decision is is unknown to the compiler
    const approve = (by: SimulatedAnswerOptions) =>
      channelSimulator.decide(card, { approved: true } as never, by);
    const actor = { id: "U-ANN" };
    for (const by of [{ actor }, { actor, groups: ["C-OTHER"] }])
      await expect(approve(by)).rejects.toThrow(PauseError.PermissionDenied);
    expect(channelSimulator.openCardFor(DeskTask).pauseId).toBe(card.pauseId);

    await approve({ actor, groups: ["C-DESK"] });
    expect(channelSimulator.openCards).toHaveLength(0);
  });
});
