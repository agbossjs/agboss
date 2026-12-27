/**
 * #332 (shard `once-child-worker`): `stepSlotsOf` (`instance-step-slots.ts`).
 */
import { describe, expect, it } from "vitest";
import { ForkPermit, ForkStepSlots } from "../../src/app/remote/fork-permit.js";
import { StepSlots } from "../../src/app/step-slots.js";
import type { AssembledApplication } from "../../src/application/assemble.js";
import { stepSlotsOf } from "../../src/application/instance-step-slots.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { asFixture } from "../helpers/as-fixture.js";

describe("instance-step-slots: stepSlotsOf", () => {
  const clock = new VirtualClock();

  it("returns undefined without a cap, StepSlots without a permit, and ForkStepSlots with a permit", async () => {
    expect(
      await stepSlotsOf(
        asFixture<AssembledApplication>({ maxConcurrentSteps: undefined }),
        clock,
        undefined,
      ),
    ).toBeUndefined();

    const plain = await stepSlotsOf(
      asFixture<AssembledApplication>({ maxConcurrentSteps: 2 }),
      clock,
      undefined,
    );
    expect(plain).toBeInstanceOf(StepSlots);
    expect(plain).not.toBeInstanceOf(ForkStepSlots);

    const permit = new ForkPermit(() => undefined);
    const forked = await stepSlotsOf(
      asFixture<AssembledApplication>({ maxConcurrentSteps: 2 }),
      clock,
      permit,
    );
    expect(forked).toBeInstanceOf(ForkStepSlots);
  });
});
