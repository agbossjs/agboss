import { testUnit } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { FinanceDirectorInboxChannel } from "../../../src/committee/channels/finance-director-inbox.channel.js";
import { CommitteeDeskService } from "../../../src/committee/services/committee-desk.service.js";

describe("finance-director-inbox-channel", () => {
  it("shows the contract once on the desk and waits for the reply", async () => {
    const channel = testUnit(FinanceDirectorInboxChannel);
    const desk = channel.mockService(CommitteeDeskService);

    const { output } = await channel.run((one) =>
      one.send({ pauseId: "pause-1", input: { title: "Supply agreement" }, trail: [] }),
    );

    expect(desk.post.mock.calls).toEqual([["FinanceDirector", "Supply agreement", "pause-1"]]);
    expect(output).toBeDefined();
  });
});
