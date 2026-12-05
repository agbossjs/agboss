/**
 * #1462 (decision 102): the code of a read-only component runs against a timeout on the application's clock.
 * `boundedCode` gives its result, or rejects with `StepError.CodeTimeout` the moment the bound is reached; with no
 * timeout or no clock it applies none. The shard `assembly-bounds` mutates `infrastructure/code-timeout.ts`.
 */
import { describe, expect, it } from "vitest";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { boundedCode, codeSite } from "../../src/infrastructure/code-timeout.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";

const never = (): Promise<never> => new Promise<never>(() => undefined);

describe("#1462: boundedCode", () => {
  it("gives the result of code that ends in time, sync or async, and its own rejection", async () => {
    const clock = new VirtualClock();
    const site = codeSite("some-router", "router", { timeout: seconds(5), clock });

    await expect(boundedCode(site, ComponentKind.Router, () => 7)).resolves.toBe(7);
    await expect(boundedCode(site, ComponentKind.Router, () => Promise.resolve("a"))).resolves.toBe(
      "a",
    );
    await expect(
      boundedCode(site, ComponentKind.Router, () => Promise.reject(new TypeError("boom"))),
    ).rejects.toThrow("boom");
  });

  it("fails with StepError.CodeTimeout naming the component, its kind and the bound, at the bound and not before", async () => {
    const clock = new VirtualClock();
    const pending = boundedCode(
      codeSite("hung-arbiter", "arbiter", { timeout: seconds(5), clock }),
      ComponentKind.Arbiter,
      never,
    );
    let settled = false;
    void pending.catch(() => {
      settled = true;
    });

    await clock.advance(seconds(4));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    await clock.advance(seconds(2));

    const error = await pending.catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(StepError.CodeTimeout);
    expect(error).toMatchObject({
      code: "step.code-timeout",
      codeName: "hung-arbiter",
      codeKind: "arbiter",
      timeout: seconds(5),
      message: 'The arbiter "hung-arbiter" ran past its timeout of 5000 ms',
    });
  });

  it("applies no bound without a timeout or without a clock", async () => {
    const clock = new VirtualClock();

    await expect(
      boundedCode({ name: "n", kind: "judge", clock }, ComponentKind.Agent, () => 1),
    ).resolves.toBe(1);
    await expect(
      boundedCode({ name: "n", kind: "judge", timeout: seconds(1) }, ComponentKind.Agent, () => 2),
    ).resolves.toBe(2);
  });

  it("codeSite: the cascade's bound, its own timeout over it", () => {
    const clock = new VirtualClock();

    expect(codeSite("n", "guardrail", { timeout: seconds(30), clock })).toEqual({
      name: "n",
      kind: "guardrail",
      timeout: seconds(30),
      clock,
    });
    expect(codeSite("n", "guardrail", { timeout: seconds(30), clock }, seconds(2)).timeout).toBe(
      seconds(2),
    );
    expect(codeSite("n", "guardrail", {}, seconds(2))).toEqual({
      name: "n",
      kind: "guardrail",
      timeout: seconds(2),
    });
  });
});
