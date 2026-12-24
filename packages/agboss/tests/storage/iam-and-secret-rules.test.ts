/**
 * #1619 AC5 (the secret half): a key a store seals what it keeps under does not rotate live — `[storage.rotating-encryption-secret]` —
 * and a variable a cloud store holds is read the same by every reader of the application: the live secret where a
 * reference is read, a snapshot where the framework reads the variable by name, never a plain value from the process.
 */
import { describe, expect, it } from "vitest";
import { Application } from "../../src/application/application.js";
import { applicationOf } from "../../src/application/assemble.js";
import {
  assertBindingsUnambiguous,
  assertStorageKeysApart,
} from "../../src/application/storage-secret-sharing.js";
import type { Class } from "../../src/components/injection.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { AwsSecretsManagerProvider } from "../../src/cloud/aws-secrets-manager.js";
import { AwsAuth } from "../../src/cloud/auth-descriptors.js";
import { GcpSecretManagerProvider } from "../../src/cloud/gcp-secret-manager.js";
import type { SecretDriver } from "../../src/cloud/secret-driver.js";
import { VaultSecretProvider } from "../../src/cloud/vault-secrets.js";
import {
  configureSecrets,
  DatabaseStorage,
  defineEnv,
  env,
  secret,
  SqliteDriver,
} from "../../src/index.js";
import type { SecretSourceProvider } from "../../src/environments/secret-runtime.js";
import {
  ModelCost,
  ModelProvider,
  OpenAiCompatibleDriver,
  PromptCaching,
  Reasoning,
} from "../../src/models/index.js";
import { hours, minutes, seconds, Ttl } from "../../src/units/index.js";
import { BookOrderWorkflow } from "../app/fixtures/rotation/rotation.application.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";

const keys = defineEnv({
  idem: secret("RULES_IDEMPOTENCY"),
  pii: secret("RULES_PII"),
  llm: secret("RULES_LLM_KEY"),
});

const custom: SecretSourceProvider = {
  kind: "fake",
  describes: "fake store",
  resolve: () => Promise.resolve({ value: "v" }),
};
const driverOf = (refreshInterval: SecretDriver["refreshInterval"]): SecretDriver => ({
  kind: "vault",
  describes: "fake driver",
  refreshInterval,
  parameters: {},
  secrets: {},
  create: () => custom,
});

const storage = (extra: Record<string, unknown>): Class => {
  @DatabaseStorage({
    name: "rules-storage",
    driver: SqliteDriver.inMemory(),
    auditLogTtl: hours(1),
    ledgerEntriesTtl: hours(1),
    idempotencySecret: keys.idem,
    ...extra,
  })
  class RulesStorage {}
  return RulesStorage;
};

const provider = (apiKey: ReturnType<typeof secret>): Class => {
  @ModelProvider({
    name: "rules-model-provider",
    description: "A server",
    driver: OpenAiCompatibleDriver({ baseUrl: "http://server.test/v1", apiKey }),
    timeout: seconds(5),
    maxStreamDuration: minutes(5),
    cost: ModelCost.fromResponse(),
    reasoning: Reasoning.off(),
    promptCaching: PromptCaching.off(),
  })
  class RulesProvider {}
  return RulesProvider;
};

async function assembled(options: {
  readonly secrets: ReturnType<typeof configureSecrets>[];
  readonly storage?: Class;
  readonly providers?: readonly Class[];
}) {
  @Application({
    name: "rules-application",
    version: "1.0.0",
    workflows: [BookOrderWorkflow],
    budgets: TEST_BUDGETS,
    storage: options.storage ?? storage({}),
    providers: [...(options.providers ?? [])],
    secrets: options.secrets,
  })
  class RulesApplication {}
  return applicationOf(RulesApplication, { withoutIdempotencyKeys: true });
}

const violationsOf = async (options: Parameters<typeof assembled>[0]): Promise<string[]> => {
  try {
    await assembled(options);
    return [];
  } catch (error) {
    if (!(error instanceof ConfigError.GraphRules)) throw error;
    return error.violations.map((found) => `[${found.code}] ${found.message}`);
  }
};

const numericDriver: SecretDriver = {
  ...driverOf(minutes(15)),
  isImmutableVersion: (version) => /^[1-9]\d*$/.test(version),
};
const idDriver: SecretDriver = { ...driverOf(minutes(15)), supportsVersionId: true };
const idStore: SecretSourceProvider = { ...custom, isImmutableVersion: (v) => v === "frozen" };

describe("#1619: [storage.rotating-encryption-secret]", () => {
  it("refuses an idempotencySecret a store rotates every few minutes, naming the option and never a value", async () => {
    const found = await violationsOf({
      secrets: [configureSecrets(keys, driverOf(minutes(15)), { idem: "prod/idem" })],
    });
    expect(found).toEqual([
      "[storage.rotating-encryption-secret] the storage's idempotencySecret is held by fake driver and can change under a running application: pin it with an immutable version (an exact versionId on AWS, a numeric version on Google and Vault KV v2, an explicit version of a store of your own — never a stage, latest or Ttl.Forever alone: a pod started after a rotation reads the new value), and move to previousIdempotencySecret on a rollout",
    ]);
  });

  it.each([
    [
      "a numeric version of a store that pins them",
      () => configureSecrets(keys, numericDriver, { idem: { secretId: "p", version: "3" } }),
    ],
    [
      "an exact versionId of a store that takes one",
      () => configureSecrets(keys, idDriver, { idem: { secretId: "p", versionId: "abc" } }),
    ],
    [
      "a version the custom store calls immutable",
      () => configureSecrets(keys, idStore, { idem: { secretId: "p", version: "frozen" } }),
    ],
    [
      "an explicit version of a custom store that says nothing of its versions",
      () => configureSecrets(keys, custom, { idem: { secretId: "p", version: "2026-12-01" } }),
    ],
  ])("accepts a key pinned by %s", async (_what, bind) => {
    expect(await violationsOf({ secrets: [bind()] })).toEqual([]);
  });

  it.each<readonly [string, () => ReturnType<typeof configureSecrets>]>([
    [
      "Ttl.Forever alone, of the driver",
      () => configureSecrets(keys, driverOf(Ttl.Forever), { idem: "p" }),
    ],
    [
      "Ttl.Forever alone, of configureSecrets",
      () => configureSecrets(keys, custom, { idem: "p" }, { refreshInterval: Ttl.Forever }),
    ],
    [
      "an AWS-like stage",
      () => configureSecrets(keys, idDriver, { idem: { secretId: "p", version: "AWSCURRENT" } }),
    ],
    [
      "latest on a store that pins numbers",
      () => configureSecrets(keys, numericDriver, { idem: { secretId: "p", version: "latest" } }),
    ],
    [
      "a number on a store that pins none",
      () =>
        configureSecrets(keys, driverOf(minutes(15)), { idem: { secretId: "p", version: "3" } }),
    ],
    [
      "a custom alias",
      () => configureSecrets(keys, idStore, { idem: { secretId: "p", version: "stable" } }),
    ],
    ...["AWSCURRENT", "AWSPENDING", "AWSPREVIOUS", "", " "].map(
      (versionId) =>
        [
          `"${versionId}" given as a versionId`,
          () => configureSecrets(keys, idDriver, { idem: { secretId: "p", versionId } }),
        ] as const,
    ),
    ...["", " ", "latest", "LATEST"].map(
      (version) =>
        [
          `the version "${version}" of a custom store`,
          () => configureSecrets(keys, custom, { idem: { secretId: "p", version } }),
        ] as const,
    ),
    [
      "latest, whatever the custom store says of it",
      () =>
        configureSecrets(
          keys,
          { ...custom, isImmutableVersion: () => true },
          { idem: { secretId: "p", version: "latest" } },
        ),
    ],
    [
      "a versionId of a driver that takes none",
      () => configureSecrets(keys, numericDriver, { idem: { secretId: "p", versionId: "3" } }),
    ],
    [
      "a versionId of a custom store, which may not read it",
      () => configureSecrets(keys, custom, { idem: { secretId: "p", versionId: "3" } }),
    ],
    ["no version at all", () => configureSecrets(keys, custom, { idem: "p" })],
  ])("refuses a key pinned by %s", async (_what, bind) => {
    expect(await violationsOf({ secrets: [bind()] })).toHaveLength(1);
  });

  const aws = AwsSecretsManagerProvider({ region: "eu-west-1" });
  const gcp = GcpSecretManagerProvider({ project: "p" });
  const vaultOf = (kvVersion: 1 | 2) =>
    VaultSecretProvider({
      address: "https://vault.test",
      auth: { kind: "token", token: secret("RULES_VAULT_TOKEN") },
      engine: { kvVersion },
    });

  it.each([
    ["AWS", aws, { versionId: "6f1c2d5e-0000-4000-8000-000000000001" }, 0],
    ["AWS", aws, {}, 1],
    ["AWS", aws, { version: "AWSCURRENT" }, 1],
    ["AWS", aws, { version: "AWSPENDING" }, 1],
    ["AWS", aws, { version: "AWSPREVIOUS" }, 1],
    ["AWS", aws, { version: "3" }, 1],
    ["Google", gcp, { version: "3" }, 0],
    ["Google", gcp, {}, 1],
    ["Google", gcp, { version: "latest" }, 1],
    ["Google", gcp, { version: "0" }, 1],
    ["Google", gcp, { version: "prod-alias" }, 1],
    ["Vault KV v2", vaultOf(2), { version: "3" }, 0],
    ["Vault KV v2", vaultOf(2), {}, 1],
    ["Vault KV v2", vaultOf(2), { version: "latest" }, 1],
    ["Vault KV v2", vaultOf(2), { version: "0" }, 1],
    ["Vault KV v1", vaultOf(1), { version: "3" }, 1],
  ])("%s with %#: %o, even asked once (Ttl.Forever)", async (_store, driver, pin, refusals) => {
    const found = await violationsOf({
      storage: storage({ piiSecret: keys.pii }),
      secrets: [
        configureSecrets(
          keys,
          driver,
          { pii: { secretId: "p", ...pin } },
          { refreshInterval: Ttl.Forever },
        ),
      ],
    });
    expect(found).toHaveLength(refusals);
  });

  it("an interval of its own over a driver's Ttl.Forever is no more a pin than Forever was", async () => {
    const found = await violationsOf({
      secrets: [
        configureSecrets(
          keys,
          driverOf(Ttl.Forever),
          { idem: "p" },
          { refreshInterval: minutes(1) },
        ),
      ],
    });
    expect(found).toHaveLength(1);
  });

  it.each(["piiSecret", "previousPiiSecret", "previousIdempotencySecret", "anonymisationSecret"])(
    "covers %s",
    async (option) => {
      const found = await violationsOf({
        storage: storage({ [option]: keys.pii }),
        secrets: [configureSecrets(keys, driverOf(minutes(15)), { pii: "prod/pii" })],
      });
      expect(found.join()).toContain(`the storage's ${option} is held by`);
    },
  );

  it("a key read by name from the variable of a bound one is covered too (the framework reads these by variable)", async () => {
    const other = defineEnv({ idemAgain: secret("RULES_IDEMPOTENCY") });
    const found = await violationsOf({
      secrets: [configureSecrets(other, driverOf(minutes(15)), { idemAgain: "prod/idem" })],
    });
    expect(found.join()).toContain("idempotencySecret is held by");
  });

  it("a rotating key that is no storage key is no concern of this rule", async () => {
    expect(
      await violationsOf({
        providers: [provider(keys.llm)],
        secrets: [configureSecrets(keys, driverOf(minutes(15)), { llm: "prod/llm" })],
      }),
    ).toEqual([]);
  });
});

describe("#1619: a variable bound to a store is one secret for every reader", () => {
  it("refuses a bound variable that another reference of the application reads from the process", async () => {
    const stray = defineEnv({ llmFromProcess: secret("RULES_LLM_KEY") });
    const app = await assembled({
      providers: [provider(stray.llmFromProcess)],
      secrets: [configureSecrets(keys, driverOf(minutes(15)), { llm: "prod/llm" })],
    });

    const failure = (() => {
      try {
        assertBindingsUnambiguous(app);
        return undefined;
      } catch (error) {
        return error;
      }
    })();

    expect(failure).toBeInstanceOf(ConfigError.Environment);
    expect((failure as Error).message).toBe(
      "[environment.invalid-value] RULES_LLM_KEY is bound to a secrets store (llm) and also read from the process by RulesProvider.driver.settings.apiKey: bind every reader or none",
    );
  });

  it("refuses one variable given two different stores", async () => {
    const twin = defineEnv({ llm2: secret("RULES_LLM_KEY") });
    const app = await assembled({
      secrets: [
        configureSecrets(keys, driverOf(minutes(15)), { llm: "prod/llm" }),
        configureSecrets(twin, driverOf(minutes(15)), { llm2: "prod/other" }),
      ],
    });
    expect(() => {
      assertBindingsUnambiguous(app);
    }).toThrow(/RULES_LLM_KEY is bound to two different secrets \(llm, llm2\)/u);
  });

  it("accepts one variable bound twice to the same secret, and a reference that is the bound one", async () => {
    const twin = defineEnv({ llm2: secret("RULES_LLM_KEY") });
    const store = driverOf(minutes(15));
    const app = await assembled({
      providers: [provider(keys.llm)],
      secrets: [
        configureSecrets(keys, store, { llm: "prod/llm" }),
        configureSecrets(twin, store, { llm2: "prod/llm" }),
      ],
    });
    expect(() => {
      assertBindingsUnambiguous(app);
    }).not.toThrow();
  });
});

describe("#1619 AC5: [storage.secret-shared] by the secret's place in the store", () => {
  const place = (extra: Record<string, unknown> = {}) => ({
    secretId: "prod/app",
    jsonKey: "key",
    ...extra,
  });
  const awsOf = (region: string) => ({
    ...driverOf(Ttl.Forever),
    kind: "aws-secrets-manager" as const,
    supportsVersionId: true,
    parameters: { region },
  });

  it("refuses a storage key and a provider's key that are one secret of the store under two variable names", async () => {
    const found = await violationsOf({
      storage: storage({ piiSecret: keys.pii }),
      providers: [provider(keys.llm)],
      secrets: [configureSecrets(keys, awsOf("eu-west-1"), { pii: place(), llm: place() })],
    });
    expect(found.join("\n")).toMatch(
      /\[storage\.secret-shared\] the storage's piiSecret is held where llm is: prod\/app#key/u,
    );
    expect(found.join()).not.toContain("RULES_");
  });

  it("compares the place, not the driver object: two identical descriptors are one store", async () => {
    const found = await violationsOf({
      storage: storage({ piiSecret: keys.pii }),
      providers: [provider(keys.llm)],
      secrets: [
        configureSecrets(keys, awsOf("eu-west-1"), { pii: place() }),
        configureSecrets(keys, awsOf("eu-west-1"), { llm: place() }),
      ],
    });
    expect(found.join()).toContain("storage.secret-shared");
  });

  it.each([
    ["another JSON key", { llm: place({ jsonKey: "other" }) }, "eu-west-1"],
    ["another secret id", { llm: place({ secretId: "prod/other" }) }, "eu-west-1"],
  ])("accepts %s", async (_what, llm, region) => {
    const found = await violationsOf({
      storage: storage({ piiSecret: keys.pii }),
      providers: [provider(keys.llm)],
      secrets: [configureSecrets(keys, awsOf(region), { pii: place(), ...llm })],
    });
    expect(found.join()).not.toContain("storage.secret-shared");
  });

  it("another version of the same secret is the same secret: a pinned storage key and a floating provider's key", async () => {
    const found = await violationsOf({
      storage: storage({ piiSecret: keys.pii }),
      providers: [provider(keys.llm)],
      secrets: [
        configureSecrets(keys, AwsSecretsManagerProvider({ region: "eu-west-1" }), {
          pii: place({ versionId: "v-1" }),
          llm: place(),
        }),
      ],
    });
    expect(found.join()).toContain("the storage's piiSecret is held where llm is: prod/app#key");
  });

  it("two versions of one secret are a rollout of the storage's own key, not a shared one", async () => {
    const found = await violationsOf({
      storage: storage({ piiSecret: keys.pii, previousPiiSecret: keys.llm }),
      secrets: [
        configureSecrets(keys, GcpSecretManagerProvider({ project: "p" }), {
          pii: place({ version: "4" }),
          llm: place({ version: "3" }),
        }),
      ],
    });
    expect(found).toEqual([]);
  });

  it("two logins to one store are one store", async () => {
    const found = await violationsOf({
      storage: storage({ piiSecret: keys.pii }),
      providers: [provider(keys.llm)],
      secrets: [
        configureSecrets(keys, AwsSecretsManagerProvider({ region: "eu-west-1" }), {
          pii: place({ versionId: "v-1" }),
        }),
        configureSecrets(
          keys,
          AwsSecretsManagerProvider({
            region: "eu-west-1",
            auth: AwsAuth.iam({ roleArn: "arn:aws:iam::1:role/reader" }),
          }),
          { llm: place() },
        ),
      ],
    });
    expect(found.join()).toContain("storage.secret-shared");
  });

  it.each([
    ["one mount", "kv", "value", true],
    ["another mount", "other", "value", false],
    // a binding with no jsonKey seals under the whole of a payload that is no object (#1619): it overlaps every field
    ["another key", "kv", "other", true],
  ])(
    "Vault, %s: a key with no jsonKey is in every field of its place",
    async (_what, mount, jsonKey, isShared) => {
      const vault = (at: string) =>
        VaultSecretProvider({
          address: "https://vault.test",
          auth: { kind: "token", token: secret("RULES_VAULT_TOKEN") },
          engine: { mount: at },
        });
      const found = await violationsOf({
        storage: storage({ piiSecret: keys.pii }),
        providers: [provider(keys.llm)],
        secrets: [
          configureSecrets(keys, vault("kv"), { pii: { secretId: "app", version: "3" } }),
          configureSecrets(keys, vault(mount), { llm: { secretId: "app", jsonKey } }),
        ],
      });
      expect(found.join().includes("storage.secret-shared")).toBe(isShared);
    },
  );

  it("two env(…) ids that name one secret are found when the application starts, before any fetch", async () => {
    const app = await assembled({
      storage: storage({ piiSecret: keys.pii }),
      providers: [provider(keys.llm)],
      secrets: [
        configureSecrets(keys, awsOf("eu-west-1"), {
          pii: { secretId: env("RULES_ID_A"), versionId: "v-1" },
          llm: { secretId: env("RULES_ID_B", { default: "prod/app" }) },
        }),
      ],
    });

    expect(() => {
      assertStorageKeysApart(app, { RULES_ID_A: "prod/app" });
    }).toThrow(/storage\.secret-shared.*piiSecret is held where llm is/u);
    expect(() => {
      assertStorageKeysApart(app, { RULES_ID_A: "prod/pii" });
    }).not.toThrow();
  });

  it("accepts the same id in another region: it is another store", async () => {
    const found = await violationsOf({
      storage: storage({ piiSecret: keys.pii }),
      providers: [provider(keys.llm)],
      secrets: [
        configureSecrets(keys, awsOf("eu-west-1"), { pii: place() }),
        configureSecrets(keys, awsOf("us-east-1"), { llm: place() }),
      ],
    });
    expect(found.join()).not.toContain("storage.secret-shared");
  });

  it("names a secret id written as an env(…) by its variable, so two ids that are one variable are one secret", async () => {
    const found = await violationsOf({
      storage: storage({ piiSecret: keys.pii }),
      providers: [provider(keys.llm)],
      secrets: [
        configureSecrets(keys, awsOf("eu-west-1"), {
          pii: { secretId: env("RULES_SECRET_ID") },
          llm: { secretId: env("RULES_SECRET_ID") },
        }),
      ],
    });
    expect(found.join()).toContain("storage.secret-shared");
  });
});

describe("#1619: a plain env(…) reader of a bound variable", () => {
  it("is refused: it would read the store's secret as an unmasked string", async () => {
    @ModelProvider({
      name: "header-model-provider",
      description: "A server",
      driver: OpenAiCompatibleDriver({
        baseUrl: "http://server.test/v1",
        headers: { "x-from-env": env("RULES_LLM_KEY") },
      }),
      timeout: seconds(5),
      maxStreamDuration: minutes(5),
      cost: ModelCost.fromResponse(),
      reasoning: Reasoning.off(),
      promptCaching: PromptCaching.off(),
    })
    class HeaderProvider {}
    const app = await assembled({
      providers: [HeaderProvider],
      secrets: [configureSecrets(keys, driverOf(minutes(15)), { llm: "prod/llm" })],
    });

    expect(() => {
      assertBindingsUnambiguous(app);
    }).toThrow(
      /RULES_LLM_KEY is bound to a secrets store \(llm\) and also read from the process by HeaderProvider/u,
    );
  });
});
