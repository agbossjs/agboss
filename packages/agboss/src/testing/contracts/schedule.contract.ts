import { expect } from "vitest";
import { ErasureKind, type ErasureTarget } from "../../infrastructure/execution-erasure.js";
import type { ScheduleRepository } from "../../infrastructure/schedule.repository.js";
import { pingOf, registerContract, type ContractCase } from "./define.js";
import type { ContractTarget } from "./instance-context.js";
import {
  APPLICATION,
  at,
  claimAt,
  claimedAt,
  declared,
  definitionOf,
  KEY,
  recordIn,
} from "./schedule-data.js";
import { scheduleClaimCases } from "./schedule-claim.cases.js";
import { scheduleDeclareCases } from "./schedule-declare.cases.js";
import { scheduleFireCases } from "./schedule-fire.cases.js";

const tenant = (tenantId: string): ErasureTarget => ({
  scope: { kind: ErasureKind.Tenant, tenantId },
  keys: () => Promise.resolve({ roots: [], threads: [] }),
});

const ERASURE_CASES: readonly ContractCase<ScheduleRepository>[] = [
  {
    name: "a tenant's erasure ends its schedules for good, mid-evaluation included, and no other tenant's",
    run: async ({ first, second }) => {
      await first.declare(APPLICATION, [
        definitionOf(),
        definitionOf({ schedule: "other-schedule", tenantId: "t-2", nextFireAt: at(1) }),
      ]);
      const { claim } = await claimedAt(first, at(0));
      await first.reserveFire(claim, { slotAt: at(0), executionId: "e-1" });
      await first.setPaused(KEY, { isPaused: true, reason: "asked by Ann" });

      const done = await second.eraseData(tenant("t-1"));

      const record = await recordIn(first);
      expect(done.cleared).toMatchObject({ agboss_schedules: 1 });
      expect(record).toMatchObject({ isPaused: true });
      expect(record.erasedAt).toBeInstanceOf(Date);
      expect([record.pauseReason, record.reserved, record.nextFireAt]).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
      expect(await first.reserveFire(claim, { slotAt: at(0), executionId: "e-1" })).toEqual({
        kind: "claim-lost",
      });
      expect(
        await first.commitEvaluation(claim, {
          nextFireAt: at(1),
          activeExecutionId: undefined,
          bufferedSlotAt: undefined,
        }),
      ).toBe("claim-lost");
      const due = await first.claimDue(APPLICATION, claimAt(at(5)));
      expect(due.map((one) => one.record.schedule)).toEqual(["other-schedule"]);
    },
  },
  {
    name: "an erased schedule is neither resumed nor revived by a deployment; for another tenant it starts anew",
    run: async ({ first }) => {
      await declared(first);
      await first.eraseData(tenant("t-1"));

      expect(await first.setPaused(KEY, { isPaused: false })).toBe("erased");
      await declared(first, { cadence: "every 600000 ms" });
      expect(await first.claimDue(APPLICATION, claimAt(at(5)))).toEqual([]);

      await declared(first, { tenantId: "t-2" });
      const record = await recordIn(first);
      expect(record).toMatchObject({ tenantId: "t-2", isPaused: false, nextFireAt: at(0) });
      expect(record.erasedAt).toBeUndefined();
    },
  },
];

/**
 * `ScheduleRepository` (#1615): what a build declares and what a newer one keeps, one claimer per schedule, a slot reserved
 * before it is enqueued and in the ledger after, a pause and an erasure that no evaluation under way undoes.
 */
export function scheduleContract(target: ContractTarget<ScheduleRepository>): void {
  registerContract(
    "schedule contract",
    target,
    [
      { title: "declarations", cases: scheduleDeclareCases() },
      { title: "claims", cases: scheduleClaimCases() },
      { title: "fires", cases: scheduleFireCases() },
      { title: "erasure", cases: ERASURE_CASES },
    ],
    pingOf,
  );
}
