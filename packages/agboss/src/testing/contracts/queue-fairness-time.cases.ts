import { expect } from "vitest";
import type { QueueClaimFairness } from "../../infrastructure/tenant-fairness.js";
import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";
import { hours, minutes } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import {
  GIVE_BACK,
  ROUND_ROBIN,
  rowsOf,
  type FairnessSubject,
  type Queue,
} from "./queue-fairness-subject.js";

/** #1616: the tenants' turns over time — no case may turn on the clock, only on the claims made. */

const { TenantWeighted } = QueueBalancingStrategy;

/** Claims minutes apart: the turns of claims at one instant. */
function spacedCases<TStore>(queue: Queue<TStore>): ContractCase<TStore>[] {
  const spaced = async (
    { clock, first }: ContractInstances<TStore>,
    count: number,
    fairness: QueueClaimFairness,
  ): Promise<string> => {
    const claimed: string[] = [];
    for (let index = 0; index < count; index += 1) {
      claimed.push(await queue.claims(first, 1, fairness));
      await clock.advance(minutes(1));
    }
    return claimed.join(" ");
  };
  return [
    {
      name: "fair claim (#1616): claims a minute apart are served in turn, as claims at one instant are",
      run: async (instances) => {
        await queue.fill(instances.first, rowsOf("A", 6, 0), rowsOf("B", 3, 10));

        expect(await spaced(instances, 7, ROUND_ROBIN)).toBe("A-1 B-1 A-2 B-2 A-3 B-3 A-4");
      },
    },
    {
      name: "fair claim (#1616): weighted claims a minute apart follow the weights, as claims at one instant do",
      run: async (instances) => {
        await queue.fill(instances.first, rowsOf("A", 8, 0, 4), rowsOf("B", 3, 20, 1));

        expect(await spaced(instances, 9, { strategy: TenantWeighted })).toBe(
          "A-1 B-1 A-2 A-3 A-4 A-5 B-2 A-6 A-7",
        );
      },
    },
  ];
}

/** A tenant back from an idle time, one that comes after another's burst, a claim given back. */
function returnCases<TStore>(
  subject: FairnessSubject<TStore>,
  queue: Queue<TStore>,
): ContractCase<TStore>[] {
  return [
    {
      name: "fair claim (#1616): a tenant back after an hour has no credit — it is served in turn with the tenant that never left",
      run: async ({ clock, first }) => {
        await queue.fill(first, rowsOf("A", 8, 0), rowsOf("B", 1, 0.5));
        // B was served once, then nothing for an hour while A went on being served
        expect(await queue.claims(first, 2, ROUND_ROBIN)).toBe("A-1 B-1");
        expect(await queue.claims(first, 3, ROUND_ROBIN)).toBe("A-2 A-3 A-4");
        await clock.advance(hours(1));
        await queue.fill(first, rowsOf("B", 3, 100, undefined, 2));

        expect(await queue.claims(first, 4, ROUND_ROBIN)).toBe("A-5 B-2 A-6 B-3");
      },
    },
    {
      name: "fair claim (#1616): a tenant that used the free slots alone owes nothing — a newcomer is served in turn with it, not before all of it",
      run: async ({ first }) => {
        await queue.fill(first, rowsOf("A", 10, 0));
        expect(await queue.claims(first, 5, ROUND_ROBIN)).toBe("A-1 A-2 A-3 A-4 A-5");
        await queue.fill(first, rowsOf("B", 3, 20));

        expect(await queue.claims(first, 6, ROUND_ROBIN)).toBe("A-6 B-1 A-7 B-2 A-8 B-3");
      },
    },
    {
      name: "fair claim (#1616): a claim put back in the queue costs its tenant no turn",
      run: async ({ first }) => {
        await queue.fill(first, rowsOf("A", 2, 0), rowsOf("B", 2, 10));
        expect(await subject.claim(first, ROUND_ROBIN)).toBe("A-1");
        expect(await subject.putBack(first, "A", "A-1")).toBe(true);

        // level again, and the longer waiting: had the charge stayed, B would be first
        expect(await queue.claims(first, 3, ROUND_ROBIN)).toBe("A-1 B-1 A-2");
      },
    },
  ];
}

/** One claim put back by several callers at once: a store that locks rows may repay the charge for one that lost, too. */
const putBackRace = <TStore>(
  subject: FairnessSubject<TStore>,
  queue: Queue<TStore>,
): ContractCase<TStore> => ({
  name: "fair claim (#1616): a claim put back by two instances at once is given back once",
  run: async ({ first, second }) => {
    expect(await GIVE_BACK.claimed(queue, first)).toBe("A-1 A-2");
    const putBack = await subject.putBackOf(first, "A", "A-1");

    const wins = await Promise.all([first, second, first, second].map(putBack));
    expect(wins.filter((isBack) => isBack)).toHaveLength(1);

    expect(await GIVE_BACK.next(queue, first)).toBe(GIVE_BACK.once);
  },
});

/** Every case of the turns over time, over the queue `subject` gives. */
export const queueFairnessTimeCases = <TStore>(
  subject: FairnessSubject<TStore>,
  queue: Queue<TStore>,
): readonly ContractCase<TStore>[] => [
  ...spacedCases(queue),
  ...returnCases(subject, queue),
  putBackRace(subject, queue),
];
