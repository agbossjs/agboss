/**
 * #1619 AC5: a key the storage seals under is no other key of the application, however its place is written — an ARN or a name,
 * the default endpoint left out or written, a slash at the end, a JSON key implied or named — and, where the place cannot tell,
 * by the value itself: the start is refused before anything is built, naming the bindings and never a value or its length.
 */
import { describe, expect, it } from "vitest";
import { Application } from "../../src/application/application.js";
import { applicationOf } from "../../src/application/assemble.js";
import { builtApplicationOf } from "../../src/application/create-app.js";
import { TEST_IDEMPOTENCY_KEYS } from "../../src/application/idempotency-key.js";
import { assertStorageKeysApart } from "../../src/application/storage-secret-sharing.js";
import {
  invalidVariablesOf,
  referencedVariablesOf,
  unsetVariablesOf,
} from "../../src/application/referenced-variables.js";
import { AwsAuth } from "../../src/cloud/auth-descriptors.js";
import { AwsSecretsManagerProvider } from "../../src/cloud/aws-secrets-manager.js";
import { GcpSecretManagerProvider } from "../../src/cloud/gcp-secret-manager.js";
import { VaultSecretProvider } from "../../src/cloud/vault-secrets.js";
import type { Class } from "../../src/components/injection.js";
import type { SecretSourceProvider } from "../../src/environments/secret-runtime.js";
import {
  configureSecrets,
  DatabaseStorage,
  defineEnv,
  env,
  PiiKind,
  PiiPolicy,
  secret,
  SqliteDriver,
} from "../../src/index.js";
import {
  ModelCost,
  ModelProvider,
  OpenAiCompatibleDriver,
  PromptCaching,
  Reasoning,
} from "../../src/models/index.js";
import { TEST_PSEUDONYM_KEY } from "../../src/pii/application-key.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { hours, minutes, seconds } from "../../src/units/index.js";
import { BookOrderWorkflow } from "../app/fixtures/rotation/rotation.application.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";

const keys = defineEnv({
  pii: secret("SPELL_PII"),
  previous: secret("SPELL_PREVIOUS_PII"),
  llm: secret("SPELL_LLM"),
});

@DatabaseStorage({
  name: "spelling-storage",
  driver: SqliteDriver.inMemory(),
  auditLogTtl: hours(1),
  ledgerEntriesTtl: hours(1),
  idempotencySecret: secret("SPELL_IDEMPOTENCY"),
  piiSecret: keys.pii,
  previousPiiSecret: keys.previous,
})
class SpellingStorage {}

@ModelProvider({
  name: "spelling-model-provider",
  description: "A server",
  driver: OpenAiCompatibleDriver({ baseUrl: "http://server.test/v1", apiKey: keys.llm }),
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromResponse(),
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
})
class SpellingProvider {}

type Bound = ReturnType<typeof configureSecrets>;

function applicationWith(secrets: readonly Bound[], extra: { readonly pii?: Class } = {}): Class {
  @Application({
    name: "spelling-application",
    version: "1.0.0",
    workflows: [BookOrderWorkflow],
    budgets: TEST_BUDGETS,
    storage: SpellingStorage,
    providers: [SpellingProvider],
    secrets,
    ...(extra.pii === undefined ? {} : { piiPolicies: [extra.pii] }),
  })
  class SpellingApplication {}
  return SpellingApplication;
}

const assembled = (secrets: readonly Bound[]) =>
  applicationOf(applicationWith(secrets), { withoutIdempotencyKeys: true });

const aws = (extra: Record<string, unknown> = {}) =>
  AwsSecretsManagerProvider({ region: "eu-west-1", ...extra });
const gcp = (extra: Record<string, unknown> = {}) =>
  GcpSecretManagerProvider({ project: "p", ...extra });
const vault = (address = "https://vault.test", extra: Record<string, unknown> = {}) =>
  VaultSecretProvider({
    address,
    auth: { kind: "token", token: secret("SPELL_VAULT_TOKEN") },
    ...extra,
  });
const ARN = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:";

describe("#1619 AC5: one secret spelled two ways", () => {
  it.each<[string, () => Bound[]]>([
    [
      "an ARN and a name",
      () => [
        configureSecrets(keys, aws(), {
          pii: { secretId: "prod/pii", versionId: "v1" },
          llm: `${ARN}prod/pii-AbCdEf`,
        }),
      ],
    ],
    [
      "one field and the whole JSON",
      () => [
        configureSecrets(keys, aws(), {
          pii: { secretId: "prod/app", jsonKey: "pii", versionId: "v1" },
          llm: "prod/app",
        }),
      ],
    ],
    [
      "AWS's default endpoint left out and written",
      () => [
        configureSecrets(keys, aws(), { pii: { secretId: "p", versionId: "v1" } }),
        configureSecrets(
          keys,
          aws({ endpoint: "https://secretsmanager.eu-west-1.amazonaws.com" }),
          { llm: "p" },
        ),
      ],
    ],
    [
      "Google's default endpoint left out and written",
      () => [
        configureSecrets(keys, gcp(), { pii: { secretId: "p", version: "1" } }),
        configureSecrets(keys, gcp({ endpoint: "https://secretmanager.googleapis.com/" }), {
          llm: "p",
        }),
      ],
    ],
    [
      "a Vault address with a slash at its end",
      () => [
        configureSecrets(keys, vault(), { pii: { secretId: "p", version: "3" } }),
        configureSecrets(keys, vault("https://vault.test/"), { llm: "p" }),
      ],
    ],
    [
      "a Vault mount and namespace with slashes around them",
      () => [
        configureSecrets(keys, vault("https://vault.test", { namespace: "team" }), {
          pii: { secretId: "p", version: "3" },
        }),
        configureSecrets(
          keys,
          vault("https://vault.test", { namespace: "team/", engine: { mount: "/secret/" } }),
          { llm: "p" },
        ),
      ],
    ],
    [
      "Vault's only key, named and implied",
      () => [
        configureSecrets(keys, vault(), {
          pii: { secretId: "p", jsonKey: "k", version: "3" },
          llm: "p",
        }),
      ],
    ],
    ...(
      [
        ["dual-stack", "https://secretsmanager.eu-west-1.api.aws"],
        ["VPC", "https://vpce-1.secretsmanager.eu-west-1.vpce.amazonaws.com"],
        ["FIPS", "https://secretsmanager-fips.eu-west-1.amazonaws.com."],
      ] as const
    ).map(([what, endpoint]): [string, () => Bound[]] => [
      `AWS's public endpoint and its ${what} one`,
      () => [
        configureSecrets(keys, aws(), { pii: { secretId: "p", versionId: "v1" } }),
        configureSecrets(keys, aws({ endpoint }), { llm: "p" }),
      ],
    ]),
    [
      "a Vault namespace in the header and in the mount",
      () => [
        configureSecrets(keys, vault("https://vault.test", { namespace: "team" }), {
          pii: { secretId: "p", version: "3" },
        }),
        configureSecrets(
          keys,
          vault("https://vault.test", { engine: { mount: "team/secret", kvVersion: 1 } }),
          { llm: "p" },
        ),
      ],
    ],
    [
      "a Vault KV v1 mount that takes the start of the id",
      () => [
        configureSecrets(keys, vault("https://vault.test", { engine: { mount: "kv" } }), {
          pii: { secretId: "app/p", version: "3" },
        }),
        configureSecrets(
          keys,
          vault("https://vault.test", { engine: { mount: "kv/app", kvVersion: 1 } }),
          { llm: "p" },
        ),
      ],
    ],
    [
      "a Vault host with a last dot",
      () => [
        configureSecrets(keys, vault("https://vault.test:8200"), {
          pii: { secretId: "p", version: "3" },
        }),
        configureSecrets(keys, vault("https://vault.test.:8200/"), { llm: "p" }),
      ],
    ],
  ])("%s is refused by agboss check, with no value read", async (_what, bind) => {
    await expect(assembled(bind())).rejects.toThrow(/\[storage\.secret-shared\]/u);
  });

  it.each<[string, () => Bound[]]>([
    [
      "the ARNs of one name in two accounts",
      () => [
        configureSecrets(keys, aws(), {
          pii: { secretId: `${ARN}app-AbCdEf`, versionId: "v1" },
          llm: "arn:aws:secretsmanager:eu-west-1:999999999999:secret:app-AbCdEf",
        }),
      ],
    ],
    [
      "an ARN of another account than the role the names are asked under",
      () => [
        configureSecrets(
          keys,
          aws({ auth: AwsAuth.iam({ roleArn: "arn:aws:iam::123456789012:role/app" }) }),
          { pii: { secretId: "app", versionId: "v1" } },
        ),
        configureSecrets(keys, aws(), {
          llm: "arn:aws:secretsmanager:eu-west-1:999999999999:secret:app-AbCdEf",
        }),
      ],
    ],
    [
      "one path of Vault at two ports",
      () => [
        configureSecrets(keys, vault("https://vault.test:8200"), {
          pii: { secretId: "p", version: "3" },
        }),
        configureSecrets(keys, vault("https://vault.test:8201"), { llm: "p" }),
      ],
    ],
    [
      "one name at AWS and at a stand-in of it",
      () => [
        configureSecrets(keys, aws(), { pii: { secretId: "p", versionId: "v1" } }),
        configureSecrets(keys, aws({ endpoint: "https://amazonaws.com.test" }), { llm: "p" }),
      ],
    ],
    [
      "two names, one the other with six letters more",
      () => [
        configureSecrets(keys, aws(), {
          pii: { secretId: "prod/pii", versionId: "v1" },
          llm: "prod/pii-AbCdEf",
        }),
      ],
    ],
    [
      "two versions of one secret among the storage's own keys",
      () => [
        configureSecrets(keys, aws(), {
          pii: { secretId: `${ARN}prod/pii-AbCdEf`, versionId: "v2" },
          previous: { secretId: "prod/pii", versionId: "v1" },
        }),
      ],
    ],
  ])("%s are accepted", async (_what, bind) => {
    await expect(assembled(bind())).resolves.toBeDefined();
  });

  it.each<[string, () => Bound[], RegExp]>([
    [
      "an AWS name and an ARN, whose account the name does not say",
      () => [
        configureSecrets(keys, aws(), {
          pii: { secretId: "app", versionId: "v1" },
          llm: `${ARN}app-AbCdEf`,
        }),
      ],
      /name each by its full ARN/u,
    ],
    [
      "two stores of one's own that describe themselves alike",
      () => [
        configureSecrets(keys, heldBy({}), { pii: PII }),
        configureSecrets(keys, heldBy({}), { llm: "pii" }),
      ],
      /give each a `describes` of its own/u,
    ],
  ])("%s: refused, and the message tells the way out", async (_what, bind, wayOut) => {
    await expect(assembled(bind())).rejects.toThrow(wayOut);
  });

  it("an address and an endpoint read from the process are compared as the application starts", async () => {
    const app = await assembled([
      configureSecrets(keys, vault("https://vault.test"), { pii: { secretId: "p", version: "3" } }),
      configureSecrets(keys, vault(env("SPELL_VAULT_ADDR") as never), { llm: "p" }),
    ]);
    expect(() => {
      assertStorageKeysApart(app, { SPELL_VAULT_ADDR: "https://VAULT.test:443/" });
    }).toThrow(/\[storage\.secret-shared\]/u);
  });
});

/** A store of one's own: its place says nothing of what is one secret, so only the values can. */
const heldBy = (held: Readonly<Record<string, string>>): SecretSourceProvider => ({
  kind: "own",
  describes: "own store",
  resolve: ({ secretId }) => Promise.resolve({ value: held[secretId] ?? "" }),
});
const SEALING = 'seal"ing/key-of-the-storage';
const processEnv = { SPELL_IDEMPOTENCY: "idempotency-key", SPELL_PREVIOUS_PII: "previous-key" };

const failureOf = async (
  application: Class,
  env: NodeJS.ProcessEnv = processEnv,
): Promise<Error | undefined> => {
  const built = await builtApplicationOf(
    application,
    { processEnv: env, handleSignals: false },
    {
      clock: new VirtualClock(),
      registersBuild: true,
      idempotencyTestKeys: TEST_IDEMPOTENCY_KEYS,
      piiTestKey: TEST_PSEUDONYM_KEY,
    },
  ).catch((error: unknown) => error);
  if (built instanceof Error) return built;
  await (built as Awaited<ReturnType<typeof builtApplicationOf>>).app.close();
  return undefined;
};

const PII = { secretId: "pii", version: "2026-12-01" };

describe("#1619 AC5: one value under two bindings refuses the start", () => {
  it.each([
    ["the key itself", SEALING],
    ["a JSON secret read whole that holds it", JSON.stringify({ a: { pii: SEALING }, b: 1 })],
    ["a text that holds it", `prefix ${SEALING} suffix`],
  ])("%s: names the bindings, no value and no length", async (_what, llm) => {
    const store = heldBy({ pii: SEALING, llm });
    const failure = await failureOf(
      applicationWith([configureSecrets(keys, store, { pii: PII, llm: "llm" })]),
    );

    expect(failure?.message).toMatch(
      /\[storage\.secret-shared\] the storage's piiSecret .*\bllm\b/u,
    );
    expect(failure?.message).not.toContain(SEALING);
    expect(failure?.message).not.toContain(SEALING.slice(0, 8));
    expect(failure?.message).not.toContain(String(SEALING.length));
  });

  it("a storage key read from the process is compared with what the stores hold", async () => {
    const failure = await failureOf(
      applicationWith([configureSecrets(keys, heldBy({ llm: "from-process" }), { llm: "llm" })]),
      { ...processEnv, SPELL_PII: "from-process" },
    );
    expect(failure?.message).toMatch(/\[storage\.secret-shared\] the storage's piiSecret/u);
  });

  it("a storage key a store holds is compared with what the process holds for the others", async () => {
    const bind = () =>
      applicationWith([configureSecrets(keys, heldBy({ pii: SEALING }), { pii: PII })]);
    const shared = await failureOf(bind(), { ...processEnv, SPELL_LLM: `Bearer ${SEALING}` });
    expect(shared?.message).toMatch(
      /\[storage\.secret-shared\] the storage's piiSecret is the value of SpellingProvider\S*apiKey/u,
    );
    expect(shared?.message).not.toContain(SEALING);
    expect(await failureOf(bind(), { ...processEnv, SPELL_LLM: "another" })).toBeUndefined();
  });

  it("two secrets of the process are not: they were no start's refusal before", async () => {
    const failure = await failureOf(
      applicationWith([
        configureSecrets(keys, heldBy({ previous: "previous-key" }), {
          previous: { secretId: "previous", version: "1" },
        }),
      ]),
      { ...processEnv, SPELL_PII: "one-value", SPELL_LLM: "one-value" },
    );
    expect(failure).toBeUndefined();
  });

  it("a line break around a storage key of the process hides nothing", async () => {
    const failure = await failureOf(
      applicationWith([configureSecrets(keys, heldBy({ llm: "one-key\n" }), { llm: "llm" })]),
      { ...processEnv, SPELL_PII: "one-key\n" },
    );
    expect(failure?.message).toMatch(/\[storage\.secret-shared\]/u);
  });

  it("the field of a JSON secret whose whole text the storage seals under", async () => {
    const store = heldBy({ pii: JSON.stringify({ k: "field-value" }), llm: "field-value" });
    const failure = await failureOf(
      applicationWith([configureSecrets(keys, store, { pii: PII, llm: "llm" })]),
    );
    expect(failure?.message).toMatch(/\[storage\.secret-shared\]/u);
  });

  it("the key of a PII policy is compared too", async () => {
    const policy = defineEnv({ policy: secret("SPELL_POLICY") });
    @PiiPolicy({
      name: "spelling-pii-policy",
      description: "Emails by token",
      rules: [PiiKind.Email.tokenize()],
      secret: policy.policy,
    })
    class SpellingPolicy {}
    const store = heldBy({ policy: "policy-key", llm: "policy-key" });
    const failure = await failureOf(
      applicationWith(
        [
          configureSecrets(policy, store, { policy: { secretId: "policy", version: "v1" } }),
          configureSecrets(keys, store, { llm: "llm" }),
        ],
        { pii: SpellingPolicy },
      ),
      { ...processEnv, SPELL_PII: "another" },
    );
    expect(failure?.message).toMatch(/\[storage\.secret-shared\] the PII policy SpellingPolicy's/u);
  });

  it("two of the storage's own keys may hold one value: a rollout that has not changed it yet", async () => {
    const store = heldBy({ pii: SEALING, previous: SEALING, llm: "other" });
    const failure = await failureOf(
      applicationWith([
        configureSecrets(keys, store, {
          pii: PII,
          previous: { secretId: "previous", version: "2026-11-01" },
          llm: "llm",
        }),
      ]),
      { SPELL_IDEMPOTENCY: "idempotency-key" },
    );
    expect(failure).toBeUndefined();
  });

  it.each(["key\n", " key"])(
    "a sealing key with outer white space is refused: %j",
    async (value) => {
      const failure = await failureOf(
        applicationWith([
          configureSecrets(keys, heldBy({ pii: value, llm: "other" }), { pii: PII, llm: "llm" }),
        ]),
      );
      expect(failure?.message).toBe(
        "[environment.invalid-value] pii: the storage's piiSecret starts or ends with white space in own store, and without it it would be another key, which opens nothing sealed under this one. A key already in use stays in its process variable, to the letter, or is rotated from there: the old key as previousPiiSecret from its variable, a new one as piiSecret in the store. Only a key nothing is sealed under yet is stored anew with no white space around it",
      );
    },
  );
});

describe("#1619: agboss check and gate check know the bindings", () => {
  it("leaves out a bound variable and lists the store's own, required and read", async () => {
    const app = await assembled([
      configureSecrets(keys, vault(env("SPELL_VAULT_ADDR") as never), { llm: env("SPELL_LLM_ID") }),
    ]);
    const listed = referencedVariablesOf(app).map((one) => one.variable);
    expect(listed).not.toContain("SPELL_LLM");
    expect(listed).toEqual(
      expect.arrayContaining(["SPELL_VAULT_ADDR", "SPELL_VAULT_TOKEN", "SPELL_LLM_ID"]),
    );

    const unset = (values: NodeJS.ProcessEnv) =>
      unsetVariablesOf(app, values).map((one) => one.variable);
    expect(unset({})).not.toContain("SPELL_LLM");
    expect(unset({})).toEqual(
      expect.arrayContaining(["SPELL_VAULT_ADDR", "SPELL_VAULT_TOKEN", "SPELL_LLM_ID"]),
    );
    expect(unset({ SPELL_VAULT_ADDR: "https://vault.test" })).not.toContain("SPELL_VAULT_ADDR");
    expect(invalidVariablesOf(app, { SPELL_VAULT_ADDR: "https://vault.test" })).toEqual([]);
  });

  it("lists the variable an interval is read from, and not one of a key that is asked for once", async () => {
    const every = { refreshInterval: env.duration("SPELL_EVERY") };
    const listed = async (target: Parameters<typeof configureSecrets>[2]) =>
      referencedVariablesOf(
        await assembled([
          configureSecrets(keys, vault("https://vault.test"), target as never, every),
        ]),
      ).map((one) => one.variable);
    expect(await listed({ llm: "llm" })).toContain("SPELL_EVERY");
    expect(await listed({ llm: { secretId: "llm", version: "3" } })).not.toContain("SPELL_EVERY");
  });

  it("an application that binds nothing lists what it did", async () => {
    const app = await assembled([]);
    expect(referencedVariablesOf(app).map((one) => one.variable)).toContain("SPELL_LLM");
  });
});
