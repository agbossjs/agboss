import { describe, expect, it } from "vitest";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record-status.js";
import type { ErasureContractTarget, ErasureStores } from "./erasure-data.js";
import { inWorld, type Case } from "./erasure-world.js";
import { streamDelta } from "./execution-stream-data.js";
import { queuedRoot } from "./queued-root.js";

/**
 * The rows an erasure left behind: a tree whose fence is marked erased (`markErased`) while its rows in the root queue and the
 * streams are still there — an instance of a release that knows neither store erased it during a rollout. The sweeps of the two
 * stores (`deleteExpiredBefore`, `deleteExpired`) finish the job, whatever cutoff they are given: a root without a business key goes,
 * one with a key stays as a tombstone with no payload, a stream goes; a tree that is not erased keeps all of its rows. Read in
 * the backend's own rows, on the stores of the set's erasure target.
 */

const GONE_TEXT = "content-of-an-erased-tree";
const KEPT_TEXT = "content-of-a-live-tree";
const LONG_AGO = new Date(0);
const TENANT = "default";
const DIGEST = "d".repeat(64);

/** A case: its name, the store it reads beside the leases, its body. */
interface FinishedCase {
  readonly name: string;
  readonly needs: "rootQueue" | "executionStreams";
  readonly run: (world: Case) => Promise<void>;
}

/** A store the case needs; a case without it was skipped before. */
function storeOf<TKey extends FinishedCase["needs"]>(
  world: Case,
  key: TKey,
): NonNullable<ErasureStores[TKey]> {
  const store = world.world.stores[key];
  if (store === undefined || store === null) throw new Error(`the world has no ${key}`);
  return store;
}

/** How many of the backend's rows hold `text`. */
const rowsWith = async (world: Case, text: string): Promise<number> =>
  (await world.world.rawRows()).filter((row) =>
    Object.values(row.cells).some((cell) => cell.includes(text)),
  ).length;

const markErased = async (world: Case, rootExecutionId: string): Promise<void> => {
  await world.world.stores.leases.markErased({ tenantId: TENANT, rootExecutionId });
};

const rootOf = (id: string, text: string, key?: string) =>
  queuedRoot(id, {
    threadId: `thread-of-${id}`,
    payload: JSON.stringify({ input: { text } }),
    ...(key === undefined
      ? {}
      : { idempotencyKeyDigest: key, fingerprint: "f".repeat(64), idempotencyExpiresAt: null }),
  });

const CASES: readonly FinishedCase[] = [
  {
    name: "the root queue's sweep erases the rows of erased trees whatever its cutoff, and no other row",
    needs: "rootQueue",
    run: async (world) => {
      const queue = storeOf(world, "rootQueue");
      await queue.enqueue(rootOf("r-keyed", GONE_TEXT, DIGEST));
      await queue.enqueue(rootOf("r-plain", GONE_TEXT));
      await queue.enqueue(rootOf("r-live", KEPT_TEXT));
      await markErased(world, "r-keyed");
      await markErased(world, "r-plain");
      expect(await rowsWith(world, GONE_TEXT)).toBe(2);

      expect(await queue.deleteExpiredBefore(LONG_AGO), "the rows it erased are counted").toBe(2);

      expect(await rowsWith(world, GONE_TEXT)).toBe(0);
      expect(await queue.findByTenantIdAndExecutionId(TENANT, "r-plain")).toBeUndefined();
      expect(await queue.findByTenantIdAndExecutionId(TENANT, "r-keyed")).toMatchObject({
        payload: null,
        erased: true,
        status: ExecutionRecordStatus.Cancelled,
        idempotencyKeyDigest: DIGEST,
      });
      expect(await rowsWith(world, KEPT_TEXT)).toBe(1);
      expect(await queue.findByTenantIdAndExecutionId(TENANT, "r-live")).toMatchObject({
        status: ExecutionRecordStatus.Queued,
      });
      expect(await queue.deleteExpiredBefore(LONG_AGO), "a second sweep finds nothing").toBe(0);
    },
  },
  {
    name: "the streams' sweep erases the streams of erased trees whatever its cutoff and whoever has ended, and no other stream",
    needs: "executionStreams",
    run: async (world) => {
      const streams = storeOf(world, "executionStreams");
      const append = (rootExecutionId: string, text: string) => {
        const tree = {
          tenantId: TENANT,
          rootExecutionId,
          threadId: `thread-of-${rootExecutionId}`,
        };
        return streams.appendBatch(
          tree,
          [1, 2].map((part) => streamDelta(tree, `${text}-${String(part)}`)),
          { maxEventsPerTree: 10 },
        );
      };
      await append("s-gone", GONE_TEXT);
      await append("s-live", KEPT_TEXT);
      await markErased(world, "s-gone");
      const kept = await rowsWith(world, KEPT_TEXT);
      expect(await rowsWith(world, GONE_TEXT)).toBeGreaterThan(0);
      const nobodyEnded = () => false;

      expect(await streams.deleteExpired(LONG_AGO, nobodyEnded), "one stream is counted").toBe(1);

      expect(await rowsWith(world, GONE_TEXT)).toBe(0);
      // the head names the thread: it goes with the events
      expect(await rowsWith(world, "thread-of-s-gone")).toBe(0);
      expect(await rowsWith(world, KEPT_TEXT)).toBe(kept);
      expect(
        (await streams.readAfter({ tenantId: TENANT, rootExecutionId: "s-live" }, 0, 10))?.events,
      ).toHaveLength(2);
      expect(await streams.deleteExpired(LONG_AGO, nobodyEnded), "a second sweep").toBe(0);
    },
  },
];

/** The cases, each run on a new world of `target`; `skip` is called with the reason when the world lacks the store. */
export const erasedTreesFinishedCases = (
  target: ErasureContractTarget,
): readonly {
  readonly name: string;
  readonly run: (skip: (reason: string) => void) => Promise<void>;
}[] =>
  CASES.map((one) => ({
    name: one.name,
    run: (skip) =>
      inWorld(target, async (world) => {
        if (world.world.stores[one.needs] === undefined)
          skip(`the erasure target's world has no ${one.needs}`);
        else await one.run(world);
      }),
  }));

/** Registers `rows of erased trees (<name>)`: what the sweeps finish of an erasure that did not reach their rows. */
export function erasedTreesFinishedContract(target: ErasureContractTarget): void {
  describe(`rows of erased trees (${target.name})`, () => {
    for (const one of erasedTreesFinishedCases(target))
      it(one.name, async (context) => {
        await one.run((reason) => {
          context.skip(reason);
        });
      });
  });
}
