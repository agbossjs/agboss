import { ExecutionError } from "../../core/error-families/run-errors.js";
import { IdempotencyError } from "../../core/error-families/effect-errors.js";
import { effectKeyForTesting } from "./effect-key.js";
import { expect } from "vitest";
import {} from "../../app/lease-lost.js";
import type { EffectKey } from "../../infrastructure/fenced-effect.repository.js";
import { OutboundCallStatus } from "../../infrastructure/outbound-call.repository.js";
import { hours, seconds } from "../../units/index.js";
import type { ContractGroup } from "./define.js";
import { keyOf, leaseOf, rejectionOf } from "./fenced-effect-data.js";
import {
  intentOf,
  listedOf,
  ownAttemptOf,
  recorded,
  type OutboundCallCase,
  type OutboundCallTarget,
} from "./outbound-call-data.js";

/**
 * The outbound-call contract's refusals (#505 AC5): every fenced method of a stale token, a
 * released or an expired lease is refused with `ExecutionError.Fenced` and changes nothing; the
 * listings by tree and by status; the retention cutoff, which never removes a pending intent.
 */

/** A fenced method by its name, called with `key`. */
export type FencedCall = readonly [
  string,
  (stores: OutboundCallTarget, key: EffectKey) => Promise<unknown>,
];

/** Each fenced method, called with `key`. */
const FENCED_CALLS: readonly FencedCall[] = [
  ["findByKey", (stores, key) => stores.calls.findByKey(key)],
  [
    "saveIfAbsent",
    (stores, key) =>
      stores.calls.saveIfAbsent(effectKeyForTesting(key, { name: "other" }), intentOf(key)),
  ],
  [
    "markPending",
    (stores, key) =>
      stores.calls.markPending(
        key,
        { status: OutboundCallStatus.Pending, attempt: 1, attemptOwner: "owner-1" },
        { attempt: 2, attemptOwner: "owner-2" },
      ),
  ],
  ["markCompleted", (stores, key) => stores.calls.markCompleted(key, "owner-1", '"zombie"', null)],
  [
    "markFailed",
    (stores, key) =>
      stores.calls.markFailed(
        key,
        "owner-1",
        { name: "Error", code: "Error", message: "zombie" },
        null,
      ),
  ],
  ["findByKeyAndAttemptOwner", ownAttemptOf],
];

/** Each fenced method (#1689: the late writes after the GC call them too). */
export const fencedCalls = (): readonly FencedCall[] => FENCED_CALLS;

const staleTokenRefused = ([method, call]: (typeof FENCED_CALLS)[number]): OutboundCallCase => ({
  name: `AC5: ${method} with a token below the lease's after a takeover is refused and changes nothing`,
  isFencing: true,
  run: async ({ clock, first, second }) => {
    const old = await leaseOf(first, "execution-1", seconds(30));
    await recorded(first, keyOf(old));
    await clock.advance(seconds(31));
    const taken = await leaseOf(second, "execution-1", seconds(30));
    await second.calls.findByKey(keyOf(taken));

    const refused = await rejectionOf(call(first, keyOf(old)));

    expect(refused).toBeInstanceOf(ExecutionError.Fenced);
    expect(refused).toMatchObject({ token: 1, observedToken: 2 });
    expect(await second.calls.findByKey(keyOf(taken))).toMatchObject({
      status: OutboundCallStatus.Pending,
      attempt: 1,
      token: 1,
    });
    expect(await second.calls.findByKey(keyOf(taken, "other"))).toBeUndefined();
  },
});

const releasedRefused: OutboundCallCase = {
  name: "AC5: a released lease is refused before anything is recorded",
  isFencing: true,
  run: async ({ first }) => {
    const lease = await leaseOf(first);
    await first.leases.release(lease);

    const refused = await rejectionOf(
      first.calls.saveIfAbsent(keyOf(lease), intentOf(keyOf(lease))),
    );

    expect(refused).toBeInstanceOf(ExecutionError.Fenced);
    expect(await listedOf(first)).toEqual([]);
  },
};

const expiredRefused: OutboundCallCase = {
  name: "AC5: an expired lease nobody took yet is refused too",
  isFencing: true,
  run: async ({ clock, first }) => {
    const lease = await leaseOf(first, "execution-1", seconds(30));
    await clock.advance(seconds(31));

    const refused = await rejectionOf(first.calls.findByKey(keyOf(lease)));

    expect(refused).toBeInstanceOf(ExecutionError.Fenced);
  },
};

const listedByTree: OutboundCallCase = {
  name: "AC4: the calls of one tree in the order recorded — another tree's and another tenant's apart",
  run: async ({ first, second }) => {
    const tree = await leaseOf(first, "execution-1");
    const other = await leaseOf(first, "execution-2");
    const tenant = await leaseOf(first, "execution-1", hours(1), "acme");
    await recorded(first, keyOf(tree, "charge"));
    await recorded(first, keyOf(other, "charge"));
    await recorded(second, keyOf(tree, "notify"));
    await recorded(first, keyOf(tenant, "charge"));

    const calls = await second.calls.findAllByTenantIdAndRootExecutionId("default", "execution-1");

    expect(calls.map((call) => call.name)).toEqual(["charge", "notify"]);
  },
};

const listedByStatus: OutboundCallCase = {
  name: "AC3: a tenant's pending calls — the completed and failed ones apart",
  run: async ({ first }) => {
    const lease = await leaseOf(first);
    for (const name of ["pending", "completed", "failed"])
      await recorded(first, keyOf(lease, name));
    await first.calls.markCompleted(keyOf(lease, "completed"), "owner-1", "{}", null);
    await first.calls.markFailed(
      keyOf(lease, "failed"),
      "owner-1",
      {
        name: "Error",
        code: "Error",
        message: "no",
      },
      null,
    );

    const pending = await listedOf(first);
    const failed = await listedOf(first, OutboundCallStatus.Failed);

    expect(pending.map((call) => call.name)).toEqual(["pending"]);
    expect(failed.map((call) => call.name)).toEqual(["failed"]);
    expect(await listedOf(first, OutboundCallStatus.Pending, "acme")).toEqual([]);
  },
};

const retentionKeepsPending: OutboundCallCase = {
  name: "the expiry on the Clock removes ended intents whose expiry has come and never a pending one",
  run: async ({ clock, first, second }) => {
    const lease = await leaseOf(first, "execution-1", hours(100));
    for (const name of ["pending", "early", "late"]) await recorded(first, keyOf(lease, name));
    const inAnHour = () => new Date(clock.now().getTime() + hours(1));
    await first.calls.markCompleted(keyOf(lease, "early"), "owner-1", "{}", inAnHour());
    await clock.advance(hours(2));
    await first.calls.markFailed(
      keyOf(lease, "late"),
      "owner-1",
      { name: "Error", code: "Error", message: "no" },
      inAnHour(),
    );

    await second.calls.deleteExpired(clock.now());

    const left = await first.calls.findAllByTenantIdAndRootExecutionId("default", "execution-1");
    expect(left.map((call) => call.name)).toEqual(["pending", "late"]);
  },
};

const badNameRefused: OutboundCallCase = {
  name: "#508: a key built by hand with an invalid name (a ':', empty, above 100) is refused at every method — IdempotencyError.InvalidName, nothing written",
  run: async ({ first }) => {
    const lease = await leaseOf(first);
    for (const name of ["charge:twice", "", "x".repeat(101)]) {
      const key = effectKeyForTesting(keyOf(lease), { name });
      const calls = [
        first.calls.findByKey(key),
        first.calls.saveIfAbsent(key, intentOf(key)),
        ...FENCED_CALLS.slice(2).map(([, call]) => call(first, key)),
      ];
      for (const call of calls)
        expect(await rejectionOf(call)).toBeInstanceOf(IdempotencyError.InvalidName);
    }
    expect(await first.calls.findAllByTenantIdAndRootExecutionId("default", "execution-1")).toEqual(
      [],
    );
  },
};

/** The fencing refusals. */
export const outboundRefusalCases = (): ContractGroup<OutboundCallTarget> => ({
  title: "refusals",
  cases: [...FENCED_CALLS.map(staleTokenRefused), releasedRefused, expiredRefused, badNameRefused],
});

/** The listings and the retention. */
export const outboundListingCases = (): ContractGroup<OutboundCallTarget> => ({
  title: "listings and retention",
  cases: [listedByTree, listedByStatus, retentionKeepsPending],
});
