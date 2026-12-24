import { expect } from "vitest";
import { ErasureKind, type ErasureTarget } from "../../infrastructure/execution-erasure.js";
import type { ScheduleRepository } from "../../infrastructure/schedule.repository.js";
import type { ContractCase } from "./define.js";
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

/** What a tenant's erasure leaves of its schedules (#1615, ADR-0037). */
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
      await first.pause(KEY, "asked by Ann");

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
    name: "a tenant's erasure counts the fires of its ledger and removes them, and no other tenant's",
    run: async ({ first, second }) => {
      await first.declare(APPLICATION, [
        definitionOf(),
        definitionOf({ schedule: "other-schedule", tenantId: "t-2" }),
      ]);
      for (const { claim, record } of await first.claimDue(APPLICATION, claimAt(at(0)))) {
        const fire = { slotAt: at(0), executionId: `e-${record.tenantId}` };
        await first.reserveFire(claim, fire);
        const committed = await first.commitEvaluation(claim, {
          nextFireAt: at(1),
          activeExecutionId: fire.executionId,
          bufferedSlotAt: undefined,
          fired: { ...fire, firedAt: at(0) },
        });
        expect(committed).toBe("committed");
      }

      const done = await second.eraseData(tenant("t-1"));

      expect(done.erased).toMatchObject({ agboss_schedule_fires: 1 });
      const again = await second.eraseData(tenant("t-1"));
      expect(again.erased).toMatchObject({ agboss_schedule_fires: 0 });
      expect(await first.deleteFiresBefore(APPLICATION, at(1))).toBe(1);
    },
  },
  {
    name: "an erased tenant has no schedule again: none resumed, revived, made or moved to it",
    run: async ({ first, second }) => {
      await declared(first);
      await first.eraseData(tenant("t-1"));

      expect(await first.pause(KEY)).toBe("erased");
      expect(await first.resume(KEY, { at: at(5), catchesUp: true })).toBe("erased");
      const outcome = await second.declare(APPLICATION, [
        definitionOf({ cadence: "every 600000 ms" }),
        definitionOf({ schedule: "new-schedule" }),
      ]);

      expect([...outcome.refused].sort()).toEqual(["new-schedule", KEY.schedule].sort());
      expect(await first.claimDue(APPLICATION, claimAt(at(5)))).toEqual([]);
      expect((await first.list(APPLICATION)).map(({ schedule }) => schedule)).toEqual([
        KEY.schedule,
      ]);
      expect((await recordIn(first)).erasedAt).toBeInstanceOf(Date);
    },
  },
  {
    name: "moved to another tenant it starts anew, and it cannot be moved back: it stops",
    run: async ({ first }) => {
      await declared(first);
      await first.eraseData(tenant("t-1"));

      expect(
        (await first.declare(APPLICATION, [definitionOf({ tenantId: "t-2" })])).refused,
      ).toEqual([]);
      const moved = await recordIn(first);
      expect(moved).toMatchObject({ tenantId: "t-2", isPaused: false, nextFireAt: at(0) });
      expect(moved.erasedAt).toBeUndefined();

      expect((await first.declare(APPLICATION, [definitionOf()])).refused).toEqual([KEY.schedule]);
      expect(await recordIn(first)).toMatchObject({ tenantId: "t-2", isEnabled: false });
      expect(await first.claimDue(APPLICATION, claimAt(at(5)))).toEqual([]);
    },
  },
  {
    name: "a tenant erased while it had no schedule gets none either, until it is readmitted; then they start anew",
    run: async ({ first, second }) => {
      await first.eraseData(tenant("t-1"));
      expect((await second.declare(APPLICATION, [definitionOf()])).refused).toEqual([KEY.schedule]);
      expect(await first.list(APPLICATION)).toEqual([]);

      expect(await first.readmitTenant("t-1")).toBe(true);
      expect(await first.readmitTenant("t-1")).toBe(false);

      expect((await second.declare(APPLICATION, [definitionOf()])).refused).toEqual([]);
      expect(await recordIn(first)).toMatchObject({ isPaused: false, nextFireAt: at(0) });
    },
  },
  {
    name: "a readmitted tenant's erased schedule starts anew with the next declaration, not before",
    run: async ({ first }) => {
      await declared(first);
      await first.eraseData(tenant("t-1"));
      await first.readmitTenant("t-1");
      expect(await first.claimDue(APPLICATION, claimAt(at(5)))).toEqual([]);

      await declared(first, { nextFireAt: at(6) });

      const record = await recordIn(first);
      expect(record).toMatchObject({ isPaused: false, nextFireAt: at(6) });
      expect(record.erasedAt).toBeUndefined();
    },
  },
];

export const scheduleErasureCases = (): readonly ContractCase<ScheduleRepository>[] =>
  ERASURE_CASES;
