import { expect } from "vitest";
import { OutboundCallStatus } from "../../infrastructure/outbound-call.repository.js";
import { seconds } from "../../units/index.js";
import type { ContractGroup } from "./define.js";
import { keyOf, leaseOf } from "./fenced-effect-data.js";
import {
  intentOf,
  recorded,
  type OutboundCallCase,
  type OutboundCallTarget,
} from "./outbound-call-data.js";

/** The outbound-call contract's writes (#505): record, read back, complete, fail, send again. */

const FAILURE = { name: "PaymentDeclinedError", code: "PaymentDeclinedError", message: "declined" };

const savedThenFound: OutboundCallCase = {
  name: "save, then find: the intent is Pending with its fields, the tenant, the name and the token, as the other instance reads it",
  run: async ({ clock, first, second }) => {
    const key = keyOf(await leaseOf(first));

    const isSaved = await first.calls.saveIfAbsent(key, intentOf(key));
    const found = await second.calls.findByKey(key);

    expect(isSaved).toBe(true);
    expect(found).toEqual({
      ...intentOf(key),
      tenantId: "default",
      name: "charge",
      status: OutboundCallStatus.Pending,
      token: 1,
      leaseExecutionId: "execution-1",
      recordedAt: clock.now().toISOString(),
      // #658: its first attempt started when it was recorded, read now — on the store's clock
      attemptStartedAt: clock.now().toISOString(),
      firstAttemptStartedAt: clock.now().toISOString(),
      readAt: clock.now().toISOString(),
    });
  },
};

const unknownKeyMissing: OutboundCallCase = {
  name: "find of a key never recorded: undefined",
  run: async ({ first }) => {
    const key = keyOf(await leaseOf(first));

    expect(await first.calls.findByKey(key)).toBeUndefined();
  },
};

const duplicateRefused: OutboundCallCase = {
  name: "a second save of one key is refused (false) and the first intent is kept",
  run: async ({ first, second }) => {
    const key = keyOf(await leaseOf(first));
    await recorded(first, key);

    const isSaved = await second.calls.saveIfAbsent(key, intentOf(key, { request: "{}" }));

    expect(isSaved).toBe(false);
    expect((await first.calls.findByKey(key))?.request).toBe(intentOf(key).request);
  },
};

const completed: OutboundCallCase = {
  name: "markCompleted: Completed with its result and endedAt",
  run: async ({ clock, first, second }) => {
    const key = keyOf(await leaseOf(first));
    await recorded(first, key);

    await first.calls.markCompleted(key, "owner-1", '{"receipt":"r1"}', null);

    expect(await second.calls.findByKey(key)).toMatchObject({
      status: OutboundCallStatus.Completed,
      result: '{"receipt":"r1"}',
      endedAt: clock.now().toISOString(),
    });
  },
};

const failed: OutboundCallCase = {
  name: "markFailed: Failed with the error's name, code and message, and endedAt",
  run: async ({ clock, first }) => {
    const key = keyOf(await leaseOf(first));
    await recorded(first, key);

    await first.calls.markFailed(key, "owner-1", FAILURE, null);

    expect(await first.calls.findByKey(key)).toMatchObject({
      status: OutboundCallStatus.Failed,
      failure: FAILURE,
      endedAt: clock.now().toISOString(),
    });
  },
};

const pendingAgain: OutboundCallCase = {
  name: "markPending after a failure: Pending again at the next attempt, its failure and endedAt gone",
  run: async ({ first }) => {
    const key = keyOf(await leaseOf(first));
    await recorded(first, key);
    await first.calls.markFailed(key, "owner-1", FAILURE, null);

    const isMoved = await first.calls.markPending(
      key,
      { status: OutboundCallStatus.Failed, attempt: 1, attemptOwner: "owner-1" },
      { attempt: 2, attemptOwner: "owner-2" },
    );

    expect(isMoved).toBe(true);
    const found = await first.calls.findByKey(key);
    expect(found).toMatchObject({ status: OutboundCallStatus.Pending, attempt: 2 });
    expect(found?.failure).toBeUndefined();
    expect(found?.endedAt).toBeUndefined();
  },
};

const claimedWithItsDeadlines: OutboundCallCase = {
  name: "#1843 markPending keeps the claim's own timeout and ttl (null: for good); left out of it, those of the attempt before stay",
  run: async ({ first }) => {
    const key = keyOf(await leaseOf(first));
    await first.calls.saveIfAbsent(key, intentOf(key, { timeout: 5000, ttl: 60_000 }));
    const deadlines = [];
    for (const [attempt, own] of [
      [2, { timeout: 60_000, ttl: null }],
      [3, {}],
      [4, { timeout: 1000, ttl: 3000 }],
    ] as const) {
      const status = OutboundCallStatus.Pending;
      const read = { status, attempt: attempt - 1, attemptOwner: `owner-${String(attempt - 1)}` };
      const claim = { attempt, attemptOwner: `owner-${String(attempt)}`, ...own };
      expect(await first.calls.markPending(key, read, claim)).toBe(true);
      const found = await first.calls.findByKey(key);
      deadlines.push([found?.timeout, found?.ttl]);
    }

    expect(deadlines).toEqual([
      [60_000, null],
      [60_000, null],
      [1000, 3000],
    ]);
  },
};

const claimedWithItsRequest: OutboundCallCase = {
  name: "#1910 markPending keeps the claim's own request; left out of it, the one recorded before stays",
  run: async ({ first }) => {
    const key = keyOf(await leaseOf(first));
    await recorded(first, key);
    await first.calls.markFailed(key, "owner-1", FAILURE, null);
    const request = JSON.stringify({ orderId: "order-7", amountUsd: 10, signedBy: "new-name" });
    const failed = { status: OutboundCallStatus.Failed, attempt: 1, attemptOwner: "owner-1" };
    const sent = { status: OutboundCallStatus.Pending, attempt: 2, attemptOwner: "owner-2" };

    await first.calls.markPending(key, failed, { attempt: 2, attemptOwner: "owner-2", request });
    expect(await first.calls.findByKey(key)).toMatchObject({ ...sent, request });
    await first.calls.markPending(key, sent, { attempt: 3, attemptOwner: "owner-3" });
    expect(await first.calls.findByKey(key)).toMatchObject({ attempt: 3, request });
  },
};

const newerHolderReads: OutboundCallCase = {
  name: "the holder of a newer lease reads the intent recorded under the older token, and its writes carry the newer token",
  run: async ({ clock, first, second }) => {
    const old = await leaseOf(first, "execution-1", seconds(30));
    await recorded(first, keyOf(old));
    await clock.advance(seconds(31));
    const taken = await leaseOf(second, "execution-1", seconds(30));

    const found = await second.calls.findByKey(keyOf(taken));
    await second.calls.markCompleted(keyOf(taken), "owner-1", "{}", null);

    expect(found).toMatchObject({ status: OutboundCallStatus.Pending, token: 1 });
    expect(await second.calls.findByKey(keyOf(taken))).toMatchObject({ token: 2 });
  },
};

const namesApart: OutboundCallCase = {
  name: "two names of one step are two intents",
  run: async ({ first }) => {
    const lease = await leaseOf(first);
    await recorded(first, keyOf(lease, "charge"));
    await recorded(first, keyOf(lease, "notify"));

    await first.calls.markCompleted(keyOf(lease, "charge"), "owner-1", "{}", null);

    expect((await first.calls.findByKey(keyOf(lease, "notify")))?.status).toBe(
      OutboundCallStatus.Pending,
    );
  },
};

const raceOneSave: OutboundCallCase = {
  name: "two instances save one key at once: exactly one is recorded",
  run: async ({ first, second }) => {
    const key = keyOf(await leaseOf(first));

    const saves = await Promise.all([
      first.calls.saveIfAbsent(key, intentOf(key, { request: '"first"' })),
      second.calls.saveIfAbsent(key, intentOf(key, { request: '"second"' })),
    ]);

    expect(saves.filter(Boolean)).toHaveLength(1);
    const found = await first.calls.findByKey(key);
    expect(found?.request).toBe(saves[0] ? '"first"' : '"second"');
  },
};

/** The writes and reads of one key. */
export const outboundWriteCases = (): ContractGroup<OutboundCallTarget> => ({
  title: "writes",
  cases: [
    savedThenFound,
    unknownKeyMissing,
    duplicateRefused,
    completed,
    failed,
    pendingAgain,
    claimedWithItsDeadlines,
    claimedWithItsRequest,
    newerHolderReads,
    namesApart,
    raceOneSave,
  ],
});
