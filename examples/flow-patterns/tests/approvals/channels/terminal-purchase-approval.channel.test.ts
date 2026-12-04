import { testUnit } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { TerminalPurchaseApprovalChannel } from "../../../src/approvals/channels/terminal-purchase-approval.channel.js";
import { ApprovalTerminal } from "../../../src/approvals/services/approval-terminal.service.js";

describe("terminal-purchase-approval-channel", () => {
  it("prints the purchase once, with its pause's id, and waits for the reply", async () => {
    const channel = testUnit(TerminalPurchaseApprovalChannel);
    const terminal = channel.mockService(ApprovalTerminal);

    const { output } = await channel.run((one) =>
      one.send({ pauseId: "pause-1", input: { item: "Projector", amountUsd: 900 }, trail: [] }),
    );

    expect(terminal.print.mock.calls).toEqual([
      [["", "[APPROVAL REQUIRED] Projector for $900 (pause pause-1)"]],
    ]);
    expect(output).toBeDefined();
  });
});
