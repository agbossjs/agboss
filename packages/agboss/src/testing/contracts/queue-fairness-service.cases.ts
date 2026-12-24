import { expect } from "vitest";
import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";
import type { ContractCase } from "./define.js";
import {
  ROUND_ROBIN,
  cappedAt,
  rowsOf,
  type FairnessSubject,
  type Queue,
} from "./queue-fairness-subject.js";

/**
 * #1616: a tenant that waits is served whatever arrives. While a tenant of weight `w` waits, the sum of `w / W` over the claims of its
 * queue and depth stays within `N + 1` and two claims' shares: `W` the weights of the tenants that wait at each claim, `N` the tenants
 * whose rows were older when it began to wait. Nothing that arrives later is in `N`.
 */

const WEIGHTED = { strategy: QueueBalancingStrategy.TenantWeighted };

/** The claims at which `A` is served, of `count`, one tenant never seen before arriving ahead of each. `A`'s rows end at once. */
async function besideNewcomers<TStore>(
  subject: FairnessSubject<TStore>,
  store: TStore,
  count: number,
  fairness = ROUND_ROBIN,
): Promise<string> {
  const turns: number[] = [];
  for (let claim = 1; claim <= count; claim += 1) {
    await subject.save(store, {
      tenant: `new-${String(claim)}`,
      id: `N-${String(claim)}`,
      at: 100 + claim,
    });
    const id = await subject.claim(store, fairness);
    if (id?.startsWith("A-") !== true) continue;
    turns.push(claim);
    expect(await subject.end(store, "A", id)).toBe(true);
  }
  return turns.join(" ");
}

/** Whom `W` counts, seen in when a tenant beside newcomers has its next turn: the more wait, the less `V` moves by a claim. */
const shareCases = <TStore>(
  subject: FairnessSubject<TStore>,
  queue: Queue<TStore>,
): readonly ContractCase<TStore>[] => [
  {
    name: "fair claim (#1616): a tenant an instance excludes still waits: its share counts",
    run: async ({ first }) => {
      await queue.fill(first, rowsOf("A", 20, 0), rowsOf("X", 1, 30), rowsOf("Y", 1, 31));
      const fairness = { ...ROUND_ROBIN, excludeTenantIds: ["X", "Y"] };

      expect(await besideNewcomers(subject, first, 40, fairness)).toBe("1 6 12 19 27 36");
    },
  },
  {
    name: "fair claim (#1616): a tenant at its cap still waits: its share counts",
    run: async ({ first }) => {
      await queue.fill(first, rowsOf("X", 2, 0), rowsOf("Y", 2, 2));
      expect(await queue.claims(first, 2, cappedAt(1))).toBe("X-1 Y-1");
      await queue.fill(first, rowsOf("A", 20, 10));

      expect(await besideNewcomers(subject, first, 40, cappedAt(1))).toBe("1 6 12 19 27 36");
    },
  },
  {
    name: "fair claim (#1616): a tenant's share is the weight of its first queued row",
    run: async ({ first }) => {
      await queue.fill(first, rowsOf("A", 20, 0, 3), rowsOf("X", 1, 30, 1));
      await queue.fill(first, rowsOf("X", 1, 31, 1000, 2));
      const fairness = { ...WEIGHTED, excludeTenantIds: ["X"] };

      expect(await besideNewcomers(subject, first, 24, fairness)).toBe("1 3 6 9 12 16 20 24");
    },
  },
];

/** What a claim leaves for the next ones: a virtual time under least-in-flight too, and `V` where it is when the claim is put back. */
const afterClaimCases = <TStore>(
  subject: FairnessSubject<TStore>,
  queue: Queue<TStore>,
): readonly ContractCase<TStore>[] => [
  {
    name: "fair claim (#1616): least-in-flight serves tenants with nothing at work in turn",
    run: async ({ first }) => {
      await queue.fill(first, rowsOf("A", 4, 0), rowsOf("B", 2, 10));
      const fairness = { strategy: QueueBalancingStrategy.TenantLeastInFlight };
      const served: string[] = [];
      for (const tenant of ["A", "B", "A", "B"]) {
        const id = (await subject.claim(first, fairness)) ?? "-";
        served.push(id);
        expect(await subject.end(first, tenant, id)).toBe(true);
      }

      expect(served.join(" ")).toBe("A-1 B-1 A-2 B-2");
    },
  },
  {
    name: "fair claim (#1616): a claim put back leaves the system's virtual time where it is: a newcomer is level, not ahead",
    run: async ({ first }) => {
      await queue.fill(first, rowsOf("D", 8, 0));
      expect(await queue.claims(first, 5, ROUND_ROBIN)).toBe("D-1 D-2 D-3 D-4 D-5");
      await queue.fill(first, rowsOf("A", 1, 20));
      const withoutD = { ...ROUND_ROBIN, excludeTenantIds: ["D"] };
      expect(await subject.claim(first, withoutD)).toBe("A-1");
      expect(await subject.putBack(first, "A", "A-1")).toBe(true);
      await queue.fill(first, rowsOf("C", 1, 40));

      expect(await queue.claims(first, 3, ROUND_ROBIN)).toBe("D-6 A-1 C-1");
    },
  },
];

/** Every case of the service a waiting tenant gets, over the queue `subject` gives. */
export const queueFairnessServiceCases = <TStore>(
  subject: FairnessSubject<TStore>,
  queue: Queue<TStore>,
): readonly ContractCase<TStore>[] => [
  ...shareCases(subject, queue),
  ...afterClaimCases(subject, queue),
  {
    name: "fair claim (#1616): a new tenant before every claim does not starve one that waits",
    run: async ({ first }) => {
      await queue.fill(first, rowsOf("A", 20, 0));

      expect(await besideNewcomers(subject, first, 40)).toBe("1 4 8 13 19 26 34");
    },
  },
  {
    name: "fair claim (#1616): a new tenant before every claim does not starve one that waits, by weight",
    run: async ({ first }) => {
      await queue.fill(first, rowsOf("A", 20, 0, 3));

      expect(await besideNewcomers(subject, first, 24, WEIGHTED)).toBe("1 3 5 8 11 14 18 22");
    },
  },
  {
    name: "fair claim (#1616): a tenant waits for those whose rows were older, once each, however great its weight",
    run: async ({ first }) => {
      for (const number of [1, 2, 3, 4, 5])
        await queue.fill(first, rowsOf(`L${String(number)}`, 1, number, 1));
      await queue.fill(first, rowsOf("H", 3, 10, 1000));

      expect(await queue.claims(first, 8, WEIGHTED)).toBe("L1-1 L2-1 L3-1 L4-1 L5-1 H-1 H-2 H-3");
    },
  },
  {
    name: "fair claim (#1616): a weighted claim put back costs its tenant no turn",
    run: async ({ first }) => {
      await queue.fill(first, rowsOf("A", 4, 0, 2), rowsOf("B", 2, 20, 1));
      expect(await subject.claim(first, WEIGHTED)).toBe("A-1");
      expect(await subject.putBack(first, "A", "A-1")).toBe(true);

      // level again, and the longer waiting: had any of the charge stayed, B would be first
      expect(await queue.claims(first, 4, WEIGHTED)).toBe("A-1 B-1 A-2 A-3");
    },
  },
];
