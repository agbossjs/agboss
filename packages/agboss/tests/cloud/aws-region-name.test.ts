/**
 * #1619: an AWS region is put in the name of the host a workload's identity token, its session token or a signed request goes
 * to, so what is no region's name is refused before any of them is read or sent.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stsEndpointOf } from "../../src/cloud/aws-credentials.js";
import { AwsSecretsManagerProvider } from "../../src/cloud/aws-secrets-manager.js";
import type { DatabaseAuthContext } from "../../src/cloud/db-auth-source.js";
import { RdsIamAuth, RedisIamAuth } from "../../src/cloud/db-iam-auth.js";
import { MongoIamAuth } from "../../src/cloud/db-mongo-auth.js";
import { GcpSecretManagerProvider } from "../../src/cloud/gcp-secret-manager.js";
import { VaultSecretProvider } from "../../src/cloud/vault-secrets.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { secret } from "../../src/environments/secret.js";
import { bedrockEndpointOf } from "../../src/models/bedrock/bedrock-drivers.js";
import { newClock, routed } from "./cloud.fixture.js";

const folder = mkdtempSync(join(tmpdir(), "agboss-region-"));
const file = join(folder, "token");
beforeAll(() => {
  writeFileSync(file, "POD-JWT");
});
afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
});

const EVIL = [
  "evil.test/#",
  "evil.test",
  "us-east-1.evil.test/",
  "",
  "US-EAST-1",
  "us-east-1@evil",
];
const webIdentity = () => ({
  AWS_WEB_IDENTITY_TOKEN_FILE: file,
  AWS_ROLE_ARN: "arn:aws:iam::1:role/r",
});

describe("#1619: a region that is no region's name", () => {
  it.each(EVIL)("%j: no store and no database login is made, and nothing is sent", (region) => {
    const { fetch, asked } = routed();
    const clock = newClock();
    const context: DatabaseAuthContext = {
      url: "postgres://u@db.internal/app",
      clock,
      fetch,
      environment: webIdentity(),
    };
    const made = [
      () =>
        AwsSecretsManagerProvider({ region: "eu-west-1" }).create(
          { region },
          { clock, fetch, environment: webIdentity() },
        ),
      () => RdsIamAuth({ region: "eu-west-1" }).createSource({ region }, context),
      () =>
        RedisIamAuth({
          cloud: "aws",
          region: "eu-west-1",
          clusterName: "c",
          userId: "u",
        }).createSource({ region, clusterName: "c", userId: "u" }, context),
      () =>
        MongoIamAuth({ kind: "aws-iam", region: "eu-west-1" }).createSource({ region }, context),
    ];
    for (const make of made) {
      expect(make).toThrow(ConfigError.Option);
      expect(make).toThrow(/region/u);
    }
    expect(asked).toEqual([]);
  });

  it("is refused by the STS endpoint itself too, the last guard, without quoting it", () => {
    expect(() => stsEndpointOf("evil.test/#")).toThrow(ConfigError.ModelProvider);
    expect(() => stsEndpointOf("evil.test/#")).not.toThrow(/evil/u);
    expect(stsEndpointOf("us-gov-west-1")).toBe("https://sts.us-gov-west-1.amazonaws.com/");
    expect(stsEndpointOf("cn-north-1")).toBe("https://sts.cn-north-1.amazonaws.com.cn/");
    // the European Sovereign Cloud, whose partition has a domain of its own
    expect(stsEndpointOf("eusc-de-east-1")).toBe("https://sts.eusc-de-east-1.amazonaws.eu/");
  });
});

describe("#1619: a region of the European Sovereign Cloud", () => {
  it("asks Secrets Manager and Bedrock on its partition's domain", async () => {
    const region = "eusc-de-east-1";
    const { fetch, asked } = routed();
    const clock = newClock();
    const store = AwsSecretsManagerProvider({ region }).create(
      { region },
      { clock, fetch, environment: { AWS_ACCESS_KEY_ID: "a", AWS_SECRET_ACCESS_KEY: "b" } },
    );
    await store
      .resolve({ secretId: "p" }, { fetch, clock, signal: new AbortController().signal })
      .catch(() => undefined);
    expect(asked.map((one) => one.url)).toEqual([
      "https://secretsmanager.eusc-de-east-1.amazonaws.eu/",
    ]);
    expect(bedrockEndpointOf({ region })).toBe(
      "https://bedrock-runtime.eusc-de-east-1.amazonaws.eu",
    );
  });
});

describe("#1619: a path segment that would leave the store's path", () => {
  const call = () => {
    const { fetch, asked } = routed();
    const clock = newClock();
    return { asked, clock, fetch, context: { fetch, clock, signal: new AbortController().signal } };
  };

  it.each([
    ["..", "s"],
    ["p", ".."],
    ["p", "."],
  ])("Google, project %s and secret %s: refused, no request to the store", async (project, id) => {
    const { asked, clock, fetch, context } = call();
    const resolved = Promise.resolve().then(() =>
      GcpSecretManagerProvider({ project })
        .create({ project }, { clock, fetch, environment: {} })
        .resolve({ secretId: id }, context),
    );
    await expect(resolved).rejects.toThrow(/is empty, \. or \.\./u);
    expect(asked.filter((one) => one.url.includes("secretmanager"))).toEqual([]);
  });

  it.each(["../sys", "a/../../sys", "a//b", ""])(
    "Vault, the mount %j is refused where the store is declared or made",
    (mount) => {
      const { clock, fetch } = call();
      expect(() =>
        VaultSecretProvider({
          address: "https://vault.test",
          auth: { kind: "token", token: secret("T") },
          engine: { mount },
        }).create(
          { address: "https://vault.test", "vault.token": "t" },
          { clock, fetch, environment: {} },
        ),
      ).toThrow(ConfigError.Option);
    },
  );
});
