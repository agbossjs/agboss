import { testUnit } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { SignContractAction } from "../../../src/committee/actions/sign-contract.action.js";

describe("sign-contract-action", () => {
  it("signs the contract and counts the approvals it was given", async () => {
    const { output } = await testUnit(SignContractAction)({
      contract: { title: "Supply agreement" },
      signOffs: [{ approved: true }, { approved: true }],
    });

    expect(output).toEqual({ title: "Supply agreement", signedBy: "2" });
  });
});
