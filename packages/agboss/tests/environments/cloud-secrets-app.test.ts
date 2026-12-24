/**
 * #1619 AC1 and AC2 through `createApp`: an application that binds its secrets starts on the store's, rotates them and stops
 * the timers at close.
 */
import { describe, expect, it } from "vitest";
import { builtApplicationOf } from "../../src/application/create-app.js";
import { TEST_IDEMPOTENCY_KEYS } from "../../src/application/idempotency-key.js";
import { TEST_PSEUDONYM_KEY } from "../../src/pii/application-key.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { minutes, seconds } from "../../src/units/index.js";
import {
  CloudSecretsApplication,
  KeyHolder,
  clockLife,
  OwnClockApplication,
  SealingSecretsApplication,
  ownClock,
  seen,
  store,
} from "./fixtures/cloud/cloud.application.js";

const built = {
  processEnv: { AGBOSS_IDEMPOTENCY_SECRET: "test-idempotency-secret" },
  handleSignals: false,
};
const seams = {
  registersBuild: true,
  idempotencyTestKeys: TEST_IDEMPOTENCY_KEYS,
  piiTestKey: TEST_PSEUDONYM_KEY,
};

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

describe("#1619: a profile's bindings are no test's", () => {
  const reset = (): void => {
    store.held = { "prod/api-key": "from-store" };
    store.asked = 0;
    store.isDown = false;
  };
  const processEnv = {
    AGBOSS_IDEMPOTENCY_SECRET: "test-idempotency-secret",
    CLOUD_APP_KEY: "from-process",
  };

  it("a test app reads the process and asks the store nothing, unless it opts in", async () => {
    reset();
    const offline = await createTestAppWith(CloudSecretsApplication, {
      processEnv,
      handleSignals: false,
    });
    expect(offline.resolve(KeyHolder).key.reveal()).toBe("from-process");
    expect(store.asked).toBe(0);
    await offline.close();

    const online = await createTestAppWith(CloudSecretsApplication, {
      processEnv,
      handleSignals: false,
      cloudSecrets: true,
    });
    expect(online.resolve(KeyHolder).key.reveal()).toBe("from-store");
    expect(store.asked).toBe(1);
    await online.close();
  });

  it("a build that is not a test's binds, whatever the process holds", async () => {
    reset();
    const { app } = await builtApplicationOf(
      CloudSecretsApplication,
      { ...built, processEnv },
      seams,
    );
    expect(app.resolve(KeyHolder).key.reveal()).toBe("from-store");
    await app.close();
  });
});

describe("#1619: the stores have a transport of their own", () => {
  it("is secretsFetch, never the model providers' providerFetch", async () => {
    store.held = { "prod/api-key": "v1" };
    store.isDown = false;
    const model: typeof fetch = () =>
      Promise.reject(new Error("a model's stub saw credential traffic"));
    const secrets: typeof fetch = () => Promise.reject(new Error("the stores' own"));

    const own = await builtApplicationOf(
      CloudSecretsApplication,
      { ...built, providerFetch: model, secretsFetch: secrets },
      seams,
    );
    expect(seen.fetch).toBe(secrets);
    await own.app.close();

    const plain = await builtApplicationOf(
      CloudSecretsApplication,
      { ...built, providerFetch: model },
      seams,
    );
    expect(seen.fetch).not.toBe(model);
    await plain.app.close();
  });
});

describe("#1619: the Clock made before the instance belongs to it", () => {
  it("is not destroyed by the close of a rebuilt instance", async () => {
    store.held = { "prod/api-key": "v1" };
    store.isDown = false;
    clockLife.destroyed = 0;
    const base = await builtApplicationOf(OwnClockApplication, built, seams);

    const again = await base.rebuild();
    await again.app.close();
    expect(clockLife.destroyed).toBe(0);

    await base.app.close();
    expect(clockLife.destroyed).toBe(1);
  });

  it("is destroyed when the secrets cannot be fetched", async () => {
    store.held = {};
    clockLife.destroyed = 0;

    await expect(builtApplicationOf(OwnClockApplication, built, seams)).rejects.toThrow(
      "secret-fetch-failed",
    );

    expect(clockLife.destroyed).toBe(1);
  });

  it("is not made, nor any secret fetched, when the build is not the attested one", async () => {
    store.held = { "prod/api-key": "v1" };
    store.asked = 0;
    clockLife.made = 0;
    const processEnv = { ...built.processEnv, AGBOSS_SIGNERS_ROOT: "root" };

    await expect(
      builtApplicationOf(OwnClockApplication, { ...built, processEnv }, seams),
    ).rejects.toThrow("AGBOSS_SIGNERS_ROOT");

    expect(clockLife.made).toBe(0);
    expect(store.asked).toBe(0);
  });
});

describe("#1619: a key that seals stored data never polls", () => {
  it("is asked once whatever its interval; a provider's key of the same store is asked on", async () => {
    store.held = { "prod/idempotency": "test-idempotency-secret", "prod/api-key": "v1" };
    store.ids = [];
    store.isDown = false;
    const clock = new VirtualClock();
    const { app } = await builtApplicationOf(
      SealingSecretsApplication,
      { ...built, processEnv: {} },
      { ...seams, clock },
    );

    await clock.advance(seconds(5));
    await app.close();

    expect(store.ids.filter((id) => id === "prod/idempotency")).toHaveLength(1);
    expect(store.ids.filter((id) => id === "prod/api-key")).toHaveLength(2);
  });
});
