/**
 * #1619 AC5: `agboss describe` says which store holds which secret and under which login — the store, the secret id,
 * the key — never a value, a token or a store's answer.
 */
import { describe, expect, it } from "vitest";
import { Application } from "../../src/application/application.js";
import { applicationOf } from "../../src/application/assemble.js";
import { AwsSecretsManagerProvider } from "../../src/cloud/aws-secrets-manager.js";
import { VaultSecretProvider } from "../../src/cloud/vault-secrets.js";
import type { SecretSourceProvider } from "../../src/environments/secret-runtime.js";
import { configureSecrets, defineEnv, env, secret } from "../../src/index.js";
import { describeAssembledApplication } from "../../src/describe/describe-application.js";
import { applicationDataOf } from "../../src/describe/describe-data.js";
import { Ttl } from "../../src/units/index.js";
import { BookOrderWorkflow } from "../app/fixtures/rotation/rotation.application.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";

const appEnv = defineEnv({
  apiKey: secret("DESC_API_KEY"),
  dbUrl: secret("DESC_DB_URL"),
  region: env("DESC_REGION", { default: "eu" }),
});

const custom: SecretSourceProvider = {
  kind: "own",
  describes: "the enterprise vault",
  resolve: () => Promise.resolve({ value: "x" }),
};

async function describedWith(secrets: ReturnType<typeof configureSecrets>[]): Promise<string[]> {
  @Application({
    name: "described-secrets-application",
    version: "1.0.0",
    workflows: [BookOrderWorkflow],
    budgets: TEST_BUDGETS,
    secrets,
  })
  class DescribedApplication {}
  return describeAssembledApplication(
    await applicationOf(DescribedApplication, { withoutIdempotencyKeys: true }),
  );
}

describe("#1619 AC5: describe's secrets section", () => {
  it("lists each bound key with its store's description, the secret id, the JSON key and the version", async () => {
    const lines = await describedWith([
      configureSecrets(
        appEnv,
        VaultSecretProvider({
          address: "https://vault.internal:8200",
          auth: { kind: "token", token: secret("DESC_VAULT_TOKEN") },
        }),
        { apiKey: { secretId: "agboss/llm", jsonKey: "key", version: "3" } },
      ),
      configureSecrets(appEnv, AwsSecretsManagerProvider({ region: "eu-west-1" }), {
        dbUrl: env("DESC_DB_SECRET"),
      }),
    ]);

    const at = lines.indexOf("secrets");
    expect(lines.slice(at, at + 3)).toEqual([
      "secrets",
      "  apiKey → vault https://vault.internal:8200 (secret/agboss/llm#key) via token (version 3) · pinned",
      "  dbUrl → aws-secrets-manager (aws-iam) $DESC_DB_SECRET",
    ]);
  });

  it("shows a Vault's address without what a URL can hide in it, an engine of its own, and an env(…) by its name", async () => {
    const vaultAt = (address: string | ReturnType<typeof env>, mount?: string) =>
      VaultSecretProvider({
        address,
        auth: { kind: "kubernetes", role: "app" },
        ...(mount === undefined ? {} : { engine: { mount } }),
      });
    const lines = await describedWith([
      configureSecrets(
        appEnv,
        vaultAt("https://root:hvs.LEAK@vault.internal:8200/v1?token=LEAK#LEAK", "team/kv"),
        { apiKey: "agboss/llm" },
      ),
      configureSecrets(appEnv, vaultAt(env("DESC_VAULT_ADDR")), { dbUrl: "agboss/db" }),
    ]);
    expect(lines).toContain(
      "  apiKey → vault https://vault.internal:8200 (team/kv/agboss/llm) via kubernetes",
    );
    expect(lines).toContain("  dbUrl → vault $DESC_VAULT_ADDR (secret/agboss/db) via kubernetes");
    expect(lines.join("\n")).not.toContain("LEAK");
  });

  it("says a key is asked once, which pins no version, when its interval is Ttl.Forever", async () => {
    const lines = await describedWith([
      configureSecrets(appEnv, custom, { apiKey: "prod/key" }, { refreshInterval: Ttl.Forever }),
    ]);
    expect(lines).toContain("  apiKey → the enterprise vault prod/key · asked once");
  });

  it("calls no stage and no latest pinned", async () => {
    const lines = await describedWith([
      configureSecrets(appEnv, AwsSecretsManagerProvider({ region: "eu-west-1" }), {
        apiKey: { secretId: "prod/key", version: "AWSCURRENT" },
      }),
      configureSecrets(appEnv, custom, { dbUrl: { secretId: "prod/db", version: "latest" } }),
    ]);
    expect(lines).toContain(
      "  apiKey → aws-secrets-manager (aws-iam) prod/key (version AWSCURRENT)",
    );
    expect(lines).toContain("  dbUrl → the enterprise vault prod/db (version latest)");
  });

  it("prints nothing when no secret is bound", async () => {
    expect((await describedWith([])).includes("secrets")).toBe(false);
  });

  it("never prints a value or a variable's reveal mask", async () => {
    const lines = await describedWith([configureSecrets(appEnv, custom, { apiKey: "prod/key" })]);
    expect(lines.join("\n")).not.toMatch(/\*\*\*/u);
  });
});

describe("#1619: describe's exact versions", () => {
  it("says a versionId, which is the one pin of an AWS secret", async () => {
    const lines = await describedWith([
      configureSecrets(appEnv, AwsSecretsManagerProvider({ region: "eu-west-1" }), {
        apiKey: { secretId: "prod/key", versionId: "abc-123" },
      }),
    ]);
    expect(lines).toContain(
      "  apiKey → aws-secrets-manager (aws-iam) prod/key (versionId abc-123) · pinned",
    );
  });
});

describe("#1619 AC5: describe JSON secrets field", () => {
  it("projects bound secrets with store, coordinate and renewal mode, and omits the field when none", async () => {
    @Application({
      name: "described-json-secrets-application",
      version: "1.0.0",
      workflows: [BookOrderWorkflow],
      budgets: TEST_BUDGETS,
      secrets: [
        configureSecrets(
          appEnv,
          VaultSecretProvider({
            address: "https://vault.internal:8200",
            auth: { kind: "token", token: secret("DESC_VAULT_TOKEN") },
          }),
          { apiKey: { secretId: "agboss/llm", jsonKey: "key", version: "3" } },
        ),
        configureSecrets(appEnv, custom, { dbUrl: "prod/db" }, { refreshInterval: Ttl.Forever }),
      ],
    })
    class WithSecretsApplication {}

    const withData = applicationDataOf(
      await applicationOf(WithSecretsApplication, { withoutIdempotencyKeys: true }),
    );
    expect(withData.secrets).toEqual([
      {
        key: "apiKey",
        store: "vault https://vault.internal:8200 (token)",
        mount: "secret",
        secretId: "agboss/llm",
        jsonKey: "key",
        version: "3",
        renewal: "pinned",
      },
      {
        key: "dbUrl",
        store: "the enterprise vault",
        secretId: "prod/db",
        renewal: "asked-once",
      },
    ]);

    @Application({
      name: "described-json-no-secrets-application",
      version: "1.0.0",
      workflows: [BookOrderWorkflow],
      budgets: TEST_BUDGETS,
    })
    class WithoutSecretsApplication {}

    const withoutData = applicationDataOf(
      await applicationOf(WithoutSecretsApplication, { withoutIdempotencyKeys: true }),
    );
    expect(withoutData.secrets).toBeUndefined();
  });
});
