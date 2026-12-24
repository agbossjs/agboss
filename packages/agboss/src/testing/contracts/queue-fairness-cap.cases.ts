import { expect } from "vitest";
import type { ContractCase } from "./define.js";
import {
  ROUND_ROBIN,
  cappedAt,
  rowsOf,
  type FairnessSubject,
  type Queue,
} from "./queue-fairness-subject.js";

/** #1616: `maxConcurrentPerTenant` on one queue, what frees a place under it, and claims made at once. */

/** The cap on what a tenant has at work, and what a row the cap skips charges. */
function capCases<TStore>(
  subject: FairnessSubject<TStore>,
  queue: Queue<TStore>,
): ContractCase<TStore>[] {
  return [
    {
      name: "fair claim (#1616): maxConcurrentPerTenant counts the running rows of the whole cluster, and an ended row frees its place",
      run: async ({ first, second }) => {
        await queue.fill(first, rowsOf("A", 4, 0), rowsOf("B", 1, 10));

        expect(await subject.claim(first, cappedAt(2))).toBe("A-1");
        expect(await subject.claim(second, cappedAt(2))).toBe("B-1");
        expect(await subject.claim(second, cappedAt(2))).toBe("A-2");
        // A has two running, one on each instance: neither takes a third
        expect(await subject.claim(first, cappedAt(2))).toBeUndefined();
        expect(await subject.claim(second, cappedAt(2))).toBeUndefined();

        expect(await subject.end(first, "A", "A-1")).toBe(true);
        expect(await subject.claim(second, cappedAt(2))).toBe("A-3");
        expect(await subject.claim(first, cappedAt(2))).toBeUndefined();
      },
    },
    {
      name: "fair claim (#1616): a row the cap skips charges no one — its tenant is level again when a place frees",
      run: async ({ first }) => {
        await queue.fill(first, rowsOf("A", 4, 0), rowsOf("B", 6, 10));
        expect(await subject.claim(first, cappedAt(1))).toBe("A-1");

        // A is at its cap: B is claimed in its place, up to its own
        expect(await subject.claim(first, cappedAt(1))).toBe("B-1");
        expect(await subject.claim(first, cappedAt(1))).toBeUndefined();
        expect(await subject.end(first, "A", "A-1")).toBe(true);
        expect(await subject.end(first, "B", "B-1")).toBe(true);

        // each has been charged one claim: A, the longer waiting, goes first, then B
        expect(await queue.claims(first, 2, ROUND_ROBIN)).toBe("A-2 B-2");
      },
    },
    {
      name: "fair claim (#1616): hasQueuedUnderCap says whether a queued row's tenant has room, and claims nothing",
      run: async ({ first, second }) => {
        expect(await subject.hasQueuedUnderCap(first, cappedAt(1))).toBe(false);
        await queue.fill(first, rowsOf("A", 2, 0));
        expect(await subject.hasQueuedUnderCap(second, cappedAt(1))).toBe(true);
        expect(
          await subject.hasQueuedUnderCap(second, { ...cappedAt(1), excludeTenantIds: ["A"] }),
        ).toBe(false);

        expect(await subject.claim(first, cappedAt(1))).toBe("A-1");
        expect(await subject.hasQueuedUnderCap(second, cappedAt(1))).toBe(false);
        expect(await subject.hasQueuedUnderCap(second, cappedAt(2))).toBe(true);
        await queue.fill(first, rowsOf("B", 1, 10));
        expect(await subject.hasQueuedUnderCap(second, cappedAt(1))).toBe(true);
      },
    },
  ];
}

/** The worker that moves `A-1`, under the first token of its lease; its reclaim after a wait gives it the next one. */
const HOLDER = { tenant: "A", id: "A-1", token: 1 };

/** What frees a place: every way out of `Running`, and the wait for remote children. */
function placeCases<TStore>(
  subject: FairnessSubject<TStore>,
  queue: Queue<TStore>,
): ContractCase<TStore>[] {
  return [
    ...subject.leaving.map(({ how, leave }): ContractCase<TStore> => ({
      name: `fair claim (#1616): a row that leaves Running by ${how} frees its tenant's place`,
      run: async ({ first, second }) => {
        await queue.fill(first, rowsOf("A", 3, 0));
        expect(await subject.claim(first, cappedAt(1))).toBe("A-1");
        expect(await subject.claim(second, cappedAt(1))).toBeUndefined();

        expect(await leave(first, "A", "A-1")).toBe(true);

        // one place, not more: the next row (or this one again) is claimed, and no second one
        expect(await subject.claim(second, cappedAt(1))).toBeDefined();
        expect(await subject.claim(first, cappedAt(1))).toBeUndefined();
      },
    })),
    {
      name: "fair claim (#1616): a row that waits for its remote children takes no place, and takes it again when it goes on",
      run: async ({ first, second }) => {
        await queue.fill(first, rowsOf("A", 4, 0));
        // a queued row is no one's work yet: nothing to mark
        expect(await subject.markWaiting(first, HOLDER, true)).toBe(false);
        expect(await subject.claim(first, cappedAt(1))).toBe("A-1");
        expect(await subject.claim(second, cappedAt(1))).toBeUndefined();

        expect(await subject.markWaiting(first, HOLDER, true)).toBe(true);
        expect(await subject.claim(second, cappedAt(1))).toBe("A-2");
        // it goes on over the cap: never refused, and no other row is claimed until both places are free
        expect(await subject.markWaiting(first, { ...HOLDER, token: 2 }, false)).toBe(true);
        expect(await subject.end(second, "A", "A-2")).toBe(true);
        expect(await subject.claim(second, cappedAt(1))).toBeUndefined();
        expect(await subject.end(first, "A", "A-1")).toBe(true);
        expect(await subject.claim(second, cappedAt(1))).toBe("A-3");
      },
    },
    {
      name: "fair claim (#1616): a claim put back while it was marked waiting is at work again once it is claimed",
      run: async ({ first }) => {
        await queue.fill(first, rowsOf("A", 2, 0));
        expect(await subject.claim(first, cappedAt(1))).toBe("A-1");
        expect(await subject.markWaiting(first, HOLDER, true)).toBe(true);
        expect(await subject.putBack(first, "A", "A-1")).toBe(true);

        expect(await subject.claim(first, cappedAt(1))).toBeDefined();
        expect(await subject.claim(first, cappedAt(1))).toBeUndefined();
      },
    },
  ];
}

/** `markWaitingForChildren` is fenced by the lease token: what a holder said before it went on, or before it was replaced, changes nothing. */
function lateMarkCases<TStore>(
  subject: FairnessSubject<TStore>,
  queue: Queue<TStore>,
): ContractCase<TStore>[] {
  return [
    {
      name: "fair claim (#1616): a mark that lands after one under a later lease token changes nothing",
      run: async ({ first, second }) => {
        await queue.fill(first, rowsOf("A", 3, 0));
        expect(await subject.claim(first, cappedAt(1))).toBe("A-1");
        // the run waited and went on: its reclaim gave it the next token, and only then does the first write land
        expect(await subject.markWaiting(first, { ...HOLDER, token: 2 }, false)).toBe(true);
        expect(await subject.markWaiting(first, HOLDER, true)).toBe(false);
        expect(await subject.claim(second, cappedAt(1))).toBeUndefined();

        // the same the other way: a run that waits is not put back to work by what an earlier holder said
        expect(await subject.markWaiting(first, { ...HOLDER, token: 3 }, true)).toBe(true);
        expect(await subject.markWaiting(first, { ...HOLDER, token: 2 }, false)).toBe(false);
        expect(await subject.claim(second, cappedAt(1))).toBe("A-2");
      },
    },
    {
      name: "fair claim (#1616): a holder may mark again under its own token, either way",
      run: async ({ first, second }) => {
        await queue.fill(first, rowsOf("A", 3, 0));
        expect(await subject.claim(first, cappedAt(1))).toBe("A-1");
        // it took over a run that waited: it is at work, and then waits itself, under the one token of its lease
        expect(await subject.markWaiting(first, { ...HOLDER, token: 2 }, false)).toBe(true);
        expect(await subject.markWaiting(first, { ...HOLDER, token: 2 }, true)).toBe(true);
        expect(await subject.markWaiting(first, { ...HOLDER, token: 2 }, true)).toBe(true);
        expect(await subject.claim(second, cappedAt(1))).toBe("A-2");

        expect(await subject.markWaiting(first, { ...HOLDER, token: 2 }, false)).toBe(true);
        expect(await subject.end(second, "A", "A-2")).toBe(true);
        expect(await subject.claim(second, cappedAt(1))).toBeUndefined();
      },
    },
    {
      name: "fair claim (#1616): the last mark's token outlives a claim put back: a former holder's mark changes nothing on the next claim",
      run: async ({ first, second }) => {
        await queue.fill(first, rowsOf("A", 2, 0));
        expect(await subject.claim(first, cappedAt(1))).toBe("A-1");
        expect(await subject.markWaiting(first, { ...HOLDER, token: 5 }, true)).toBe(true);
        expect(await subject.putBack(first, "A", "A-1")).toBe(true);
        expect(await subject.claim(second, cappedAt(1))).toBe("A-1");

        expect(await subject.markWaiting(first, { ...HOLDER, token: 4 }, true)).toBe(false);
        expect(await subject.claim(second, cappedAt(1))).toBeUndefined();
      },
    },
  ];
}

/** Claims made at once over two instances: as if one after another. */
function concurrentCases<TStore>(
  subject: FairnessSubject<TStore>,
  queue: Queue<TStore>,
): ContractCase<TStore>[] {
  return [
    {
      name: "fair claim (#1616): claims made at once over two instances never take a tenant over its cap",
      run: async ({ first, second }) => {
        await queue.fill(first, rowsOf("A", 8, 0), rowsOf("B", 8, 20));

        const claimed = await queue.atOnce([first, second], 8, cappedAt(2));

        expect(claimed).toEqual(["A-1", "A-2", "B-1", "B-2"]);
        expect(await subject.claim(first, cappedAt(2))).toBeUndefined();
      },
    },
    {
      name: "fair claim (#1616): claims made at once take each row once, and serve the tenants in turn",
      run: async ({ first, second }) => {
        await queue.fill(first, rowsOf("A", 8, 0), rowsOf("B", 8, 20));

        const claimed = await queue.atOnce([first, second], 8, ROUND_ROBIN);

        expect(claimed).toEqual(["A-1", "A-2", "A-3", "A-4", "B-1", "B-2", "B-3", "B-4"]);
      },
    },
    {
      name: "fair claim (#1616): claims made at once charge their tenant each: none of the charges is lost",
      run: async ({ first, second }) => {
        await queue.fill(first, rowsOf("A", 6, 0), rowsOf("C", 6, 100));
        // C first, three times while A waits: it is then at 3 charges, one ahead of the system's virtual time
        const without = (tenant: string) => ({ ...ROUND_ROBIN, excludeTenantIds: [tenant] });
        expect(await queue.claims(first, 3, without("A"))).toBe("C-1 C-2 C-3");
        // A starts at 2 and is charged three more at once: it is at 5
        expect(await queue.atOnce([first, second], 3, without("C"))).toEqual(["A-1", "A-2", "A-3"]);

        // had one charge been lost, A would be level with C or behind it, and the longer waiting
        expect(await queue.claims(first, 3, ROUND_ROBIN)).toBe("C-4 A-4 C-5");
      },
    },
  ];
}

/** Every case of the cap and of claims made at once, over the queue `subject` gives. */
export const queueFairnessCapCases = <TStore>(
  subject: FairnessSubject<TStore>,
  queue: Queue<TStore>,
): readonly ContractCase<TStore>[] => [
  ...capCases(subject, queue),
  ...placeCases(subject, queue),
  ...lateMarkCases(subject, queue),
  ...concurrentCases(subject, queue),
];
