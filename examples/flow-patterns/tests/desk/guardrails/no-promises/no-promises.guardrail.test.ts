import { testUnit } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { NoPromisesGuardrail } from "../../../../src/desk/guardrails/no-promises/no-promises.guardrail.js";

describe("no-promises-guardrail", () => {
  it("blocks an answer that guarantees a delivery date and passes the rest", async () => {
    const guardrail = testUnit(NoPromisesGuardrail);

    const promised = await guardrail("We guarantee delivery on Friday.", { element: "desk-agent" });
    const plain = await guardrail("It ships in two to five days.", { element: "desk-agent" });

    expect(promised.output).toMatchObject({ isBlocked: true });
    expect(plain.output).toMatchObject({ isBlocked: false });
  });
});
