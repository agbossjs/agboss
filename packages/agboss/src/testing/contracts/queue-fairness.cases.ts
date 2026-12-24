import { expect } from "vitest";
import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";
import type { ContractCase, ContractGroup } from "./define.js";
import { queueFairnessCapCases } from "./queue-fairness-cap.cases.js";
import { queueFairnessServiceCases } from "./queue-fairness-service.cases.js";
import { queueFairnessTimeCases } from "./queue-fairness-time.cases.js";
import { Queue, ROUND_ROBIN, rowsOf, type FairnessSubject } from "./queue-fairness-subject.js";

/**
 * #1616: how a claim of a durable queue shares what waits between tenants. The same cases run on the child queue and on the root
 * queue (each gives a `FairnessSubject` over its own rows), in memory and on every store: the order of the three strategies
 * (start-time fair queueing: a claim starts at `GREATEST(virtual_time, V)`, moves `V` by 1 000 000 shared among those that wait, and costs 1 000 000
 * divided by the weight), the cap on what one tenant has at work, the tenants an instance excludes, and the rule that a row the
 * claim does not take charges no one. No case may turn on the clock: the order cases run with the claims at one instant and again
 * minutes apart. The clock is the suite's: it moves only by `clock.advance`.
 */

const { TenantWeighted, TenantLeastInFlight, Fifo } = QueueBalancingStrategy;

/** The order of the strategies: who is served in turn, by weight, by what runs, or by arrival. */
function orderCases<TStore>(
  subject: FairnessSubject<TStore>,
  queue: Queue<TStore>,
): ContractCase<TStore>[] {
  return [
    {
      name: "fair claim (#1616): a tenant with a backlog and a tenant that came later are served in turn",
      run: async ({ first }) => {
        await queue.fill(first, rowsOf("A", 6, 0), rowsOf("B", 2, 10));

        expect(await queue.claims(first, 9, ROUND_ROBIN)).toBe("A-1 B-1 A-2 B-2 A-3 A-4 A-5 A-6 -");
      },
    },
    {
      name: "fair claim (#1616): round-robin charges one claim whatever a row's weight",
      run: async ({ first }) => {
        await queue.fill(first, rowsOf("A", 8, 0, 4), rowsOf("B", 3, 20, 1));

        expect(await queue.claims(first, 4, ROUND_ROBIN)).toBe("A-1 B-1 A-2 B-2");
      },
    },
    {
      name: "fair claim (#1616): weighted claims follow the weights, one of each period to the tenant of weight 1",
      run: async ({ first }) => {
        await queue.fill(first, rowsOf("A", 8, 0, 4), rowsOf("B", 3, 20, 1));

        expect(await queue.claims(first, 9, { strategy: TenantWeighted })).toBe(
          "A-1 B-1 A-2 A-3 A-4 A-5 B-2 A-6 A-7",
        );
      },
    },
    {
      name: "fair claim (#1616): least-in-flight serves the tenant with the fewest running rows first, then the virtual time",
      run: async ({ first }) => {
        await queue.fill(first, rowsOf("A", 4, 0), rowsOf("B", 4, 10));
        // two of A's rows run, claimed in arrival order: that charged no virtual time
        expect(await queue.claims(first, 2)).toBe("A-1 A-2");

        expect(await queue.claims(first, 4, { strategy: TenantLeastInFlight })).toBe(
          "B-1 B-2 A-3 B-3",
        );
      },
    },
    {
      name: "fair claim (#1616): fifo is the order of 0.1.3 and keeps no virtual time",
      run: async ({ first }) => {
        await queue.fill(first, rowsOf("A", 3, 0), rowsOf("B", 2, 10));

        expect(await queue.claims(first, 2, { strategy: Fifo })).toBe("A-1 A-2");
        // nothing was charged to A: the two tenants stand level, and the longest waiting goes first
        expect(await subject.claim(first, ROUND_ROBIN)).toBe("A-3");
      },
    },
  ];
}

/** The tenants an instance excludes. */
function excludeCases<TStore>(
  subject: FairnessSubject<TStore>,
  queue: Queue<TStore>,
): ContractCase<TStore>[] {
  return [
    {
      name: "fair claim (#1616): the tenants an instance excludes are not claimed by it, and a claim of nothing else leaves every row queued",
      run: async ({ first, second }) => {
        await queue.fill(first, rowsOf("A", 2, 0), rowsOf("B", 1, 10));

        expect(await subject.claim(first, { strategy: Fifo, excludeTenantIds: ["A"] })).toBe("B-1");
        expect(
          await subject.claim(first, { ...ROUND_ROBIN, excludeTenantIds: ["A", "B"] }),
        ).toBeUndefined();
        // another instance, with no tenant excluded, still takes A's rows
        expect(await subject.claim(second, ROUND_ROBIN)).toBe("A-1");
        expect(await subject.claim(second)).toBe("A-2");
      },
    },
  ];
}

/** Every case of the fair claim, over the queue `subject` gives. */
export function queueFairnessGroups<TStore>(
  subject: FairnessSubject<TStore>,
  own: readonly ContractCase<TStore>[],
): readonly ContractGroup<TStore>[] {
  const queue = new Queue(subject);
  return [
    {
      cases: [
        ...orderCases(subject, queue),
        ...excludeCases(subject, queue),
        ...queueFairnessTimeCases(subject, queue),
        ...queueFairnessServiceCases(subject, queue),
        ...queueFairnessCapCases(subject, queue),
        ...own,
      ],
    },
  ];
}
