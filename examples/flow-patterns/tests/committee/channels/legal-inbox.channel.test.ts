import { testUnit } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { LegalInboxChannel } from "../../../src/committee/channels/legal-inbox.channel.js";
import { CommitteeDeskService } from "../../../src/committee/services/committee-desk.service.js";

describe("legal-inbox-channel", () => {
  it("shows the contract once on the desk and waits for the reply", async () => {
    const channel = testUnit(LegalInboxChannel);
    const desk = channel.mockService(CommitteeDeskService);

    const { output } = await channel.run((one) =>
      one.send({ pauseId: "pause-1", input: { title: "Supply agreement" }, trail: [] }),
    );

    expect(desk.post.mock.calls).toEqual([["Legal", "Supply agreement", "pause-1"]]);
    expect(output).toBeDefined();
  });
});
