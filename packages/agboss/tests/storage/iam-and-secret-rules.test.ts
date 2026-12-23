/**
 * #1619 AC5 (the secret half): a key a store seals what it keeps under does not rotate live — `[storage.rotating-encryption-secret]` —
 * and a variable a cloud store holds is read the same by every reader of the application: the live secret where a
 * reference is read, a snapshot where the framework reads the variable by name, never a plain value from the process.
 */
import { describe, expect, it } from "vitest";
import { Application } from "../../src/application/application.js";
import { applicationOf } from "../../src/application/assemble.js";
import { assertBindingsUnambiguous } from "../../src/application/secret-rotation.js";
import type { Class } from "../../src/components/injection.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import type { SecretDriver } from "../../src/cloud/secret-driver.js";
import {
  configureSecrets,
  DatabaseStorage,
  defineEnv,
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

describe("#1619: [storage.rotating-encryption-secret]", () => {
  it("refuses an idempotencySecret a store rotates every few minutes, naming the option and never a value", async () => {
    const found = await violationsOf({
      secrets: [configureSecrets(keys, driverOf(minutes(15)), { idem: "prod/idem" })],
    });
    expect(found).toEqual([
      "[storage.rotating-encryption-secret] the storage's idempotencySecret is held by fake driver and rotates while the application runs: pin it with refreshInterval: Ttl.Forever or a version, and move to previousIdempotencySecret on a rollout",
    ]);
  });

  it.each([
    [
      "a driver whose interval is Ttl.Forever",
      () => configureSecrets(keys, driverOf(Ttl.Forever), { idem: "p" }),
    ],
    [
      "a version",
      () =>
        configureSecrets(keys, driverOf(minutes(15)), { idem: { secretId: "p", version: "3" } }),
    ],
    [
      "an interval of Ttl.Forever of its own",
      () => configureSecrets(keys, custom, { idem: "p" }, { refreshInterval: Ttl.Forever }),
    ],
  ])("accepts a key pinned by %s", async (_what, bind) => {
    expect(await violationsOf({ secrets: [bind()] })).toEqual([]);
  });

  it("refuses a custom store's key that is neither pinned by a version nor by Ttl.Forever", async () => {
    const found = await violationsOf({
      secrets: [configureSecrets(keys, custom, { idem: "p" })],
    });
    expect(found.join()).toMatch(/idempotencySecret is held by fake store/u);
  });

  it("an interval of its own over a driver's Ttl.Forever is a rotation again", async () => {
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
