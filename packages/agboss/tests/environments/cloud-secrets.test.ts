/**
 * #1619 AC1 and AC2: the secrets of a `defineEnv` that a cloud store holds, bound with `configureSecrets` in a profile or
 * `@Application({ secrets })`, fetched when the application starts and kept fresh while it runs.
 */
import { describe, expect, it } from "vitest";
import { configureSecrets, defineEnv, env, secret, type SecretOverrides } from "../../src/index.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import type { SecretDriver } from "../../src/cloud/secret-driver.js";
import type { SecretSourceProvider } from "../../src/environments/secret-runtime.js";
import { VaultSecretProvider } from "../../src/cloud/vault-secrets.js";
import { startSecretRotation } from "../../src/application/secret-rotation.js";
import { fromProcess, mergedSecrets } from "../../src/environments/overrides.js";
import { processEnvWith, resolveEnv } from "../../src/environments/define-env.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { minutes, seconds } from "../../src/units/index.js";

const appEnv = defineEnv({
  apiKey: secret("CLOUD_API_KEY"),
  dbUrl: secret("CLOUD_DB_URL"),
  region: env("CLOUD_REGION", { default: "eu" }),
});

/** A store that holds what it is told and counts what it was asked. */
function storeOf(held: Record<string, string>) {
  const asked: string[] = [];
  const provider: SecretSourceProvider = {
    kind: "fake",
    describes: "fake store",
    resolve: (target) => {
      asked.push(target.secretId);
      const value = held[target.secretId];
      return value === undefined
        ? Promise.reject(new Error("unknown"))
        : Promise.resolve({ value });
    },
  };
  return { provider, held, asked };
}

const rotationOf = async (
  secrets: readonly SecretOverrides[],
  processEnv: NodeJS.ProcessEnv = {},
) => {
  const clock = new VirtualClock();
  const keys = mergedSecrets([secrets]);
  const rotation = await startSecretRotation(keys, { clock, processEnv, fetch: fetch });
  return { clock, rotation };
};

describe("#1619 AC1: the start fetches the bound secrets", () => {
  it("binds a key to a store's secret id, and the rest of the environment is read as ever", async () => {
    const store = storeOf({ "prod/api-key": "k1" });
    const { rotation } = await rotationOf([
      configureSecrets(appEnv, store.provider, { apiKey: "prod/api-key" }),
    ]);

    const values = resolveEnv(
      appEnv,
      processEnvWith({ CLOUD_DB_URL: "from-process" }, [], rotation?.secrets),
    );
    const carried = rotation?.secrets.get(appEnv.apiKey);

    expect(values.apiKey).toBe(carried);
    expect(values.dbUrl.reveal()).toBe("from-process");
    expect(carried?.reveal()).toBe("k1");
    expect(String(carried)).toBe("***");
    await rotation?.close();
  });

  it("reads a JSON field once for several keys, a selector's version, and an env(…) secret id", async () => {
    const store = storeOf({ "prod/db": JSON.stringify({ url: "postgres://x", key: "k" }) });
    const { rotation } = await rotationOf(
      [
        configureSecrets(appEnv, store.provider, {
          dbUrl: { secretId: env("CLOUD_DB_SECRET"), jsonKey: "url" },
          apiKey: { secretId: "prod/db", jsonKey: "key", version: "7" },
        }),
      ],
      { CLOUD_DB_SECRET: "prod/db" },
    );

    expect(rotation?.secrets.get(appEnv.dbUrl)?.reveal()).toBe("postgres://x");
    expect(rotation?.secrets.get(appEnv.apiKey)?.reveal()).toBe("k");
    await rotation?.close();
  });

  it("is nothing when no secret is bound: no call, no handle", async () => {
    const { rotation } = await rotationOf([]);
    expect(rotation).toBeUndefined();
  });

  it("fails closed, naming the key and the store, when the store has not the secret", async () => {
    const store = storeOf({});
    const failure = await rotationOf([
      configureSecrets(appEnv, store.provider, { apiKey: "nope" }),
    ]).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ConfigError.Environment);
    expect((failure as Error).message).toBe(
      "[environment.secret-fetch-failed] apiKey: fake store answered an error for nope",
    );
  });

  it("fails closed on a secret id that names an unset variable, never fetching", async () => {
    const store = storeOf({ x: "y" });
    const failure = await rotationOf([
      configureSecrets(appEnv, store.provider, { apiKey: env("CLOUD_NOT_SET") }),
    ]).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ConfigError.Environment);
    expect((failure as Error).message).toContain("CLOUD_NOT_SET");
    expect(store.asked).toEqual([]);
  });

  it("a later binding of the same key wins: the profile over @Application", async () => {
    const base = storeOf({ "base/key": "from-base" });
    const profile = storeOf({ "prod/key": "from-profile" });
    const keys = mergedSecrets([
      [configureSecrets(appEnv, base.provider, { apiKey: "base/key", dbUrl: "base/key" })],
      [configureSecrets(appEnv, profile.provider, { apiKey: "prod/key" })],
    ]);
    const rotation = await startSecretRotation(keys, {
      clock: new VirtualClock(),
      processEnv: {},
      fetch,
    });

    expect(rotation?.secrets.get(appEnv.apiKey)?.reveal()).toBe("from-profile");
    expect(rotation?.secrets.get(appEnv.dbUrl)?.reveal()).toBe("from-base");
    await rotation?.close();
  });

  it("resolves a store driver's settings from the process and hands them to it, secrets revealed", async () => {
    let seen: Readonly<Record<string, string | undefined>> = {};
    const driver: SecretDriver = {
      kind: "vault",
      describes: "fake driver",
      refreshInterval: minutes(1),
      parameters: { address: env("CLOUD_ADDRESS") },
      secrets: { token: secret("CLOUD_STORE_TOKEN") },
      create: (resolved) => {
        seen = resolved;
        return storeOf({ id: "v" }).provider;
      },
    };
    const { rotation } = await rotationOf([configureSecrets(appEnv, driver, { apiKey: "id" })], {
      CLOUD_ADDRESS: "https://vault",
      CLOUD_STORE_TOKEN: "tok",
    });

    expect(seen).toEqual({ address: "https://vault", token: "tok" });
    await rotation?.close();
  });

  it("fails closed when a driver's setting is not set, naming the variable", async () => {
    const driver: SecretDriver = {
      kind: "vault",
      describes: "fake driver",
      refreshInterval: minutes(1),
      parameters: { address: env("CLOUD_ADDRESS") },
      secrets: {},
      create: () => storeOf({}).provider,
    };
    const failure = await rotationOf([configureSecrets(appEnv, driver, { apiKey: "id" })]).catch(
      (error: unknown) => error,
    );
    expect((failure as Error).message).toContain("CLOUD_ADDRESS");
  });
});

describe("#1619 AC2: the secret rotates while the application runs", () => {
  it("renews on the driver's refresh interval", async () => {
    const store = storeOf({ id: "v1" });
    const driver: SecretDriver = {
      kind: "vault",
      describes: "fake driver",
      refreshInterval: seconds(5),
      parameters: {},
      secrets: {},
      create: () => store.provider,
    };
    const { rotation, clock } = await rotationOf([
      configureSecrets(appEnv, driver, { apiKey: "id" }),
    ]);
    const secretKey = rotation?.secrets.get(appEnv.apiKey);

    store.held.id = "v2";
    await clock.advance(seconds(5));

    expect(secretKey?.reveal()).toBe("v2");
    await rotation?.close();
  });

  it("a custom store, which says no interval, is never asked again unless a lease's ttl says so", async () => {
    const store = storeOf({ id: "v1" });
    const { rotation, clock } = await rotationOf([
      configureSecrets(appEnv, store.provider, { apiKey: "id" }),
    ]);

    await clock.advance(minutes(600));

    expect(store.asked).toEqual(["id"]);
    await rotation?.close();
  });

  it("warnings of a failed refresh go to the log attached after the start", async () => {
    const store = storeOf({ id: "v1" });
    const driver: SecretDriver = {
      kind: "vault",
      describes: "fake driver",
      refreshInterval: seconds(5),
      parameters: {},
      secrets: {},
      create: () => store.provider,
    };
    const { rotation, clock } = await rotationOf([
      configureSecrets(appEnv, driver, { apiKey: "id" }),
    ]);
    const seen: string[] = [];
    rotation?.attach({
      info: () => undefined,
      error: () => undefined,
      warn: (code) => {
        seen.push(code);
      },
    });

    delete store.held.id;
    await clock.advance(seconds(5));

    expect(seen).toEqual(["environment.secret-refresh-failed"]);
    await rotation?.close();
  });
});

describe("#1619: a custom store's refresh", () => {
  it("is asked again on the interval configureSecrets gives it, over a driver's own", async () => {
    const store = storeOf({ id: "v1" });
    const { rotation, clock } = await rotationOf([
      configureSecrets(appEnv, store.provider, { apiKey: "id" }, { refreshInterval: seconds(5) }),
    ]);

    await clock.advance(seconds(5));

    expect(store.asked).toEqual(["id", "id"]);
    await rotation?.close();
  });

  it("an interval of its own wins over the driver's", async () => {
    const store = storeOf({ id: "v1" });
    const driver: SecretDriver = {
      kind: "vault",
      describes: "fake driver",
      refreshInterval: minutes(60),
      parameters: {},
      secrets: {},
      create: () => store.provider,
    };
    const { rotation, clock } = await rotationOf([
      configureSecrets(appEnv, driver, { apiKey: "id" }, { refreshInterval: seconds(5) }),
    ]);

    await clock.advance(seconds(5));

    expect(store.asked).toHaveLength(2);
    await rotation?.close();
  });

  it("honors the ttl its leases name", async () => {
    const asked: number[] = [];
    const provider: SecretSourceProvider = {
      kind: "fake",
      describes: "fake store",
      resolve: () => {
        asked.push(asked.length);
        return Promise.resolve({ value: "v", ttl: seconds(10) });
      },
    };
    const { rotation, clock } = await rotationOf([
      configureSecrets(appEnv, provider, { apiKey: "id" }),
    ]);

    await clock.advance(seconds(8));

    expect(asked).toHaveLength(2);
    await rotation?.close();
  });
});

describe("#1619: a refresh interval an environment variable names", () => {
  const driverWith = (
    refreshInterval: SecretDriver["refreshInterval"],
    store: ReturnType<typeof storeOf>,
  ): SecretDriver => ({
    kind: "vault",
    describes: "fake driver",
    refreshInterval,
    parameters: {},
    secrets: {},
    create: () => store.provider,
  });

  it("env.duration is read at the start and is the interval", async () => {
    const store = storeOf({ id: "v1" });
    const { rotation, clock } = await rotationOf(
      [
        configureSecrets(appEnv, driverWith(env.duration("CLOUD_REFRESH"), store), {
          apiKey: "id",
        }),
      ],
      { CLOUD_REFRESH: "5s" },
    );

    await clock.advance(seconds(4));
    expect(store.asked).toHaveLength(1);
    await clock.advance(seconds(1));
    expect(store.asked).toHaveLength(2);
    await rotation?.close();
  });

  it("env.ttl may say forever: the store is asked once", async () => {
    const store = storeOf({ id: "v1" });
    const { rotation, clock } = await rotationOf(
      [configureSecrets(appEnv, driverWith(env.ttl("CLOUD_REFRESH"), store), { apiKey: "id" })],
      { CLOUD_REFRESH: "forever" },
    );

    await clock.advance(minutes(60 * 24 * 30));

    expect(store.asked).toHaveLength(1);
    await rotation?.close();
  });

  it("an unset variable fails the start naming it, before any fetch", async () => {
    const store = storeOf({ id: "v1" });
    const failure = await rotationOf([
      configureSecrets(appEnv, driverWith(env.duration("CLOUD_REFRESH"), store), { apiKey: "id" }),
    ]).catch((error: unknown) => error);

    expect((failure as Error).message).toContain("CLOUD_REFRESH");
    expect(store.asked).toEqual([]);
  });

  it("configureSecrets' own interval can be one too, and wins", async () => {
    const store = storeOf({ id: "v1" });
    const { rotation, clock } = await rotationOf(
      [
        configureSecrets(
          appEnv,
          driverWith(minutes(60), store),
          { apiKey: "id" },
          { refreshInterval: env.duration("CLOUD_REFRESH") },
        ),
      ],
      { CLOUD_REFRESH: "5s" },
    );

    await clock.advance(seconds(5));

    expect(store.asked).toHaveLength(2);
    await rotation?.close();
  });
});

describe("#1619: a secret pinned to an immutable version", () => {
  const immutable = (store: SecretSourceProvider): SecretDriver => ({
    kind: "vault",
    describes: "fake driver",
    refreshInterval: seconds(5),
    parameters: {},
    secrets: {},
    isImmutableVersion: (version) => version === "3",
    supportsVersionId: true,
    create: () => store,
  });

  it.each([
    ["an immutable version", { secretId: "id", version: "3" }, 1],
    ["an exact versionId", { secretId: "id", versionId: "v-1" }, 1],
    ["a version that moves", { secretId: "id", version: "latest" }, 2],
  ])("%s: asked %#", async (_what, target, asked) => {
    const store = storeOf({ id: "v1" });
    const { rotation, clock } = await rotationOf([
      configureSecrets(appEnv, immutable(store.provider), { apiKey: target }),
    ]);

    await clock.advance(seconds(5));

    expect(store.asked).toHaveLength(asked);
    await rotation?.close();
  });

  it("a custom store that says nothing of its versions keeps the interval it was given", async () => {
    const store = storeOf({ id: "v1" });
    const { rotation, clock } = await rotationOf([
      configureSecrets(
        appEnv,
        store.provider,
        { apiKey: { secretId: "id", version: "stable" } },
        { refreshInterval: seconds(5) },
      ),
    ]);

    await clock.advance(seconds(5));

    expect(store.asked).toHaveLength(2);
    await rotation?.close();
  });
});

describe("#1619 Q9: a Vault secret with one entry", () => {
  const vaultOf = (data: Record<string, unknown>, kvVersion: 1 | 2) => {
    const body = kvVersion === 2 ? { data: { data, metadata: { version: 1 } } } : { data };
    const start = (target: { secretId: string; jsonKey?: string }) =>
      startSecretRotation(
        mergedSecrets([
          configureSecrets(
            appEnv,
            VaultSecretProvider({
              address: "https://vault.test",
              auth: { kind: "token", token: secret("CLOUD_VAULT_TOKEN") },
              engine: { kvVersion },
            }),
            { apiKey: target },
          ),
        ]),
        {
          clock: new VirtualClock(),
          processEnv: { CLOUD_VAULT_TOKEN: "vault-token" },
          fetch: () => Promise.resolve(Response.json(body)),
        },
      );
    return start;
  };

  it.each([1, 2] as const)(
    "KV v%i: an explicit jsonKey reads it, as no jsonKey does",
    async (kv) => {
      const start = vaultOf({ password: "p-1" }, kv);
      for (const target of [{ secretId: "db", jsonKey: "password" }, { secretId: "db" }]) {
        const rotation = await start(target);
        expect(rotation?.secrets.get(appEnv.apiKey)?.reveal()).toBe("p-1");
        await rotation?.close();
      }
    },
  );

  it("a jsonKey it does not have fails the start, never falls back to the one entry nor quotes it", async () => {
    const failure = await vaultOf(
      { password: "p-1" },
      2,
    )({ secretId: "db", jsonKey: "user" }).catch((error: unknown) => error);
    expect((failure as Error).message).toBe(
      "[environment.secret-fetch-failed] apiKey: Vault answered no usable value for db (#user)",
    );
  });
});

describe("#1619: a profile can unbind", () => {
  it("fromProcess takes a key out of the bindings of the layers before it", async () => {
    const store = storeOf({ id: "v1" });
    const keys = mergedSecrets([
      [configureSecrets(appEnv, store.provider, { apiKey: "id", dbUrl: "id" })],
      [configureSecrets(appEnv, fromProcess, { apiKey: "unused" })],
    ]);
    expect(keys.map((one) => one.key)).toEqual(["dbUrl"]);
  });
});
