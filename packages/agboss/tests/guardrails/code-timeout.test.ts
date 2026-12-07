/**
 * #1462: a code guardrail's `check` runs against the cascade's timeout (its own over it): past it the step fails
 * as `StepError.CodeTimeout`, never as a guardrail's reason. The shard `assembly-bounds` mutates the cut.
 */
import { describe, expect, it } from "vitest";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { codeGuardrailDecision } from "../../src/guardrails/code-guardrail.js";
import type { LoadedCodeGuardrail } from "../../src/guardrails/loaded.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";

class Hung {
  check(): Promise<never> {
    return new Promise<never>(() => undefined);
  }
}

const guardrail = (timeout?: number): LoadedCodeGuardrail =>
  ({
    type: Hung,
    name: "slow-guardrail",
    side: "input",
    kind: "code",
    ...(timeout === undefined ? {} : { timeout }),
  }) as never;
const checked = { text: "hi", files: [], component: "agent", side: "input" } as never;

describe("#1462: a code guardrail past its timeout", () => {
  it("fails with CodeTimeout at the cascade's timeout, naming the guardrail", async () => {
    const clock = new VirtualClock();
    const pending = codeGuardrailDecision(guardrail(), () => new Hung(), {
      timeout: seconds(5),
      clock,
    })(checked, []);

    // the rejection is handled when the clock has moved: mark it handled meanwhile
    void pending.catch(() => undefined);

    await clock.advance(seconds(6));

    await expect(pending).rejects.toBeInstanceOf(StepError.CodeTimeout);
    await expect(pending).rejects.toMatchObject({
      codeName: "slow-guardrail",
      codeKind: "guardrail",
      timeout: seconds(5),
    });
  });

  it("is cut at its own timeout when it declares one", async () => {
    const clock = new VirtualClock();
    const pending = codeGuardrailDecision(guardrail(seconds(1)), () => new Hung(), {
      timeout: seconds(30),
      clock,
    })(checked, []);

    // the rejection is handled when the clock has moved: mark it handled meanwhile
    void pending.catch(() => undefined);

    await clock.advance(seconds(2));

    await expect(pending).rejects.toMatchObject({ timeout: seconds(1) });
  });
});
