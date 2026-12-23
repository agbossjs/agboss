/** #1618 AC4: the auth descriptors are plain frozen data: references kept, nothing read, nothing loaded. */
import { describe, expect, it } from "vitest";
import { AwsAuth, AzureAuth, GcpAuth } from "../../src/cloud/auth-descriptors.js";
import { awsSettingsOf, azureSettingsOf } from "../../src/cloud/auth-settings.js";
import { env, secret } from "../../src/environments/index.js";

describe("#1618 AC4: AwsAuth", () => {
  it("iam() is a frozen plain object with only the options that were set", () => {
    const bare = AwsAuth.iam();
    const role = AwsAuth.iam({
      roleArn: env("ROLE_ARN"),
      externalId: "ext",
      roleSessionName: undefined,
    });

    expect(bare).toEqual({ kind: "iam" });
    expect(role).toEqual({ kind: "iam", roleArn: env("ROLE_ARN"), externalId: "ext" });
    expect(Object.isFrozen(role)).toBe(true);
    expect(Object.getPrototypeOf(role)).toBe(Object.prototype);
  });

  it("credentials() keeps the references of its secrets", () => {
    const auth = AwsAuth.credentials({
      accessKeyId: secret("AWS_ACCESS_KEY_ID"),
      secretAccessKey: secret("AWS_SECRET_ACCESS_KEY"),
      sessionToken: secret.optional("AWS_SESSION_TOKEN"),
    });

    expect(auth.kind).toBe("credentials");
    expect(Object.keys(auth)).toEqual(["kind", "accessKeyId", "secretAccessKey", "sessionToken"]);
  });

  it("is told apart for the driver: iam asks the process for no secret, credentials for each", () => {
    const iam = awsSettingsOf(AwsAuth.iam({ roleArn: "arn:aws:iam::1:role/r" }));
    const keys = awsSettingsOf(
      AwsAuth.credentials({ accessKeyId: secret("A"), secretAccessKey: secret("B") }),
    );

    expect(iam).toEqual({
      parameters: { roleArn: "arn:aws:iam::1:role/r" },
      secrets: {},
      label: "aws-iam",
    });
    expect(Object.keys(keys.secrets)).toEqual(["accessKeyId", "secretAccessKey"]);
    expect(keys.label).toBe("aws-credentials");
  });
});

describe("#1618 AC4: AzureAuth", () => {
  it("apiKey() holds the secret, which the driver sends as its own key", () => {
    const key = secret("AZURE_OPENAI_API_KEY");

    expect(AzureAuth.apiKey(key)).toEqual({ kind: "api-key", apiKey: key });
    expect(azureSettingsOf(AzureAuth.apiKey(key))).toEqual({
      parameters: {},
      secrets: {},
      apiKey: key,
      label: "azure-api-key",
    });
  });

  it("entraId() with no options is a workload that asks the process for nothing", () => {
    expect(AzureAuth.entraId()).toEqual({ kind: "entra-id" });
    expect(azureSettingsOf(AzureAuth.entraId())).toEqual({
      parameters: {},
      secrets: {},
      label: "azure-entra-id",
    });
  });

  it("entraId() keeps the settings and the one secret apart", () => {
    const settings = azureSettingsOf(
      AzureAuth.entraId({
        clientId: env("AZURE_CLIENT_ID"),
        tenantId: "t",
        clientSecret: secret("AZURE_CLIENT_SECRET"),
        scope: "s",
        authorityHost: "https://a.test",
      }),
    );

    expect(Object.keys(settings.parameters)).toEqual([
      "clientId",
      "tenantId",
      "scope",
      "authorityHost",
    ]);
    expect(Object.keys(settings.secrets)).toEqual(["clientSecret"]);
  });
});

describe("#1618: GcpAuth", () => {
  it("serviceAccount() keeps its key's secret, its scopes frozen", () => {
    const auth = GcpAuth.serviceAccount(secret("GCP_KEY"), {
      scopes: ["a", "b"],
      tokenUrl: "https://t.test",
    });

    expect(auth).toEqual({
      kind: "service-account",
      credentials: secret("GCP_KEY"),
      tokenUrl: "https://t.test",
      scopes: ["a", "b"],
    });
    expect(Object.isFrozen(auth)).toBe(true);
    const scopes = "scopes" in auth ? auth.scopes : undefined;
    expect(scopes).toEqual(["a", "b"]);
    expect(Object.isFrozen(scopes)).toBe(true);
  });

  it("workloadIdentity() with no options holds nothing but its kind", () => {
    expect(GcpAuth.workloadIdentity()).toEqual({ kind: "workload-identity" });
    expect(GcpAuth.workloadIdentity({ serviceAccountEmail: "x@y.z", scopes: ["a"] })).toEqual({
      kind: "workload-identity",
      serviceAccountEmail: "x@y.z",
      scopes: ["a"],
    });
  });
});
