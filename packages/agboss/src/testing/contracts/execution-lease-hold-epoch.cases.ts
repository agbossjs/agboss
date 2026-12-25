import { expect } from "vitest";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";

const TREE = { tenantId: "default", rootExecutionId: "root-1" } as const;

/** #1843: a lift bound to a hold's epoch touches no other hold. */
export const liftBoundToEpochCase: ContractCase<ExecutionLeaseRepository> = {
  name: "#1843: a lift bound to a hold's epoch touches no other hold — lifted and held again meanwhile, latchHoldLift gives none and writes no liftAt, clearFrameworkHold leaves it; bound to its own epoch both do as without one",
  run: async ({ first, second }: ContractInstances<ExecutionLeaseRepository>): Promise<void> => {
    const { holdEpoch } = await first.raiseFrameworkHold(TREE, {
      reason: HoldReason.EffectOutcomeUnknown,
    });
    await second.clearFrameworkHold(TREE);
    const held = await second.raiseFrameworkHold(TREE, { reason: HoldReason.NoCompatibleBuild });

    expect(await first.latchHoldLift(TREE, holdEpoch)).toBeUndefined();
    await first.clearFrameworkHold(TREE, undefined, holdEpoch);
    expect((await second.pauseOf(TREE)).hold).toEqual(held);
    expect(held.liftAt).toBeNull();

    expect((await first.latchHoldLift(TREE, held.holdEpoch))?.liftAt).not.toBeNull();
    await first.clearFrameworkHold(TREE, undefined, held.holdEpoch);
    expect((await second.pauseOf(TREE)).hold).toBeUndefined();
  },
};
