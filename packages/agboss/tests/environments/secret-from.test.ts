/**
 * #1619: `secret.from(source, target, options?)` — single-profile shorthand binding a secret directly to a cloud
 * store driver or custom `SecretSourceProvider` inside `defineEnv` or component options.
 */
import { describe, expect, it } from "vitest";
import { Application } from "../../src/application/application.js";
import { applicationOf } from "../../src/application/assemble.js";
import { builtApplicationOf } from "../../src/application/create-app.js";
import { TEST_IDEMPOTENCY_KEYS } from "../../src/application/idempotency-key.js";
import {
  referencedVariablesOf,
  unsetVariablesOf,
} from "../../src/application/referenced-variables.js";
import { Injectable } from "../../src/components/decorators.js";
import { AwsSecretsManagerProvider } from "../../src/cloud/aws-secrets-manager.js";
import type { SecretDriver } from "../../src/cloud/secret-driver.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { describeApplicationData } from "../../src/describe/index.js";
import type { SecretSourceProvider } from "../../src/environments/secret-runtime.js";
import {
  configureSecrets,
  DatabaseStorage,
  defineEnv,
  env,
  fromProcess,
  secret,
  SqliteDriver,
  type InferEnv,
} from "../../src/index.js";
import { TEST_PSEUDONYM_KEY } from "../../src/pii/application-key.js";
import {
  ModelCost,
  ModelProvider,
  OpenAiCompatibleDriver,
  PromptCaching,
  Reasoning,
} from "../../src/models/index.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { hours, minutes, seconds } from "../../src/units/index.js";
import { BookOrderWorkflow } from "../app/fixtures/rotation/rotation.application.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";

function fakeStore(held: Record<string, string>) {
  const state = { held: { ...held }, asked: 0, ids: [] as string[], isDown: false };
  const provider: SecretSourceProvider = {
    kind: "fake",
    describes: "fake store",
    resolve: (target) => {
      state.asked += 1;
      state.ids.push(target.secretId);
      const value = state.held[target.secretId];
      return state.isDown || value === undefined
        ? Promise.reject(new Error("down"))
        : Promise.resolve({ value });
    },
  };
  return { provider, state };
}

const built = {
  processEnv: { AGBOSS_IDEMPOTENCY_SECRET: "test-idempotency-secret" },
  handleSignals: false,
};
const seams = {
  registersBuild: true,
  idempotencyTestKeys: TEST_IDEMPOTENCY_KEYS,
  piiTestKey: TEST_PSEUDONYM_KEY,
};

@DatabaseStorage({
  name: "secret-from-test-storage",
  driver: SqliteDriver.inMemory(),
  auditLogTtl: hours(24),
  ledgerEntriesTtl: hours(24),
  idempotencySecret: secret("AGBOSS_IDEMPOTENCY_SECRET"),
})
class SecretFromTestStorage {}

describe("#1619: secret.from validation", () => {
  it("refuses invalid sources and targets immediately", () => {
    const store = fakeStore({});
    const call = (source: unknown, target: unknown): unknown =>
      Reflect.apply(secret.from.bind(secret), undefined, [source, target]);
    expect(() => call(null, "prod/key")).toThrow(ConfigError.Environment);
    expect(() => secret.from(fromProcess, "prod/key")).toThrow(/fromProcess/u);
    expect(() => secret.from(store.provider, "")).toThrow(ConfigError.Environment);
  });

  it("masks secret.from references as ***", () => {
    const store = fakeStore({});
    const ref = secret.from(store.provider, "prod/key");
    expect(String(ref)).toBe("***");
    expect(ref.toJSON()).toBe("***");
    expect(() => ref.reveal()).toThrow(/not resolved/u);
  });
});

describe("#1619: secret.from lifecycle in an application", () => {
  it("prefetches fail-closed at startup, rotates live on Clock, fails open on error, and stops timers at close", async () => {
    const store = fakeStore({ "prod/api-key": "v1" });
    const appEnv = defineEnv({
      apiKey: secret.from(store.provider, "prod/api-key", { refreshInterval: seconds(5) }),
    });

    @Injectable({ deps: [appEnv], effect: "pure" })
    class Holder {
      readonly key;
      constructor(values: InferEnv<typeof appEnv>) {
        this.key = values.apiKey;
      }
    }

    @Application({
      name: "secret-from-application",
      version: "1.0.0",
      workflows: [BookOrderWorkflow],
      providers: [Holder],
      storage: SecretFromTestStorage,
      budgets: TEST_BUDGETS,
    })
    class SecretFromApplication {}

    const clock = new VirtualClock();
    const { app } = await builtApplicationOf(SecretFromApplication, built, { ...seams, clock });
    const key = app.resolve(Holder).key;

    expect(key.reveal()).toBe("v1");
    expect(String(key)).toBe("***");

    store.state.held["prod/api-key"] = "v2";
    await clock.advance(seconds(5));
    expect(key.reveal()).toBe("v2");

    store.state.isDown = true;
    await clock.advance(seconds(5));
    expect(key.reveal()).toBe("v2");

    await app.close();
    const asked = store.state.asked;
    store.state.isDown = false;
    await clock.advance(minutes(10));
    expect(store.state.asked).toBe(asked);
  });

  it("supports a SecretDriver with env(…) settings and jsonKey extraction", async () => {
    const store = fakeStore({ "prod/bundle": JSON.stringify({ key: "bundle-key" }) });
    let seen: Readonly<Record<string, string | undefined>> = {};
    const driver: SecretDriver = {
      kind: "vault",
      describes: "vault test",
      refreshInterval: seconds(10),
      parameters: { address: env("SECRET_FROM_ADDR") },
      secrets: {},
      create: (resolved) => {
        seen = resolved;
        return store.provider;
      },
    };
    const appEnv = defineEnv({
      apiKey: secret.from(driver, { secretId: env("SECRET_FROM_ID"), jsonKey: "key" }),
    });

    @Injectable({ deps: [appEnv], effect: "pure" })
    class Holder {
      readonly key;
      constructor(values: InferEnv<typeof appEnv>) {
        this.key = values.apiKey;
      }
    }

    @Application({
      name: "secret-from-driver-application",
      version: "1.0.0",
      workflows: [BookOrderWorkflow],
      providers: [Holder],
      storage: SecretFromTestStorage,
      budgets: TEST_BUDGETS,
    })
    class SecretFromDriverApplication {}

    const assembled = await applicationOf(SecretFromDriverApplication, {
      withoutIdempotencyKeys: true,
    });
    const vars = referencedVariablesOf(assembled).map((one) => one.variable);
    expect(vars).toContain("SECRET_FROM_ADDR");
    expect(vars).toContain("SECRET_FROM_ID");
    expect(vars.some((name) => name.startsWith("secret.from("))).toBe(false);
    expect(unsetVariablesOf(assembled, {}).map((one) => one.variable)).toEqual(
      expect.arrayContaining(["SECRET_FROM_ADDR", "SECRET_FROM_ID"]),
    );

    const { app } = await builtApplicationOf(
      SecretFromDriverApplication,
      {
        ...built,
        processEnv: {
          ...built.processEnv,
          SECRET_FROM_ADDR: "https://vault.test",
          SECRET_FROM_ID: "prod/bundle",
        },
      },
      seams,
    );
    expect(seen).toEqual({ address: "https://vault.test" });
    expect(app.resolve(Holder).key.reveal()).toBe("bundle-key");
    await app.close();
  });

  it("lets configureSecrets override a secret.from reference, and refuses unbinding it with fromProcess", async () => {
    const base = fakeStore({ "base/key": "from-base" });
    const override = fakeStore({ "prod/key": "from-override" });
    const appEnv = defineEnv({ apiKey: secret.from(base.provider, "base/key") });

    @Injectable({ deps: [appEnv], effect: "pure" })
    class Holder {
      readonly key;
      constructor(values: InferEnv<typeof appEnv>) {
        this.key = values.apiKey;
      }
    }

    @Application({
      name: "secret-from-override-application",
      version: "1.0.0",
      workflows: [BookOrderWorkflow],
      providers: [Holder],
      storage: SecretFromTestStorage,
      budgets: TEST_BUDGETS,
      secrets: [configureSecrets(appEnv, override.provider, { apiKey: "prod/key" })],
    })
    class OverrideApplication {}

    const { app } = await builtApplicationOf(OverrideApplication, built, seams);
    expect(app.resolve(Holder).key.reveal()).toBe("from-override");
    expect(base.state.asked).toBe(0);
    await app.close();

    @Application({
      name: "secret-from-unbind-application",
      version: "1.0.0",
      workflows: [BookOrderWorkflow],
      providers: [Holder],
      storage: SecretFromTestStorage,
      budgets: TEST_BUDGETS,
      secrets: [configureSecrets(appEnv, fromProcess, { apiKey: "-" })],
    })
    class UnbindApplication {}

    await expect(
      applicationOf(UnbindApplication, { withoutIdempotencyKeys: true }),
    ).rejects.toThrow(/no process variable/u);
  });

  it("fails closed in createTestAppWith when cloudSecrets is false (no cloud call)", async () => {
    const store = fakeStore({ "prod/api-key": "v1" });
    const appEnv = defineEnv({ apiKey: secret.from(store.provider, "prod/api-key") });

    @Injectable({ deps: [appEnv], effect: "pure" })
    class Holder {
      readonly key;
      constructor(values: InferEnv<typeof appEnv>) {
        this.key = values.apiKey;
      }
    }

    @Application({
      name: "secret-from-test-application",
      version: "1.0.0",
      workflows: [BookOrderWorkflow],
      providers: [Holder],
      storage: SecretFromTestStorage,
      budgets: TEST_BUDGETS,
    })
    class TestApplication {}

    await expect(createTestAppWith(TestApplication, { ...built })).rejects.toThrow(
      ConfigError.Environment,
    );
    expect(store.state.asked).toBe(0);

    const online = await createTestAppWith(TestApplication, { ...built, cloudSecrets: true });
    expect(online.resolve(Holder).key.reveal()).toBe("v1");
    expect(store.state.asked).toBe(1);
    await online.close();
  });

  it("fails closed at startup when the store does not have the secret", async () => {
    const store = fakeStore({});
    const appEnv = defineEnv({ apiKey: secret.from(store.provider, "missing/key") });

    @Injectable({ deps: [appEnv], effect: "pure" })
    class Holder {
      readonly key;
      constructor(values: InferEnv<typeof appEnv>) {
        this.key = values.apiKey;
      }
    }

    @Application({
      name: "secret-from-missing-application",
      version: "1.0.0",
      workflows: [BookOrderWorkflow],
      providers: [Holder],
      storage: SecretFromTestStorage,
      budgets: TEST_BUDGETS,
    })
    class MissingApplication {}

    const failure = await builtApplicationOf(MissingApplication, built, seams).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ConfigError.Environment);
    expect((failure as Error).message).toBe(
      "[environment.secret-fetch-failed] apiKey: fake store answered an error for missing/key",
    );
  });

  it("exposes secret.from bindings in describeApplicationData without leaking values", async () => {
    const aws = AwsSecretsManagerProvider({ region: "eu-west-1" });
    const appEnv = defineEnv({
      apiKey: secret.from(aws, { secretId: "prod/api", jsonKey: "key" }),
      pinned: secret.from(aws, { secretId: "prod/seal", versionId: "v-1" }),
    });

    @Injectable({ deps: [appEnv], effect: "pure" })
    class Holder {
      constructor(readonly values: InferEnv<typeof appEnv>) {}
    }

    @Application({
      name: "secret-from-describe-application",
      version: "1.0.0",
      workflows: [BookOrderWorkflow],
      providers: [Holder],
      storage: SecretFromTestStorage,
      budgets: TEST_BUDGETS,
    })
    class DescribeApplication {}

    const data = await describeApplicationData(DescribeApplication);
    expect(data.application.secrets).toEqual([
      {
        key: "apiKey",
        store: "aws-secrets-manager (aws-iam)",
        secretId: "prod/api",
        jsonKey: "key",
        renewal: "rotating",
      },
      {
        key: "pinned",
        store: "aws-secrets-manager (aws-iam)",
        secretId: "prod/seal",
        versionId: "v-1",
        renewal: "pinned",
      },
    ]);
  });
});

describe("#1619: secret.from storage safety rules", () => {
  const aws = AwsSecretsManagerProvider({ region: "eu-west-1" });

  it("rejects unpinned secret.from on sealing keys with [storage.rotating-encryption-secret]", async () => {
    @DatabaseStorage({
      name: "unpinned-secret-from-storage",
      driver: SqliteDriver.inMemory(),
      auditLogTtl: hours(1),
      ledgerEntriesTtl: hours(1),
      idempotencySecret: secret.from(aws, "prod/idempotency"),
    })
    class UnpinnedStorage {}

    @Application({
      name: "unpinned-secret-from-application",
      version: "1.0.0",
      workflows: [BookOrderWorkflow],
      storage: UnpinnedStorage,
      budgets: TEST_BUDGETS,
    })
    class UnpinnedApplication {}

    await expect(
      applicationOf(UnpinnedApplication, { withoutIdempotencyKeys: true }),
    ).rejects.toThrow(/storage\.rotating-encryption-secret/u);
  });

  it("accepts pinned versionId rollouts on piiSecret and previousPiiSecret", async () => {
    @DatabaseStorage({
      name: "pinned-secret-from-storage",
      driver: SqliteDriver.inMemory(),
      auditLogTtl: hours(1),
      ledgerEntriesTtl: hours(1),
      idempotencySecret: secret("RULES_SF_IDEM"),
      piiSecret: secret.from(aws, { secretId: "prod/pii", versionId: "v-2" }),
      previousPiiSecret: secret.from(aws, { secretId: "prod/pii", versionId: "v-1" }),
    })
    class PinnedStorage {}

    @Application({
      name: "pinned-secret-from-application",
      version: "1.0.0",
      workflows: [BookOrderWorkflow],
      storage: PinnedStorage,
      budgets: TEST_BUDGETS,
    })
    class PinnedApplication {}

    await expect(
      applicationOf(PinnedApplication, { withoutIdempotencyKeys: true }),
    ).resolves.toBeDefined();
  });

  it("rejects two secret.from calls sharing a storage secret place with [storage.secret-shared]", async () => {
    @DatabaseStorage({
      name: "shared-secret-from-storage",
      driver: SqliteDriver.inMemory(),
      auditLogTtl: hours(1),
      ledgerEntriesTtl: hours(1),
      idempotencySecret: secret("RULES_SF_SHARED_IDEM"),
      piiSecret: secret.from(aws, { secretId: "prod/shared", jsonKey: "k", versionId: "v-1" }),
    })
    class SharedStorage {}

    @ModelProvider({
      name: "shared-secret-from-provider",
      description: "A server",
      driver: OpenAiCompatibleDriver({
        baseUrl: "http://server.test/v1",
        apiKey: secret.from(aws, { secretId: "prod/shared", jsonKey: "k" }),
      }),
      timeout: seconds(5),
      maxStreamDuration: minutes(5),
      cost: ModelCost.fromResponse(),
      reasoning: Reasoning.off(),
      promptCaching: PromptCaching.off(),
    })
    class SharedProvider {}

    @Application({
      name: "shared-secret-from-application",
      version: "1.0.0",
      workflows: [BookOrderWorkflow],
      storage: SharedStorage,
      providers: [SharedProvider],
      budgets: TEST_BUDGETS,
    })
    class SharedApplication {}

    await expect(
      applicationOf(SharedApplication, { withoutIdempotencyKeys: true }),
    ).rejects.toThrow(/storage\.secret-shared/u);
  });
});
