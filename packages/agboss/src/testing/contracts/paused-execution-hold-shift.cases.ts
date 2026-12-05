import { expect } from "vitest";
import { PauseResolution, PauseStatus } from "../../infrastructure/pause-record.js";
import { NO_RECIPIENTS } from "../../infrastructure/pause-notices.js";
import type { PausedExecutionRepository } from "../../infrastructure/paused-execution.repository.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import { DEADLINE, expiringPauseOf, NINE } from "./paused-execution-data.js";

/**
 * The time a hold took does not count (#1458, `shiftForHoldByTenantIdAndPauseId`): at the lift of a tree's
 * framework hold an open pause's `expiresAt`, `remindAt` and `maxExpiresAt` move later by the time held, once per hold epoch
 * (`shiftedHoldEpoch`, written in the same step), a pause that had expired before the hold is only marked, the
 * run's and a quorum's deadline (`boundAt`) is never passed and a reminder the deadline overtakes is cleared.
 */
type Instances = ContractInstances<PausedExecutionRepository>;

const HOUR = 3_600_000;
const SHIFT = { delta: 2 * HOUR, heldAt: NINE, holdEpoch: 1 } as const;
const plus = (at: Date, ms: number): Date => new Date(at.getTime() + ms);

export const HOLD_SHIFT_CASES: readonly ContractCase<PausedExecutionRepository>[] = [
  {
    name: "#1458: a hold's lift shifts an open pause's deadline, reminder and total wait by the time held and records the epoch; the same epoch again changes nothing, a later one shifts again",
    run: async ({ first, second }: Instances): Promise<void> => {
      const reminded = { ...expiringPauseOf("pause-a"), maxExpiresAt: plus(DEADLINE, 5 * HOUR) };
      await first.findOrCreateByStepKey(reminded);

      const shifted = await second.shiftForHoldByTenantIdAndPauseId("default", "pause-a", SHIFT);

      expect(shifted).toMatchObject({
        expiresAt: plus(DEADLINE, 2 * HOUR),
        remindAt: plus(reminded.remindAt ?? NINE, 2 * HOUR),
        maxExpiresAt: plus(DEADLINE, 7 * HOUR),
        shiftedHoldEpoch: 1,
        status: PauseStatus.Pending,
      });
      expect(await first.findByTenantIdAndPauseId("default", "pause-a")).toEqual(shifted);
      expect(
        await first.shiftForHoldByTenantIdAndPauseId("default", "pause-a", SHIFT),
      ).toBeUndefined();
      expect(
        await second.shiftForHoldByTenantIdAndPauseId("default", "pause-a", {
          ...SHIFT,
          holdEpoch: 0,
        }),
      ).toBeUndefined();
      const again = await second.shiftForHoldByTenantIdAndPauseId("default", "pause-a", {
        ...SHIFT,
        holdEpoch: 2,
      });
      expect(again).toMatchObject({ expiresAt: plus(DEADLINE, 4 * HOUR), shiftedHoldEpoch: 2 });
    },
  },
  {
    name: "#1458: a pause whose deadline was at or before the hold began is only marked — it expired before, nothing is revived; a pause with no deadline shifts its reminder only",
    run: async ({ first }: Instances): Promise<void> => {
      const expired = { ...expiringPauseOf("pause-a"), expiresAt: plus(NINE, 0) };
      const open = { ...expiringPauseOf("pause-b", "run-1:clerk-agent:1:call-2") };
      const noDeadline = { ...expiringPauseOf("pause-c", "run-1:clerk-agent:1:call-3") };
      Reflect.deleteProperty(noDeadline, "expiresAt");
      Reflect.deleteProperty(noDeadline, "expiryBound");
      await first.findOrCreateByStepKey(expired);
      await first.findOrCreateByStepKey(open);
      await first.findOrCreateByStepKey(noDeadline);

      const marked = await first.shiftForHoldByTenantIdAndPauseId("default", "pause-a", SHIFT);
      const shifted = await first.shiftForHoldByTenantIdAndPauseId("default", "pause-b", SHIFT);
      const reminderOnly = await first.shiftForHoldByTenantIdAndPauseId(
        "default",
        "pause-c",
        SHIFT,
      );

      expect(marked?.expiresAt).toEqual(NINE);
      expect(marked?.shiftedHoldEpoch).toBe(1);
      expect(shifted?.expiresAt).toEqual(plus(DEADLINE, 2 * HOUR));
      expect(reminderOnly?.expiresAt).toBeUndefined();
      expect(reminderOnly?.remindAt).toEqual(plus(noDeadline.remindAt ?? NINE, 2 * HOUR));
    },
  },
  {
    name: "#1458: a shifted deadline never passes the run's (or a quorum's) deadline — it is clamped to boundAt, and a reminder the clamped deadline overtakes is cleared; a closed pause is not shifted",
    run: async ({ first }: Instances): Promise<void> => {
      const bounded = { ...expiringPauseOf("pause-a"), boundAt: plus(DEADLINE, HOUR) };
      await first.findOrCreateByStepKey(bounded);
      await first.findOrCreateByStepKey(expiringPauseOf("pause-b", "run-1:clerk-agent:1:call-2"));
      await first.cancelByTenantIdAndPauseId(
        "default",
        "pause-b",
        PauseResolution.Cancelled,
        plus(NINE, HOUR / 2),
        NO_RECIPIENTS,
      );

      const clamped = await first.shiftForHoldByTenantIdAndPauseId("default", "pause-a", {
        ...SHIFT,
        delta: 10 * HOUR,
      });
      const closed = await first.shiftForHoldByTenantIdAndPauseId("default", "pause-b", SHIFT);

      expect(clamped?.expiresAt).toEqual(plus(DEADLINE, HOUR));
      expect(clamped?.remindAt).toBeUndefined();
      expect(closed).toBeUndefined();
    },
  },
];
