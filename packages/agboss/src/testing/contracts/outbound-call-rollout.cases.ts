import { expect } from "vitest";
import { EffectErasedError } from "../../core/erasure-errors.js";
import type { ExecutionLease } from "../../infrastructure/execution-lease.repository.js";
import type { EffectKey } from "../../infrastructure/fenced-effect.repository.js";
import { OutboundCallStatus } from "../../infrastructure/outbound-call.repository.js";
import { minutes } from "../../units/index.js";
import type { ContractGroup } from "./define.js";
import { effectKeyForTesting } from "./effect-key.js";
import { keyOf, leaseOf, rejectionOf } from "./fenced-effect-data.js";
import {
  intentOf,
  listedOf,
  recorded,
  type OutboundCallCase,
  type OutboundCallTarget,
} from "./outbound-call-data.js";
import {
  digestsAt,
  eraseDefaultTenant,
  ROLLOUT_NEIGHBOURS,
  RolloutStep,
} from "./secret-rollout-data.js";

/**
 * The outbound-call contract while an `idempotencySecret` is replaced instance by instance (#1628): one business key is one
 * intent for every two neighbouring steps — a second intent is a second send — and an intent recorded under the previous
 * secret's digest is settled, tried again, removed and erased as one under the current.
 */

const { Prepared, Rotated } = RolloutStep;

/** The key of `lease`'s step under the business key `order`, as an instance at `step` makes it. */
const keyAt = (step: RolloutStep, lease: ExecutionLease, order?: string): EffectKey => {
  const { current, previous } = digestsAt(step, order);
  return effectKeyForTesting(keyOf(lease), {
    businessKey: current,
    fingerprint: "fingerprint-a",
    ...(previous === undefined ? {} : { previousBusinessKey: previous }),
  });
};

const bothLooked = (one: RolloutStep, other: RolloutStep): OutboundCallCase => ({
  name: `#1628: one intent in a secret's rollout, both looked and found none: ${one}, then ${other}`,
  run: async ({ first, second }) => {
    const a = keyAt(one, await leaseOf(first, "execution-1"));
    const b = keyAt(other, await leaseOf(second, "execution-2"));
    expect(await first.calls.findByKey(a)).toBeUndefined();
    expect(await second.calls.findByKey(b)).toBeUndefined();

    expect(await first.calls.saveIfAbsent(a, intentOf(a))).toBe(true);
    expect(await second.calls.saveIfAbsent(b, intentOf(b))).toBe(false);

    expect(await second.calls.findByKey(b)).toMatchObject({ rootExecutionId: "execution-1" });
  },
});

/** The keys of the racing case: enough that two stores in opposite orders would block each other. */
const RACED_KEYS = 8;

const atOnce = (one: RolloutStep, other: RolloutStep): OutboundCallCase => ({
  name: `#1628: one intent for each of many keys in a secret's rollout, at the same moment: ${one}, and ${other}`,
  run: async ({ first, second }) => {
    const [a, b] = [await leaseOf(first, "execution-1"), await leaseOf(second, "execution-2")];
    const save = (stores: OutboundCallTarget, key: EffectKey) =>
      stores.calls.saveIfAbsent(key, intentOf(key));

    const saved = await Promise.all(
      Array.from({ length: RACED_KEYS }, (_, at) => `order:${String(at)}`).map((order) =>
        Promise.all([save(first, keyAt(one, a, order)), save(second, keyAt(other, b, order))]),
      ),
    );

    expect(saved.map((pair) => pair.filter(Boolean).length)).toEqual(saved.map(() => 1));
  },
});

/** An intent recorded at `Prepared`, and the key an instance at `Rotated` has for it. */
async function recordedBefore(first: OutboundCallTarget, second: OutboundCallTarget) {
  await recorded(first, keyAt(Prepared, await leaseOf(first, "execution-1")));
  return keyAt(Rotated, await leaseOf(second, "execution-2"));
}

const completedAfter: OutboundCallCase = {
  name: "#1628: an intent under the previous secret's digest is completed, replays and goes at its expiry",
  run: async ({ clock, first, second }) => {
    const key = await recordedBefore(first, second);
    const expiresAt = new Date(clock.now().getTime() + minutes(5));

    expect(await second.calls.markCompleted(key, "owner-1", '"paid"', expiresAt)).toBe(true);

    expect(await second.calls.findByKey(key)).toMatchObject({
      status: OutboundCallStatus.Completed,
      result: '"paid"',
    });
    expect(await second.calls.deleteExpired(expiresAt)).toBe(1);
    expect(await second.calls.findByKey(key)).toBeUndefined();
  },
};

const failedAfter: OutboundCallCase = {
  name: "#1628: an intent under the previous secret's digest is failed, then pending again for a new attempt",
  run: async ({ first, second }) => {
    const key = await recordedBefore(first, second);
    const failure = { name: "Declined", code: "declined", message: "no" };
    const failed = { status: OutboundCallStatus.Failed, attempt: 1, attemptOwner: "owner-1" };
    const claim = { attempt: 2, attemptOwner: "owner-2" };

    expect(await second.calls.markFailed(key, "owner-1", failure, null)).toBe(true);
    expect(await second.calls.markPending(key, failed, claim)).toBe(true);

    expect(await second.calls.findByKey(key)).toMatchObject({
      status: OutboundCallStatus.Pending,
      ...claim,
    });
  },
};

const erasedBefore: OutboundCallCase = {
  name: "#1628, #1471: an intent erased under the previous secret's digest is refused with EffectErasedError, never recorded again",
  run: async ({ first, second }) => {
    const key = await recordedBefore(first, second);
    await eraseDefaultTenant(first.calls);

    expect(await rejectionOf(second.calls.findByKey(key))).toBeInstanceOf(EffectErasedError);
    // a store refuses the save or answers that there is one: it never records a second
    const saved = await second.calls.saveIfAbsent(key, intentOf(key)).catch((error: unknown) => {
      if (error instanceof EffectErasedError) return false;
      throw error;
    });
    expect(saved).toBe(false);
  },
};

/** A text of a person in a call: an erasure leaves it nowhere. */
const PERSONAL = "ada@example.com";

const erasedStaysListed: OutboundCallCase = {
  name: "#1471: an erased intent still pending is listed by its status and by its root, with its step and attempt and none of its texts — a call of unknown outcome stays visible; an erased failure keeps its code",
  run: async ({ first, second }) => {
    const lease = await leaseOf(first, "execution-1");
    const [open, failed] = [keyOf(lease, "open"), keyOf(lease, "failed")];
    for (const key of [open, failed])
      await recorded(first, key, { request: JSON.stringify({ to: PERSONAL }) });
    const failure = { name: "Declined", code: "declined", message: `no card of ${PERSONAL}` };
    await first.calls.markFailed(failed, "owner-1", failure, null);

    await eraseDefaultTenant(first.calls);

    const pending = await listedOf(second, OutboundCallStatus.Pending);
    expect(pending).toMatchObject([
      { name: "open", status: OutboundCallStatus.Pending, attempt: 1, workflow: "charge-workflow" },
    ]);
    expect(await listedOf(second, OutboundCallStatus.Failed)).toMatchObject([
      { name: "failed", failure: { code: "declined", message: "" } },
    ]);
    const ofRoot = await second.calls.findAllByTenantIdAndRootExecutionId("default", "execution-1");
    expect(ofRoot.map((call) => call.name)).toEqual(["open", "failed"]);
    expect(JSON.stringify([pending, ofRoot])).not.toContain(PERSONAL);
  },
};

/** The cases of an outbound call in a secret's rollout, and of an erased one. */
export const outboundRolloutCases = (): ContractGroup<OutboundCallTarget> => ({
  title: "business keys while the idempotency secret is replaced, and erased intents",
  cases: [
    ...ROLLOUT_NEIGHBOURS.flatMap(([one, other]) => [bothLooked(one, other), atOnce(one, other)]),
    completedAfter,
    failedAfter,
    erasedBefore,
    erasedStaysListed,
  ],
});
