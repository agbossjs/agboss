/**
 * Verifies that `Idempotency.sendOnce` checks `assertStepMayCall()` before validating options
 * or starting the protocol (shard `fenced-reach`, `src/app/idempotency.ts:181`).
 */
import { describe, expect, it } from "vitest";
import { keepStepHold } from "../../src/flow/context/step-hold.js";
import { OutboundRecovery, Reconciliation } from "../../src/index.js";
import { hours, seconds } from "../../src/units/index.js";
import { outboundFrame } from "../helpers/outbound-frame.js";

describe("Idempotency.sendOnce on a held step", () => {
  it("throws the step hold before option validation or sending", async () => {
    const frame = outboundFrame();
    const { key } = await frame.keyIn("exec-held");
    const holdError = new Error("step is held");
    let caught: unknown;

    await frame
      .inFrame(key, async () => {
        keepStepHold(holdError);
        // Catch inside the frame so runInFrame's heldEndOf cannot mask an option-validation error
        try {
          await frame.idempotency.sendOnce({
            name: "after-hold",
            target: "",
            request: {},
            timeout: seconds(5),
            ttl: hours(1),
            recovery: OutboundRecovery.permanentLookup<object>(() =>
              Promise.resolve(Reconciliation.unknown("none")),
            ),
            send: () => Promise.resolve({}),
          });
        } catch (error) {
          caught = error;
        }
      })
      .catch(() => undefined);

    expect(caught).toBe(holdError);
  });
});
