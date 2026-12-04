import { testUnit } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { SecuritySignOffExternalTask } from "../../../../src/committee/external-tasks/security-sign-off.external-task.js";
import { SignOffArbiter } from "../../../../src/committee/arbiters/sign-off/sign-off.arbiter.js";

describe("sign-off-arbiter", () => {
  it("counts an approval and does not count a refusal", async () => {
    const count = testUnit(SignOffArbiter);

    const approved = await count(SecuritySignOffExternalTask, { approved: true });
    const refused = await count(SecuritySignOffExternalTask, { approved: false, note: "no" });

    expect(approved.output).toBe(true);
    expect(refused.output).toBe(false);
  });
});
