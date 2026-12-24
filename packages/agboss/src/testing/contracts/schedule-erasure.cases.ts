import { expect } from "vitest";
import { ErasureKind, type ErasureTarget } from "../../infrastructure/execution-erasure.js";
import type { ScheduleRepository } from "../../infrastructure/schedule.repository.js";
import type { ContractCase } from "./define.js";
import {
  APPLICATION,
  at,
  claimedNames,
  claimedNow,
  claimOf,
  clockTo,
  declared,
  definitionOf,
  dueAt,
  evaluated,
  FIRE,
  goingOn,
  KEY,
  recordIn,
  reservedIn,
} from "./schedule-data.js";

/** What a tenant's erasure leaves of its schedules (#1615, ADR-0037). */
const tenant = (tenantId: string): ErasureTarget => ({
  scope: { kind: ErasureKind.Tenant, tenantId },
  keys: () => Promise.resolve({ roots: [], threads: [] }),
});

const ERASURE_CASES: readonly ContractCase<ScheduleRepository>[] = [
  {
    name: "a tenant's erasure ends its schedules for good, mid-evaluation included, and no other tenant's",
    run: async ({ clock, first, second }) => {
      await first.declare(APPLICATION, [
        definitionOf(),
        definitionOf({ schedule: "other-schedule", tenantId: "t-2", ...dueAt(1) }),
      ]);
      await first.pause(KEY, "asked by Ann");
      await first.resume(KEY, { catchesUp: true });
      const { claim } = await claimedNow(first);
      await first.reserveFire(claim, FIRE);

      const done = await second.eraseData(tenant("t-1"));

      const record = await recordIn(first);
      expect(done.cleared).toMatchObject({ agboss_schedules: 1 });
      expect(record).toMatchObject({ isPaused: true });
      expect(record.erasedAt).toBeInstanceOf(Date);
      expect([record.pauseReason, record.reserved, record.nextFireAt, record.resumed]).toEqual(
        Array.from({ length: 4 }),
      );
      expect(await first.reserveFire(claim, FIRE)).toEqual({ kind: "claim-lost" });
      expect(await first.commitEvaluation(claim, goingOn(1))).toBe("claim-lost");
      await clockTo(clock, 5);
      expect(await claimedNames(first)).toEqual(["other-schedule"]);
    },
  },
  {
    name: "a tenant's erasure clears the pause's words, the running execution's id, the buffered and the passed-over slot",
    run: async ({ clock, first }) => {
      const passedSlotAt = at(0);
      const ran = goingOn(1, { activeExecutionId: "e-1", bufferedSlotAt: at(0), passedSlotAt });
      await evaluated(first, ran);
      await first.pause(KEY, "asked by Ann");

      await first.eraseData(tenant("t-1"));

      const record = await recordIn(first);
      expect([record.pauseReason, record.activeExecutionId]).toEqual([undefined, undefined]);
      expect([record.bufferedSlotAt, record.passedSlotAt]).toEqual([undefined, undefined]);
      expect(record.erasedAt).toEqual(at(0));
      await clockTo(clock, 3);
      await first.eraseData(tenant("t-1"));
      // the first erasure is the one that is written down
      expect((await recordIn(first)).erasedAt).toEqual(at(0));
    },
  },
  {
    name: "a schedule that moved away loses what it reserved for the erased tenant, and goes on for its own",
    run: async ({ first }) => {
      await reservedIn(first);
      await declared(first, { tenantId: "t-2" });
      const { claim } = await claimedNow(first);

      const done = await first.eraseData(tenant("t-1"));

      expect(done.cleared).toMatchObject({ agboss_schedules: 0 });
      expect(await first.commitEvaluation(claim, goingOn(1, { givenUp: FIRE }))).toBe("claim-lost");
      const next = await claimedNow(first);
      expect(next.record).toMatchObject({ tenantId: "t-2", isPaused: false });
      expect([next.record.reserved, next.record.erasedAt]).toEqual([undefined, undefined]);
    },
  },
  {
    name: "what a moved schedule reserved for its first tenant outlives the erasure of the second",
    run: async ({ first }) => {
      await reservedIn(first);
      await declared(first, { tenantId: "t-2" });

      await first.eraseData(tenant("t-2"));

      const { claim, record } = await claimedNow(first);
      expect(record.reserved).toMatchObject({ ...FIRE, tenantId: "t-1" });
      const fired = { ...FIRE, firedAt: at(0) };
      const over = { ...goingOn(0), nextFireAt: undefined, nextSlotAt: undefined };
      await first.commitEvaluation(claim, { ...over, fired });
      expect(await claimedNames(first)).toEqual([]);
      const done = await first.eraseData(tenant("t-1"));
      expect(done.erased).toMatchObject({ agboss_schedule_fires: 1 });
    },
  },
  {
    name: "a tenant's erasure counts the fires of its ledger and removes them, and no other tenant's",
    run: async ({ first, second }) => {
      await first.declare(APPLICATION, [
        definitionOf(),
        definitionOf({ schedule: "other-schedule", tenantId: "t-2" }),
      ]);
      for (const { claim, record } of await first.claimDue(APPLICATION, claimOf())) {
        const fire = { ...FIRE, executionId: `e-${record.tenantId}` };
        await first.reserveFire(claim, fire);
        const fired = { ...fire, firedAt: at(0) };
        const committed = await first.commitEvaluation(claim, goingOn(1, { fired }));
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
      expect(await first.resume(KEY, { catchesUp: true })).toBe("erased");
      const outcome = await second.declare(APPLICATION, [
        definitionOf({ cadence: "every 600000 ms" }),
        definitionOf({ schedule: "new-schedule" }),
      ]);

      expect([...outcome.refused].sort()).toEqual(["new-schedule", KEY.schedule].sort());
      expect(await claimedNames(first)).toEqual([]);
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
      expect(moved).toMatchObject({ tenantId: "t-2", isPaused: false, ...dueAt(0) });
      expect(moved.erasedAt).toBeUndefined();

      expect((await first.declare(APPLICATION, [definitionOf()])).refused).toEqual([KEY.schedule]);
      expect(await recordIn(first)).toMatchObject({ tenantId: "t-2", isEnabled: false });
      expect(await claimedNames(first)).toEqual([]);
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
      expect(await recordIn(first)).toMatchObject({ isPaused: false, ...dueAt(0) });
    },
  },
  {
    name: "a readmitted tenant's erased schedule starts anew with the next declaration, not before",
    run: async ({ first }) => {
      await declared(first);
      await first.eraseData(tenant("t-1"));
      await first.readmitTenant("t-1");
      expect(await claimedNames(first)).toEqual([]);

      await declared(first, dueAt(6));

      const record = await recordIn(first);
      expect(record).toMatchObject({ isPaused: false, ...dueAt(6) });
      expect(record.erasedAt).toBeUndefined();
    },
  },
];

export const scheduleErasureCases = (): readonly ContractCase<ScheduleRepository>[] =>
  ERASURE_CASES;
