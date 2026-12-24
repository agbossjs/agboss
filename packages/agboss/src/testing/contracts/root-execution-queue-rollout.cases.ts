import { expect } from "vitest";
import type {
  QueuedRootExecution,
  RootExecutionQueueRepository,
} from "../../infrastructure/root-execution-queue.repository.js";
import type { ContractCase } from "./define.js";
import { keyedRoot, TOMORROW } from "./queued-root.js";
import { digestsAt, ROLLOUT_NEIGHBOURS, type RolloutStep } from "./secret-rollout-data.js";

/** One queued root for one business key while an `idempotencySecret` is replaced instance by instance (#1628). */

type Case = ContractCase<RootExecutionQueueRepository>;

/** The root `id` under the business key `order`, as an instance at `step` saves it; its fingerprint is made with the secret too. */
const rootAt = (step: RolloutStep, id: string, order?: string): QueuedRootExecution => {
  const { current, previous } = digestsAt(step, order);
  return {
    ...keyedRoot(id, current, `print of ${current}`, TOMORROW),
    ...(previous === undefined
      ? {}
      : { previousKeyDigest: previous, previousFingerprint: `print of ${previous}` }),
  };
};

const inTurn = (one: RolloutStep, other: RolloutStep): Case => ({
  name: `#1628: one root in a secret's rollout: ${one}, then ${other}`,
  run: async ({ first, second }) => {
    await first.enqueue(rootAt(one, "r-1"));

    expect(await second.enqueue(rootAt(other, "r-2"))).toMatchObject({
      kind: "replayed",
      row: { executionId: "r-1" },
    });
    expect(await second.findByTenantIdAndExecutionId("default", "r-2")).toBeUndefined();
  },
});

/** The keys of the racing case: enough that two stores in opposite orders would block each other. */
const RACED_KEYS = 8;

const atOnce = (one: RolloutStep, other: RolloutStep): Case => ({
  name: `#1628: one root for each of many keys in a secret's rollout, at the same moment: ${one}, and ${other}`,
  run: async ({ first, second }) => {
    const outcomes = await Promise.all(
      Array.from({ length: RACED_KEYS }, (_, at) => String(at)).map((order) =>
        Promise.all([
          first.enqueue(rootAt(one, `a-${order}`, order)),
          second.enqueue(rootAt(other, `b-${order}`, order)),
        ]),
      ),
    );

    expect(outcomes.map((pair) => pair.map((outcome) => outcome.kind).sort())).toEqual(
      outcomes.map(() => ["enqueued", "replayed"]),
    );
  },
});

/** The cases of a root's business key in a secret's rollout. */
export const rootQueueRolloutCases = (): readonly Case[] =>
  ROLLOUT_NEIGHBOURS.flatMap(([one, other]) => [inTurn(one, other), atOnce(one, other)]);
