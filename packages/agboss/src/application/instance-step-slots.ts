import type { StepSlots } from "../app/step-slots.js";
import { lazyLoad, type Clock } from "../infrastructure/clock.js";
import type { AssembledApplication } from "./assemble.js";
import type { InstanceSeams } from "./instance-seams.js";

type ForkPermitRead = NonNullable<NonNullable<InstanceSeams["isolatedChild"]>["permit"]>;

/**
 * The instance's step slots (#332), one for all its workflows — loaded only when the application
 * caps them (QUALITY.md → Design: the root import keeps only the option's type).
 */
export async function stepSlotsOf(
  assembled: AssembledApplication,
  clock: Clock,
  permit: ForkPermitRead | undefined,
): Promise<StepSlots | undefined> {
  const cap = assembled.maxConcurrentSteps;
  if (cap === undefined) return undefined;
  if (permit !== undefined) {
    const { ForkStepSlots } = await lazyLoad(import("../app/remote/fork-permit.js"));
    return new ForkStepSlots(cap, clock, permit);
  }
  const { StepSlots: Slots } = await lazyLoad(import("../app/step-slots.js"));
  return new Slots(cap, clock);
}
