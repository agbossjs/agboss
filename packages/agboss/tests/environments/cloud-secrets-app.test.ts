/**
 * #1619 AC1 and AC2 through `createApp`: an application that binds its secrets starts on the store's, rotates them and stops
 * the timers at close.
 */
import { describe, expect, it } from "vitest";
import { builtApplicationOf } from "../../src/application/create-app.js";
import { TEST_IDEMPOTENCY_KEYS } from "../../src/application/idempotency-key.js";
import { TEST_PSEUDONYM_KEY } from "../../src/pii/application-key.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { minutes, seconds } from "../../src/units/index.js";
import {
  CloudSecretsApplication,
  KeyHolder,
  OwnClockApplication,
  ownClock,
  store,
} from "./fixtures/cloud/cloud.application.js";

const built = {
  processEnv: { AGBOSS_IDEMPOTENCY_SECRET: "test-idempotency-secret" },
  handleSignals: false,
};
const seams = { idempotencyTestKeys: TEST_IDEMPOTENCY_KEYS, piiTestKey: TEST_PSEUDONYM_KEY };

describe("#1619: an application that binds its secrets", () => {
  it("starts on the store's secret with the process variable unset, rotates it, and stops its timers at close", async () => {
    store.held = { "prod/api-key": "v1" };
    store.asked = 0;
    store.isDown = false;
    const clock = new VirtualClock();
    const { app } = await builtApplicationOf(CloudSecretsApplication, built, {
      ...seams,
      clock,
    });
    const key = app.resolve(KeyHolder).key;

    expect(key.reveal()).toBe("v1");
    store.held["prod/api-key"] = "v2";
    await clock.advance(seconds(5));
    expect(key.reveal()).toBe("v2");

    store.isDown = true;
    await clock.advance(seconds(5));
    expect(key.reveal()).toBe("v2");

    await app.close();
    const asked = store.asked;
    store.isDown = false;
    await clock.advance(minutes(10));
    expect(store.asked).toBe(asked);
  });

  it("refuses to start, naming the key and the store, when the store has not the secret", async () => {
    store.held = {};
    store.isDown = false;
    const failure = await builtApplicationOf(CloudSecretsApplication, built, seams).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect((failure as Error).message).toBe(
      "[environment.secret-fetch-failed] apiKey: fake store answered an error for prod/api-key",
    );
  });
});

describe("#1619: the refresh follows the application's own Clock", () => {
  it("is scheduled on the Clock the application lists, not the system's", async () => {
    store.held = { "prod/api-key": "v1" };
    store.asked = 0;
    store.isDown = false;
    const { app } = await builtApplicationOf(OwnClockApplication, built, seams);
    const key = app.resolve(KeyHolder).key;
    expect(store.asked).toBe(1);

    store.held["prod/api-key"] = "v2";
    await ownClock.advance(seconds(5));

    expect(store.asked).toBe(2);
    expect(key.reveal()).toBe("v2");
    await app.close();
    await ownClock.advance(minutes(10));
    expect(store.asked).toBe(2);
  });
});
