import { expect } from "vitest";
import { z } from "zod";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";

const TREE = { tenantId: "default", rootExecutionId: "root-1" } as const;
const OTHER = { tenantId: "default", rootExecutionId: "root-2" } as const;

/** The word a newer build records for a reason this one has no member for. */
const LATER_WORD = "reason-of-a-later-build";
/** The later build's member of its own `HoldReason`: any word, as the store takes it. */
const LATER_REASON = z.custom<HoldReason>((word) => typeof word === "string").parse(LATER_WORD);

/**
 * A hold whose reason this build does not know (#1851): a newer build raised it. The tree is held as for any other
 * reason — read as "no hold", an older build would move it —, the reason reads `HoldReason.Unrecognised` with the
 * recorded word beside it (`holdReasonOfWord`), and it is listed, latched and cleared as the others are.
 */
export const LEASE_HOLD_UNKNOWN_CASES: readonly ContractCase<ExecutionLeaseRepository>[] = [
  {
    name: "#1851: a hold whose reason this build does not know is a hold — pauseOf, a repeat and the lift's latch read it unrecognised with the recorded word, until it is cleared",
    run: async ({ first, second }: ContractInstances<ExecutionLeaseRepository>): Promise<void> => {
      const raised = await first.raiseFrameworkHold(TREE, {
        reason: LATER_REASON,
        heldByBuildId: "build-later",
      });

      expect(raised).toMatchObject({
        reason: HoldReason.Unrecognised,
        recordedReason: LATER_WORD,
        heldByBuildId: "build-later",
        liftAt: null,
        holdEpoch: 1,
      });
      expect((await second.pauseOf(TREE)).hold).toEqual(raised);
      const again = await second.raiseFrameworkHold(TREE, {
        reason: HoldReason.CheckpointUnreadable,
      });
      expect(again).toEqual(raised);
      expect(await second.latchHoldLift(TREE)).toMatchObject({
        reason: HoldReason.Unrecognised,
        recordedReason: LATER_WORD,
      });

      await second.clearFrameworkHold(TREE);

      expect((await first.pauseOf(TREE)).hold).toBeUndefined();
    },
  },
  {
    name: "#1851: listFrameworkHolds lists a hold of an unknown reason with its recorded word — unfiltered and by HoldReason.Unrecognised, never by a reason it is not",
    run: async ({ first, second }: ContractInstances<ExecutionLeaseRepository>): Promise<void> => {
      await first.raiseFrameworkHold(TREE, { reason: LATER_REASON });
      await first.raiseFrameworkHold(OTHER, { reason: HoldReason.RequiredInputMissing });

      const all = await second.listFrameworkHolds({ limit: 10 });
      const unknown = await second.listFrameworkHolds({
        limit: 10,
        reason: HoldReason.Unrecognised,
      });
      const known = await second.listFrameworkHolds({
        limit: 10,
        reason: HoldReason.RequiredInputMissing,
      });

      expect(all.items.map((one) => [one.rootExecutionId, one.hold.recordedReason])).toEqual([
        ["root-1", LATER_WORD],
        ["root-2", undefined],
      ]);
      expect(unknown.items.map((one) => one.rootExecutionId)).toEqual(["root-1"]);
      expect(unknown.items[0]?.hold.reason).toBe(HoldReason.Unrecognised);
      expect(known.items.map((one) => one.rootExecutionId)).toEqual(["root-2"]);
    },
  },
];
