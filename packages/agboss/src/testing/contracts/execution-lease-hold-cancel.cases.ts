import { expect } from "vitest";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";

type Instances = ContractInstances<ExecutionLeaseRepository>;

const TREE = { tenantId: "default", rootExecutionId: "root-1" } as const;

/**
 * A cancel bound to a tree's hold (#1552, `requestCancel(tree, transition, { expectedHoldEpoch })`): the mark lands
 * only while the tree is held at exactly that epoch with no lift latched — what `app.cancelHeld` and the hold policy's
 * `ttl` ask, so a tree lifted or held again since is never cancelled. Refused, nothing is written; unbound, the mark
 * lands as before.
 */
export const LEASE_HOLD_CANCEL_CASES: readonly ContractCase<ExecutionLeaseRepository>[] = [
  {
    name: "#1552: requestCancel bound to the hold's epoch marks a tree held at that epoch with no lift latched — true, read by both instances; a repeat bound the same answers true",
    run: async ({ first, second }: Instances): Promise<void> => {
      const raised = await first.raiseFrameworkHold(TREE, {
        reason: HoldReason.NoCompatibleBuild,
      });

      expect(
        await second.requestCancel(TREE, undefined, { expectedHoldEpoch: raised.holdEpoch }),
      ).toBe(true);
      expect(await first.isCancelRequested(TREE)).toBe(true);
      expect(
        await first.requestCancel(TREE, undefined, { expectedHoldEpoch: raised.holdEpoch }),
      ).toBe(true);
    },
  },
  {
    name: "#1552: requestCancel bound to an epoch the tree no longer holds — a lift latched, the hold cleared, held again at epoch + 1, or never held — answers false and writes no mark",
    run: async ({ first, second }: Instances): Promise<void> => {
      const bound = { expectedHoldEpoch: 1 };
      expect(await second.requestCancel(TREE, undefined, bound)).toBe(false);
      await first.raiseFrameworkHold(TREE, { reason: HoldReason.RestoredValueInvalid });
      await first.latchHoldLift(TREE);
      expect(await second.requestCancel(TREE, undefined, bound)).toBe(false);
      await first.clearFrameworkHold(TREE);
      expect(await second.requestCancel(TREE, undefined, bound)).toBe(false);
      const again = await first.raiseFrameworkHold(TREE, {
        reason: HoldReason.RestoredValueInvalid,
      });
      expect(again.holdEpoch).toBe(2);
      expect(await second.requestCancel(TREE, undefined, bound)).toBe(false);
      expect(await first.isCancelRequested(TREE)).toBe(false);
      expect(await first.requestCancel(TREE, undefined, { expectedHoldEpoch: 2 })).toBe(true);
    },
  },
  {
    name: "#1552: requestCancel without a bound marks as before and answers true — held or not, lifted or not",
    run: async ({ first, second }: Instances): Promise<void> => {
      expect(await second.requestCancel(TREE)).toBe(true);
      expect(await first.isCancelRequested(TREE)).toBe(true);
      const other = { ...TREE, rootExecutionId: "root-2" };
      await first.raiseFrameworkHold(other, { reason: HoldReason.CheckpointUnreadable });
      await first.latchHoldLift(other);
      expect(await second.requestCancel(other, undefined, {})).toBe(true);
      expect(await first.isCancelRequested(other)).toBe(true);
    },
  },
];
