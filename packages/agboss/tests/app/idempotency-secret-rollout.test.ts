/**
 * A rolling change of the idempotency secret, two instances on one SQLite file at a time: one business key is
 * charged and booked once whichever instance is asked first, when the secret is rolled out in two steps — first the
 * new one as the previous (`RotationPrepared`), then swapped (`RotationDuring`). A direct swap is not safe: an
 * instance that knows the old secret alone does not find what a new one stored, and pays again. Nor does one that
 * knows the new secret alone find what is stored under the old one, a call still pending included.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { IdempotencyRunStatus, OutboundCallSendStatus, type App } from "../../src/index.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { execute } from "../helpers/flow.js";
import { gateway, resetGateway } from "./fixtures/payment-gateway.js";
import {
  BookOrderStart,
  ChargeOrderStart,
  resetRotation,
  rotation,
  RotationAfterApplication,
  RotationBeforeApplication,
  RotationDuringApplication,
  RotationPreparedApplication,
} from "./fixtures/rotation/rotation.application.js";

const folder = mkdtempSync(join(tmpdir(), "agboss-secret-rollout-"));
const files = { count: 0, current: "" };
const opened: App[] = [];

beforeEach(() => {
  files.count += 1;
  files.current = join(folder, `rollout-${String(files.count)}.sqlite`);
  resetGateway();
  resetRotation();
});

afterEach(async () => {
  for (const app of opened.splice(0)) await app.close();
});

afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
});

async function instanceOf(application: Class): Promise<App> {
  const processEnv = {
    ROTATION_SQLITE_PATH: files.current,
    ROTATION_IDEMPOTENCY_KEY_V1: "key-before-the-rotation",
    ROTATION_IDEMPOTENCY_KEY_V2: "key-after-the-rotation",
    ROTATION_OPENROUTER_API_KEY: "sk-unused",
  };
  const app = await createTestAppWith(application, { processEnv });
  opened.push(app);
  return app;
}

const ORDER = { orderId: "42", amountUsd: 10 };
const { Sent, Replayed } = OutboundCallSendStatus;
const { Ran } = IdempotencyRunStatus;

const old = ["the old secret alone", RotationBeforeApplication] as const;
const prepared = ["step 1 (old, the new one as previous)", RotationPreparedApplication] as const;
const removed = ["the new secret alone", RotationAfterApplication] as const;
const swapped = ["step 2 (new, the old one as previous)", RotationDuringApplication] as const;

describe("a rollout of the idempotency secret in two steps", { timeout: 60_000 }, () => {
  it.each([
    [old, prepared],
    [prepared, old],
    [prepared, swapped],
    [swapped, prepared],
  ])("$0.0, then $1.0: charged and booked once", async ([, first], [, second]) => {
    const [one, other] = [await instanceOf(first), await instanceOf(second)];

    for (const app of [one, other]) {
      await execute(app, ChargeOrderStart, ORDER);
      await execute(app, BookOrderStart, ORDER);
    }

    expect(rotation.calls).toEqual([Sent, Replayed]);
    expect(gateway.calls).toHaveLength(1);
    expect(rotation.effects).toEqual([Ran, IdempotencyRunStatus.Replayed]);
  });
});

describe("a direct swap of the idempotency secret", { timeout: 60_000 }, () => {
  it("the old instance first: the new one finds it, charged and booked once", async () => {
    const [before, after] = [await instanceOf(old[1]), await instanceOf(swapped[1])];

    for (const app of [before, after]) {
      await execute(app, ChargeOrderStart, ORDER);
      await execute(app, BookOrderStart, ORDER);
    }

    expect(gateway.calls).toHaveLength(1);
    expect(rotation.effects).toEqual([Ran, IdempotencyRunStatus.Replayed]);
  });

  it("is NOT safe: the new instance first, then one still on the old secret charges again under another wire key and books again", async () => {
    const [before, after] = [await instanceOf(old[1]), await instanceOf(swapped[1])];

    for (const app of [after, before]) {
      await execute(app, ChargeOrderStart, ORDER);
      await execute(app, BookOrderStart, ORDER);
    }

    expect(rotation.calls).toEqual([Sent, Sent]);
    expect(new Set(gateway.calls.map((call) => call.idempotencyKey)).size).toBe(2);
    expect(rotation.effects).toEqual([Ran, Ran]);
  });
});

describe("the old secret removed while a row under it is left", { timeout: 60_000 }, () => {
  it("a pending call is NOT found: the key is sent again under another wire key, the old call stays pending", async () => {
    gateway.failNext = 1; // an error of unknown outcome: the intent stays pending
    const before = await instanceOf(old[1]);
    expect(await execute(before, ChargeOrderStart, ORDER)).toMatchObject({ isHeld: true });
    const after = await instanceOf(removed[1]);

    await execute(after, ChargeOrderStart, ORDER);

    expect(rotation.calls).toEqual([Sent]);
    expect(new Set(gateway.calls.map((call) => call.idempotencyKey)).size).toBe(2);
    expect(gateway.lookups).toEqual([]);
    expect((await after.pendingOutboundCallsOf({ tenantId: "default" })).calls).toHaveLength(1);
  });

  it.each([
    [old, removed],
    [removed, old],
  ])(
    "a swap in one step with no previous secret is NOT safe in either order: $0.0, then $1.0",
    async ([, first], [, second]) => {
      const [one, other] = [await instanceOf(first), await instanceOf(second)];

      for (const app of [one, other]) {
        await execute(app, ChargeOrderStart, ORDER);
        await execute(app, BookOrderStart, ORDER);
      }

      expect(rotation.calls).toEqual([Sent, Sent]);
      expect(new Set(gateway.calls.map((call) => call.idempotencyKey)).size).toBe(2);
      expect(rotation.effects).toEqual([Ran, Ran]);
    },
  );
});
