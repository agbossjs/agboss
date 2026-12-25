import { expect } from "vitest";
import type { RootExecutionQueueCounts } from "../../infrastructure/root-queue-results.js";
import type { ContractCase } from "./define.js";
import {
  Queue,
  ROUND_ROBIN,
  cappedAt,
  rowsOf,
  type FairnessSubject,
  type FairRow,
} from "./queue-fairness-subject.js";

/**
 * #1665 (ADR-0048) on the root queue: a shadow execution (`isShadowDryRun`) is mirrored work. It is claimed only when no live
 * row the claimer may take waits, the longest waiting first, outside the tenants' share (#1616): it charges no tenant, does not move the
 * system's virtual time, is no part of the waiting tenants' shares, takes no place under a cap and is held back by none. What counts live
 * work counts none of it.
 */

/** The root queue as the cases need it: also what it counts. */
export interface ShadowSubject<TStore> extends FairnessSubject<TStore> {
  counts(store: TStore): Promise<RootExecutionQueueCounts>;
  /** The time of the row queued at 0. */
  readonly startMs: number;
}

/** The one shadow row of `tenant` named `id`, queued `at` seconds after the suite's start. */
const shadow = (tenant: string, id: string, at: number): FairRow[] => [
  { tenant, id, at, isShadow: true },
];

/** The order: the live rows first, in their turns. */
const orderCases = <TStore>(queue: Queue<TStore>): ContractCase<TStore>[] => [
  {
    name: "fair claim (#1616): the live rows take their turns first, the shadows go by the longest wait, whoever's turn it is (#1665)",
    run: async ({ first }) => {
      await queue.fill(first, shadow("A", "A-s1", 0), shadow("A", "A-s2", 1));
      await queue.fill(first, shadow("C", "C-s1", 2), rowsOf("B", 3, 3));

      expect(await queue.claims(first, 7, ROUND_ROBIN)).toBe("B-1 B-2 B-3 A-s1 A-s2 C-s1 -");
    },
  },
];

/** The tenants' turns: a shadow neither costs one nor moves one. */
const turnCases = <TStore>(
  subject: FairnessSubject<TStore>,
  queue: Queue<TStore>,
): ContractCase<TStore>[] => [
  {
    name: "fair claim (#1616): a shadow's claim, also one put back, charges its tenant nothing (#1665)",
    run: async ({ first }) => {
      // B's live row waits meanwhile: alone, A's charge would not show, the system's time would have caught up with it
      const withoutB = { ...ROUND_ROBIN, excludeTenantIds: ["B"] };
      await queue.fill(first, shadow("A", "A-s", 0), rowsOf("B", 1, 2));
      expect(await queue.claims(first, 1, withoutB)).toBe("A-s");
      expect(await subject.putBack(first, "A", "A-s")).toBe(true);
      expect(await queue.claims(first, 1, withoutB)).toBe("A-s");

      await queue.fill(first, rowsOf("A", 1, 1));
      // charged, A would come after B
      expect(await queue.claims(first, 2, ROUND_ROBIN)).toBe("A-1 B-1");
    },
  },
  {
    name: "fair claim (#1616): a shadow's claim leaves the system's virtual time where it was (#1665)",
    run: async ({ first }) => {
      await queue.fill(first, rowsOf("A", 2, 0), rowsOf("B", 1, 2));
      expect(await queue.claims(first, 1, ROUND_ROBIN)).toBe("A-1");
      const ids = ["C-s1", "C-s2", "C-s3"];
      await queue.fill(first, ...ids.map((id, index) => shadow("C", id, 3 + index)));
      const others = { ...ROUND_ROBIN, excludeTenantIds: ["A", "B"] };
      expect(await queue.claims(first, 4, others)).toBe("C-s1 C-s2 C-s3 -");

      // moved on by three claims, it would be past A's turn already taken, and A's older row would go first
      expect(await queue.claims(first, 2, ROUND_ROBIN)).toBe("B-1 A-2");
    },
  },
  {
    name: "fair claim (#1616): a tenant with only shadows waiting is no part of the waiting shares (#1665)",
    run: async ({ first }) => {
      await queue.fill(first, shadow("C", "C-s", 0), shadow("D", "D-s", 0), rowsOf("A", 2, 1));
      expect(await queue.claims(first, 1, ROUND_ROBIN)).toBe("A-1");

      // A was alone: the system's time moved a whole charge, so B, that comes now, owes A's older row its place
      await queue.fill(first, rowsOf("B", 1, 9));
      expect(await queue.claims(first, 2, ROUND_ROBIN)).toBe("A-2 B-1");
    },
  },
];

/** The caps: a shadow takes no place, and waits for none. */
const capCases = <TStore>(
  subject: FairnessSubject<TStore>,
  queue: Queue<TStore>,
): ContractCase<TStore>[] => [
  {
    name: "fair claim (#1616): a shadow at work takes no place under its tenant's cap (#1665)",
    run: async ({ first }) => {
      await queue.fill(first, shadow("A", "A-s", 0));
      expect(await queue.claims(first, 1, cappedAt(1))).toBe("A-s");
      await queue.fill(first, rowsOf("A", 2, 1));

      expect(await subject.hasQueuedUnderCap(first, cappedAt(1))).toBe(true);
      expect(await queue.claims(first, 2, cappedAt(1))).toBe("A-1 -");
    },
  },
  {
    name: "fair claim (#1616): neither its tenant's cap nor an instance's exclusion holds a shadow back (#1665)",
    run: async ({ first }) => {
      await queue.fill(first, rowsOf("A", 2, 0), shadow("A", "A-s1", 2), shadow("A", "A-s2", 3));
      expect(await queue.claims(first, 1, cappedAt(1))).toBe("A-1");

      expect(await queue.claims(first, 1, cappedAt(1))).toBe("A-s1");
      expect(await queue.claims(first, 2, { ...cappedAt(1), excludeTenantIds: ["A"] })).toBe(
        "A-s2 -",
      );
    },
  },
  {
    name: "fair claim (#1616): hasQueuedUnderCap sees no shadow: a claim that yields to live work does not yield to one (#1665)",
    run: async ({ first }) => {
      await queue.fill(first, shadow("A", "A-s", 0));

      expect(await subject.hasQueuedUnderCap(first, cappedAt(1))).toBe(false);
    },
  },
];

/** The cases of a shadow root, part of the root queue's fairness contract. */
export function rootQueueShadowCases<TStore>(
  subject: ShadowSubject<TStore>,
): ContractCase<TStore>[] {
  const queue = new Queue(subject);
  return [...orderCases(queue), ...turnCases(subject, queue), ...capCases(subject, queue)];
}

/** What every root queue does, also one that ignores `fairness`: live roots first, and counts of live roots. */
export function rootQueueLiveFirstCases<TStore>(
  subject: ShadowSubject<TStore>,
): ContractCase<TStore>[] {
  const queue = new Queue(subject);
  return [
    {
      name: "a live row goes before a shadow that waits longer; the shadows follow, the longest waiting first (#1665)",
      run: async ({ first }) => {
        await queue.fill(first, shadow("A", "A-late", 1), shadow("B", "B-early", 0));
        await queue.fill(first, rowsOf("A", 2, 5));

        expect(await queue.claims(first, 5)).toBe("A-1 A-2 B-early A-late -");
      },
    },
    {
      name: "countByStatus counts live rows, and the shadows that wait on their own (#1665)",
      run: async ({ first }) => {
        await queue.fill(first, shadow("A", "A-s1", 0), shadow("B", "B-s1", 1), rowsOf("A", 2, 5));
        const { oldestQueuedAt, ...before } = await subject.counts(first);
        expect(before).toEqual({ queued: 2, running: 0, parked: 0, queuedShadows: 2 });
        expect(oldestQueuedAt?.getTime()).toBe(subject.startMs + 5_000);

        expect(await queue.claims(first, 3)).toBe("A-1 A-2 A-s1");
        expect(await subject.counts(first)).toEqual({
          queued: 0,
          running: 2,
          parked: 0,
          oldestQueuedAt: undefined,
          queuedShadows: 1,
        });
      },
    },
  ];
}
