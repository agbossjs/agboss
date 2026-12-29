import { expect } from "vitest";
import type {
  RootClaimEligibility,
  RootExecutionQueueRepository,
} from "../../infrastructure/root-execution-queue.repository.js";
import type { QueueClaimFairness } from "../../infrastructure/tenant-fairness.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import { minutes } from "../../units/index.js";
import { pingOf, registerContract, type ContractCase } from "./define.js";
import type { ContractTarget } from "./instance-context.js";
import { queueFairnessGroups } from "./queue-fairness.cases.js";
import * as subject from "./queue-fairness-subject.js";
import { parkedFairnessCases } from "./root-queue-parked-fairness.cases.js";
import { REFUSED_FAIRNESS_CASES } from "./root-execution-queue-refused.cases.js";
import * as shadow from "./root-execution-queue-shadow.cases.js";
import { queuedRoot as root } from "./queued-root.js";

/**
 * #1616 on the root queue: the cases every queue passes (`queueFairnessGroups`) over its roots, and the rule that a root the
 * claiming build may not start (#1465 R11) never charges its tenant — the build's filter and the fair order are one atomic claim.
 */

const START = Date.parse("2026-01-05T09:00:00Z");
const ENTRY = "items-workflow:items-start";

/** That many seconds after the start. */
const later = (seconds: number): Date => new Date(START + seconds * 1000);

type Store = RootExecutionQueueRepository;

/** The time of the claim `store` holds on the root; the suite's start for none, which no claim matches. */
const claimedAtOf = async (store: Store, tenant: string, id: string): Promise<Date> =>
  (await store.findByTenantIdAndExecutionId(tenant, id))?.claimedAt ?? new Date(0);

/** What puts the claim back that `store` reads now. */
async function putBackOf(
  store: Store,
  tenant: string,
  id: string,
): Promise<subject.PutBack<Store>> {
  const claimedAt = await claimedAtOf(store, tenant, id);
  return (by) => by.requeueIfClaimed(tenant, id, claimedAt);
}

const putBack = async (store: Store, tenant: string, id: string): Promise<boolean> =>
  (await putBackOf(store, tenant, id))(store);

/** A root's run that ended with `status`, as its worker says it. */
const ended = (status: ExecutionRecordStatus): subject.LeavingRunning<Store> => ({
  how: `completeByTenantIdAndExecutionId as ${status}`,
  leave: (store, tenant, id) => store.completeByTenantIdAndExecutionId(tenant, id, status),
});

/** The root queue under the shared cases. */
const ROOTS: shadow.ShadowSubject<Store> = {
  save: async (store, row) => {
    await store.enqueue(
      root(row.id, {
        tenantId: row.tenant,
        queuedAt: later(row.at),
        tenantWeight: row.weight ?? 1,
        isShadowDryRun: row.isShadow,
      }),
    );
  },
  claim: async (store, fairness) =>
    (await store.claimNextQueued(undefined, undefined, fairness))?.executionId,
  end: (store, tenant, id) =>
    store.completeByTenantIdAndExecutionId(tenant, id, ExecutionRecordStatus.Answered),
  putBack,
  putBackOf,
  counts: (store) => store.countByStatus(),
  startMs: START,
  markWaiting: (store, { tenant, id, token }, isWaiting) =>
    subject.neededOf(
      "markWaitingForChildren",
      store.markWaitingForChildren?.(tenant, id, isWaiting, token),
    ),
  hasQueuedUnderCap: (store, fairness) =>
    subject.neededOf("hasQueuedUnderCap", store.hasQueuedUnderCap?.(fairness)),
  leaving: [
    ended(ExecutionRecordStatus.Answered),
    ended(ExecutionRecordStatus.Paused),
    ended(ExecutionRecordStatus.Failed),
    ended(ExecutionRecordStatus.Cancelled),
    { how: "requeueIfClaimed", leave: putBack },
    {
      how: "parkByTenantIdAndExecutionId",
      leave: async (s, t, id) => s.parkByTenantIdAndExecutionId(t, id, await claimedAtOf(s, t, id)),
    },
    {
      how: "completeIfClaimed",
      leave: async (s, t, id) =>
        s.completeIfClaimed(t, id, await claimedAtOf(s, t, id), ExecutionRecordStatus.Failed),
    },
  ],
};

/** The claim of a build of rank 1 that proved only the snapshot `h1` compatible. */
const BUILD: RootClaimEligibility = {
  buildSequence: 1,
  entries: [{ snapshotHash: "h1", entryKey: ENTRY }],
};

const stamped = (id: string, tenantId: string, at: number, snapshotHash: string) =>
  root(id, { tenantId, queuedAt: later(at), buildId: "v1", snapshotHash, buildSequence: 1 });

const ROOT_FAIRNESS_CASES: readonly ContractCase<RootExecutionQueueRepository>[] = [
  ...parkedFairnessCases(ROOTS),
  {
    name: "fair claim (#1616): a root the build may not start is skipped and charges no one (#1465 R11)",
    run: async ({ first }) => {
      await first.enqueue(stamped("A-1", "A", 0, "h2"));
      await first.enqueue(stamped("A-2", "A", 1, "h1"));
      await first.enqueue(stamped("B-1", "B", 2, "h1"));

      // A's first root is another build's: had it charged A, B would be first
      expect(
        (await first.claimNextQueued(BUILD, undefined, subject.ROUND_ROBIN))?.executionId,
      ).toBe("A-2");
      expect(
        (await first.claimNextQueued(BUILD, undefined, subject.ROUND_ROBIN))?.executionId,
      ).toBe("B-1");
      expect(await first.claimNextQueued(BUILD, undefined, subject.ROUND_ROBIN)).toBeUndefined();
      expect(await first.findByTenantIdAndExecutionId("A", "A-1")).toMatchObject({
        status: ExecutionRecordStatus.Queued,
      });
    },
  },
  {
    name: "fair claim (#1616): a schedule's root that is not queued, its slot taken or its time over, charges no one (#1615)",
    run: async ({ clock, first }) => {
      const slotted = (id: string, at: number, enqueueUntil?: Date) =>
        first.enqueue(
          root(id, {
            tenantId: "A",
            queuedAt: later(at),
            scheduleSlotKey: "app:daily:1",
            enqueueUntil,
          }),
        );
      expect(await slotted("A-late", 0, clock.now())).toEqual({ kind: "late" });
      expect(await slotted("A-1", 0)).toMatchObject({ kind: "enqueued" });
      expect(await slotted("A-again", 0)).toMatchObject({ kind: "slot-taken" });
      await ROOTS.save(first, { tenant: "B", id: "B-1", at: 1 });
      await ROOTS.save(first, { tenant: "A", id: "A-2", at: 2 });

      // had A paid for the roots that were not queued, B would be first
      expect(await ROOTS.claim(first, subject.ROUND_ROBIN)).toBe("A-1");
      expect(await ROOTS.claim(first, subject.ROUND_ROBIN)).toBe("B-1");
      expect(await ROOTS.claim(first, subject.ROUND_ROBIN)).toBe("A-2");
      expect(await ROOTS.claim(first, subject.ROUND_ROBIN)).toBeUndefined();
    },
  },
  {
    name: "fair claim (#1616): the build's filter holds under a cap and with excluded tenants (#1465 R11)",
    run: async ({ first }) => {
      await first.enqueue(stamped("A-1", "A", 0, "h2"));
      await first.enqueue(stamped("A-2", "A", 1, "h1"));
      await first.enqueue(stamped("A-3", "A", 2, "h1"));
      await first.enqueue(stamped("B-1", "B", 3, "h2"));
      await first.enqueue(stamped("B-2", "B", 4, "h1"));
      const claimed = async (fairness: QueueClaimFairness) =>
        (await first.claimNextQueued(BUILD, undefined, fairness))?.executionId;

      expect(await claimed({ ...subject.cappedAt(1), excludeTenantIds: ["B"] })).toBe("A-2");
      expect(await claimed({ ...subject.cappedAt(1), excludeTenantIds: ["B"] })).toBeUndefined();
      expect(await claimed(subject.cappedAt(1))).toBe("B-2");
      expect(await claimed(subject.cappedAt(1))).toBeUndefined();
      expect(await claimed(subject.cappedAt(2))).toBe("A-3");
    },
  },
  {
    name: "fair claim (#1616): a root whose codec the claimer cannot read is skipped and charges no one (#1689)",
    run: async ({ clock, first }) => {
      const codecs = {
        known: ["readable@1"],
        giveUpBefore: new Date(clock.now().getTime() - minutes(1)),
      };
      const save = (id: string, tenantId: string, at: number, payloadCodec: string) =>
        first.enqueue(root(id, { tenantId, threadId: id, queuedAt: later(at), payloadCodec }));
      await save("A-1", "A", 0, "unknown@9");
      await save("A-2", "A", 1, "readable@1");
      await save("B-1", "B", 2, "readable@1");
      await save("B-2", "B", 3, "unknown@9");
      const claimed = async () =>
        (await first.claimNextQueued(undefined, codecs, subject.cappedAt(1)))?.executionId;

      // had A's unread root charged A, B would be first; B's unread one is not claimed though B has room
      expect(await claimed()).toBe("A-2");
      expect(await claimed()).toBe("B-1");
      expect(await ROOTS.end(first, "B", "B-1")).toBe(true);
      expect(await claimed()).toBeUndefined();
    },
  },
  {
    name: "fair claim (#1616): the retention of ended roots leaves the turns where they were: a tenant ahead of the others stays ahead",
    run: async ({ clock, first }) => {
      const save = (t: string, n: number, at: number) =>
        ROOTS.save(first, { tenant: t, id: `${t}-${String(n)}`, at });
      await save("A", 1, 0);
      await save("B", 1, 20);
      expect(await ROOTS.claim(first, subject.ROUND_ROBIN)).toBe("A-1");
      expect(await ROOTS.end(first, "A", "A-1")).toBe(true);
      await clock.advance(minutes(1));
      expect(await first.deleteExpiredBefore(clock.now())).toBe(1);
      await save("A", 2, 10);
      expect(await ROOTS.claim(first, subject.ROUND_ROBIN)).toBe("B-1");
      expect(await ROOTS.claim(first, subject.ROUND_ROBIN)).toBe("A-2");
    },
  },
];

/** The part of a shadow root that binds every store (#1665): in `rootExecutionQueueContract`. */
export const ROOT_LIVE_FIRST_CASES = shadow.rootQueueLiveFirstCases(ROOTS);

/** Every case of the suite below. */
export const ROOT_FAIRNESS_GROUPS = queueFairnessGroups(ROOTS, [
  ...shadow.rootQueueShadowCases(ROOTS),
  ...REFUSED_FAIRNESS_CASES,
  ...ROOT_FAIRNESS_CASES,
]);

/**
 * The fair claim of a root queue (#1616), standalone: `rootExecutionQueueContract` does not include it, so a store that does not
 * take `fairness` yet passes its contract, and one that does runs this suite beside it. The target may be the same one: its
 * `capabilities` are of the other contract's cases and are left out here.
 */
export function rootQueueFairnessContract(
  target: ContractTarget<RootExecutionQueueRepository>,
): void {
  registerContract(
    "root queue fairness contract",
    subject.withoutCapabilities(target),
    ROOT_FAIRNESS_GROUPS,
    pingOf,
  );
}
