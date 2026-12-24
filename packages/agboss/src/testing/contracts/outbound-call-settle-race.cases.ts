import { expect } from "vitest";
import type { EffectKey } from "../../infrastructure/fenced-effect.repository.js";
import { OutboundCallStatus } from "../../infrastructure/outbound-call.repository.js";
import type { ContractGroup } from "./define.js";
import { effectKeyForTesting } from "./effect-key.js";
import { keyOf, leaseOf } from "./fenced-effect-data.js";
import { recorded, type OutboundCallCase, type OutboundCallTarget } from "./outbound-call-data.js";
import { PENDING } from "./outbound-call-race.cases.js";
import { FAILURE, sentBy, settlingOf } from "./outbound-call-settle-data.js";

/** The races of the outbound-call contract's settlements (#1843): whatever ends or moves a pending call, one change wins. */

/** Round `round`'s key, its call recorded. */
async function pendingRound(
  stores: OutboundCallTarget,
  key: EffectKey,
  round: number,
): Promise<EffectKey> {
  const own = effectKeyForTesting(key, { name: `charge-${String(round)}` });
  await recorded(stores, own);
  return own;
}

/** What races an operator's settlement of a pending call: each may end it or move it on. */
const RIVALS: readonly (readonly [
  string,
  (stores: OutboundCallTarget, key: EffectKey) => Promise<boolean>,
])[] = [
  [
    "another operator's",
    ({ calls }, key) =>
      calls.settle(
        settlingOf(key, { ending: { status: OutboundCallStatus.Completed, result: '"r"' } }),
      ),
  ],
  [
    "the attempt's answer or a reconciliation (markCompleted)",
    ({ calls }, key) => calls.markCompleted(key, "owner-1", '"r"', null),
  ],
  [
    "the attempt's failure (markFailed)",
    ({ calls }, key) => calls.markFailed(key, "owner-1", { ...FAILURE, code: "declined" }, null),
  ],
  [
    "a new attempt (markPending)",
    ({ calls }, key) => calls.markPending(key, PENDING, { attempt: 2, attemptOwner: "owner-2" }),
  ],
];

const settleRaced = ([what, rival]: (typeof RIVALS)[number], rounds: number): OutboundCallCase => ({
  name: `#1843 settle racing ${what}, round after round: exactly one changes the call`,
  run: async ({ first, second }) => {
    const lease = await leaseOf(first);
    for (let round = 0; round < rounds; round += 1) {
      const key = await pendingRound(first, keyOf(lease), round);
      const settle = () => second.calls.settle(settlingOf(key));
      const race = () => rival(first, key);

      const [one, two] = await Promise.all(
        round % 2 === 0 ? [settle(), race()] : [race(), settle()],
      );

      const isSettled = round % 2 === 0 ? one : two;
      expect([one, two].filter(Boolean)).toHaveLength(1);
      const found = await sentBy(second, key);
      expect(found?.failure?.code === FAILURE.code).toBe(isSettled);
    }
  },
});

/** The settlement's races. */
export const outboundSettleRaceCases = (rounds: number): ContractGroup<OutboundCallTarget> => ({
  title: "a settlement's races",
  cases: RIVALS.map((rival) => settleRaced(rival, rounds)),
});
