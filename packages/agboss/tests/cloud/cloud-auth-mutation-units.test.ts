/**
 * Direct unit tests killing surviving mutants in cloud auth helpers and secret store providers (#1618, #1619).
 */
import { describe, expect, it, vi } from "vitest";
import { AwsAuth, GcpAuth } from "../../src/cloud/auth-descriptors.js";
import { gcpSettingsOf } from "../../src/cloud/auth-settings.js";
import { isRegionName, stsEndpointOf } from "../../src/cloud/aws-region.js";
import { AwsSecretsManagerProvider } from "../../src/cloud/aws-secrets-manager.js";
import { lastLinkOf } from "../../src/cloud/credentials-unavailable.js";
import { GcpSecretManagerProvider } from "../../src/cloud/gcp-secret-manager.js";
import { RefreshingCache } from "../../src/cloud/refreshing-cache.js";
import { secureEndpointOf } from "../../src/cloud/secure-endpoint.js";
import { VaultSecretProvider } from "../../src/cloud/vault-secrets.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { secret } from "../../src/environments/secret.js";
import { ModelFailure } from "../../src/models/model-failure.js";
import { ModelProviderFailureError } from "../../src/models/transport/failure-error.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { ms, seconds } from "../../src/units/index.js";

describe("#1618: aws-region & secure-endpoint & auth-settings", () => {
  it("isRegionName anchors both ends and stsEndpointOf gives clear message", () => {
    expect(isRegionName("prefix-us-east-1")).toBe(false);
    expect(isRegionName("us-east-1")).toBe(true);
    expect(() => stsEndpointOf("bad-region")).toThrow(
      "AWS credentials: the region is not a region name (us-east-1)",
    );
  });

  it("secureEndpointOf defaults to ConfigError.ModelProvider and uses ConfigError.Option with exact message when asked", () => {
    expect(() => secureEndpointOf("http://remote.test", "MY_URL")).toThrow(
      ConfigError.ModelProvider,
    );
    expect(() => secureEndpointOf("http://remote.test", "MY_URL", "option")).toThrow(
      ConfigError.Option,
    );
    expect(() => secureEndpointOf("http://remote.test", "MY_URL", "option")).toThrow(
      "MY_URL must be an https URL (http only to localhost, 127.0.0.1 or [::1])",
    );
  });

  it("gcpSettingsOf includes tokenUrl for service-account and serviceAccountEmail for workload-identity", () => {
    const sa = gcpSettingsOf({
      kind: "service-account",
      credentials: secret("GCP_CREDS"),
      tokenUrl: "https://token.test",
    });
    expect(sa.parameters).toEqual({ tokenUrl: "https://token.test" });

    const wi = gcpSettingsOf({
      kind: "workload-identity",
      serviceAccountEmail: "sa@proj.iam.gserviceaccount.com",
    });
    expect(wi.parameters).toEqual({
      serviceAccountEmail: "sa@proj.iam.gserviceaccount.com",
    });
  });
});

describe("#1618: credentials-unavailable", () => {
  it("recognizes every AWS workload hint variable and treats non-timeout/network errors as outages", async () => {
    const timeoutErr = new ModelProviderFailureError({
      failure: ModelFailure.Timeout,
    });
    for (const hint of [
      "AWS_WEB_IDENTITY_TOKEN_FILE",
      "AWS_CONTAINER_CREDENTIALS_FULL_URI",
      "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
    ]) {
      await expect(
        lastLinkOf(() => Promise.reject(timeoutErr), {
          defaulted: true,
          environment: { [hint]: "1" },
          advice: "set creds",
        }),
      ).rejects.toBe(timeoutErr);
    }

    const otherErr = new ModelProviderFailureError({
      failure: ModelFailure.RateLimited,
    });
    await expect(
      lastLinkOf(() => Promise.reject(otherErr), {
        defaulted: true,
        environment: {},
        advice: "set creds",
      }),
    ).rejects.toBe(otherErr);

    const netErr = new ModelProviderFailureError({
      failure: ModelFailure.NetworkError,
    });
    await expect(
      lastLinkOf(() => Promise.reject(netErr), {
        defaulted: true,
        environment: {},
        advice: "set creds",
      }),
    ).rejects.toBeInstanceOf(ConfigError.CredentialsUnavailable);

    await expect(
      lastLinkOf(() => Promise.reject(new Error("plain")), {
        defaulted: true,
        environment: {},
        advice: "set creds",
      }),
    ).rejects.toThrow("plain");

    // calling with undefined log should not throw
    await expect(
      lastLinkOf(() => Promise.reject(timeoutErr), {
        defaulted: true,
        environment: {},
        log: undefined,
        advice: "set creds",
      }),
    ).rejects.toBeInstanceOf(ConfigError.CredentialsUnavailable);
  });
});

describe("#1618: RefreshingCache boundaries", () => {
  it("handles expiresAt === Infinity, exact expiry boundary, and concurrent renewal failure while still valid", async () => {
    const clock = new VirtualClock();
    const infinite = new RefreshingCache<string>(
      () => Promise.resolve({ value: "forever", lifetimeMs: Infinity }),
      clock,
    );
    expect(await infinite.get()).toBe("forever");
    expect(infinite.nextRenewalInMs()).toBeUndefined();

    // exact expiry boundary (remaining === 0) must trigger a new fetch
    let count = 0;
    const finite = new RefreshingCache<string>(() => {
      count += 1;
      if (count === 2) return Promise.reject(new Error("transient"));
      return Promise.resolve({ value: `v${String(count)}`, lifetimeMs: ms(1000) });
    }, clock);
    expect(await finite.get()).toBe("v1");
    await clock.advance(ms(950));
    // remaining is 50ms (> 0, <= REFRESH_AHEAD_MS): triggers background renewal that rejects
    expect(await finite.get()).toBe("v1");
    // advance exact remaining 50ms -> remaining === 0: must NOT serve expired value
    await clock.advance(ms(50));
    await expect(finite.get()).rejects.toThrow("transient");
  });
});

describe("#1619: AwsSecretsManagerProvider, GcpSecretManagerProvider, VaultSecretProvider edges", () => {
  it("AwsSecretsManagerProvider handles malformed/non-object JSON, omits VersionId/VersionStage, checks endpoint and kind", async () => {
    const clock = new VirtualClock();
    const driver = AwsSecretsManagerProvider({ region: "us-east-1" });
    expect(driver.kind).toBe("aws-secrets-manager");
    const badEndpoint = AwsSecretsManagerProvider({
      region: "us-east-1",
      endpoint: "http://remote.test",
    });
    expect(() =>
      badEndpoint.create(
        {
          region: "us-east-1",
          endpoint: "http://remote.test",
          accessKeyId: "AK",
          secretAccessKey: "SK",
        },
        { clock, fetch: globalThis.fetch, environment: {}, signal: new AbortController().signal },
      ),
    ).toThrow("AwsSecretsManagerProvider endpoint");

    const bodies: unknown[] = [];
    const fetcher: typeof fetch = (_url, init) => {
      bodies.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}"));
      return Promise.resolve(
        new Response(JSON.stringify({ SecretString: "s", VersionId: 42 }), { status: 200 }),
      );
    };
    const p = driver.create(
      {
        region: "us-east-1",
        "aws.accessKeyId": "AKIA1234567890",
        "aws.secretAccessKey": "SECRET1234567890",
      },
      {
        clock,
        fetch: fetcher,
        environment: {
          AWS_ACCESS_KEY_ID: "AKIA1234567890",
          AWS_SECRET_ACCESS_KEY: "SECRET1234567890",
        },
        signal: new AbortController().signal,
      },
    );
    const out = await p.resolve(
      { secretId: "my-sec" },
      { fetch: fetcher, clock, signal: new AbortController().signal },
    );
    expect(out).toEqual({ value: "s", version: undefined });
    expect(bodies[0]).toEqual({ SecretId: "my-sec" });

    // non-object JSON response throws ownStoreError
    const badFetch: typeof fetch = () => Promise.resolve(new Response("[]", { status: 200 }));
    await expect(
      p.resolve(
        { secretId: "my-sec" },
        { fetch: badFetch, clock, signal: new AbortController().signal },
      ),
    ).rejects.toThrow();

    const invalidJsonFetch: typeof fetch = () =>
      Promise.resolve(new Response("{secret", { status: 200 }));
    await expect(
      p.resolve(
        { secretId: "my-sec" },
        { fetch: invalidJsonFetch, clock, signal: new AbortController().signal },
      ),
    ).rejects.toThrow();
  });

  it("GcpSecretManagerProvider checks empty segment, endpoint option error, kind, non-text checksum, and non-object JSON", async () => {
    const clock = new VirtualClock();
    const driver = GcpSecretManagerProvider({
      project: "my-proj",
      auth: GcpAuth.workloadIdentity({ serviceAccountEmail: "sa@proj.iam.gserviceaccount.com" }),
    });
    expect(driver.kind).toBe("gcp-secret-manager");
    const badGcp = GcpSecretManagerProvider({
      project: "my-proj",
      endpoint: "http://remote.test",
      auth: GcpAuth.workloadIdentity({ serviceAccountEmail: "sa@proj.iam.gserviceaccount.com" }),
    });
    expect(() =>
      badGcp.create(
        { project: "my-proj", endpoint: "http://remote.test" },
        { clock, fetch: globalThis.fetch, environment: {}, signal: new AbortController().signal },
      ),
    ).toThrow(ConfigError.Option);
    expect(() =>
      badGcp.create(
        { project: "my-proj", endpoint: "http://remote.test" },
        { clock, fetch: globalThis.fetch, environment: {}, signal: new AbortController().signal },
      ),
    ).toThrow("GcpSecretManagerProvider endpoint");

    const okFetch: typeof fetch = (url) => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (href.includes("metadata"))
        return Promise.resolve(
          new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 }),
        );
      return Promise.resolve(
        new Response(
          JSON.stringify({
            payload: { data: Buffer.from("v").toString("base64"), dataCrc32c: {} },
          }),
          { status: 200 },
        ),
      );
    };
    const p = driver.create(
      { project: "my-proj" },
      { clock, fetch: okFetch, environment: {}, signal: new AbortController().signal },
    );
    await expect(
      p.resolve({ secretId: "" }, { fetch: okFetch, clock, signal: new AbortController().signal }),
    ).rejects.toThrow(/secret id/u);

    const badJson: typeof fetch = (url) => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (href.includes("metadata"))
        return Promise.resolve(
          new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 }),
        );
      return Promise.resolve(new Response("{bad", { status: 200 }));
    };
    await expect(
      p.resolve({ secretId: "s" }, { fetch: badJson, clock, signal: new AbortController().signal }),
    ).rejects.toThrow();

    const nonObj: typeof fetch = (url) => {
      const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (href.includes("metadata"))
        return Promise.resolve(
          new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 }),
        );
      return Promise.resolve(new Response("null", { status: 200 }));
    };
    await expect(
      p.resolve({ secretId: "s" }, { fetch: nonObj, clock, signal: new AbortController().signal }),
    ).rejects.toThrow();
  });

  it("VaultSecretProvider checks mount segments, kvVersion version immutability regex, kind, address error, and lease ttl > 0", async () => {
    const clock = new VirtualClock();
    const badVault = VaultSecretProvider({
      address: "http://remote.test",
      auth: { kind: "token", token: secret("VAULT_TOKEN") },
    });
    expect(() =>
      badVault.create(
        { address: "http://remote.test", token: "tok" },
        { clock, fetch: globalThis.fetch, environment: {}, signal: new AbortController().signal },
      ),
    ).toThrow("VaultSecretProvider address");
    const badMount = VaultSecretProvider({
      address: "https://vault.test",
      engine: { mount: "kv/./bad", kvVersion: 2 },
      auth: { kind: "token", token: secret("VAULT_TOKEN") },
    });
    expect(() =>
      badMount.create(
        { address: "https://vault.test", "vault.token": "tok" },
        { clock, fetch: globalThis.fetch, environment: {}, signal: new AbortController().signal },
      ),
    ).toThrow("VaultSecretProvider: engine.mount has an empty, . or .. segment");

    const driver = VaultSecretProvider({
      address: "https://vault.test",
      engine: { mount: "kv", kvVersion: 2 },
      auth: { kind: "token", token: secret("VAULT_TOKEN") },
    });
    expect(driver.kind).toBe("vault");
    expect(driver.isImmutableVersion?.("01")).toBe(false);
    expect(driver.isImmutableVersion?.("12")).toBe(true);

    const fetchV2: typeof fetch = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            data: { data: { k: "v" }, metadata: { version: 3 } },
            lease_duration: 0,
          }),
          { status: 200 },
        ),
      ),
    );
    const p = driver.create(
      { address: "https://vault.test", "vault.token": "tok" },
      { clock, fetch: fetchV2, environment: {}, signal: new AbortController().signal },
    );
    const out = await p.resolve(
      { secretId: "app" },
      { fetch: fetchV2, clock, signal: new AbortController().signal },
    );
    expect(out.ttl).toBeUndefined();
    expect(out.version).toBe("3");

    // secret id with empty segment rejected
    await expect(
      p.resolve(
        { secretId: "a//b" },
        { fetch: fetchV2, clock, signal: new AbortController().signal },
      ),
    ).rejects.toThrow("secret id has an empty, . or .. segment");

    // invalid JSON response rejected
    const badFetch: typeof fetch = () => Promise.resolve(new Response("{bad", { status: 200 }));
    await expect(
      p.resolve(
        { secretId: "app" },
        { fetch: badFetch, clock, signal: new AbortController().signal },
      ),
    ).rejects.toThrow();

    // kv v1 ignores metadata version
    const v1Driver = VaultSecretProvider({
      address: "https://vault.test",
      engine: { mount: "kv", kvVersion: 1 },
      auth: { kind: "token", token: secret("VAULT_TOKEN") },
    });
    const fetchV1: typeof fetch = () =>
      Promise.resolve(
        new Response(
          JSON.stringify({ data: { k: "v", metadata: { version: 9 } }, lease_duration: 30 }),
          { status: 200 },
        ),
      );
    const p1 = v1Driver.create(
      { address: "https://vault.test", "vault.token": "tok" },
      { clock, fetch: fetchV1, environment: {}, signal: new AbortController().signal },
    );
    const out1 = await p1.resolve(
      { secretId: "app" },
      { fetch: fetchV1, clock, signal: new AbortController().signal },
    );
    expect(out1.version).toBeUndefined();
    expect(out1.ttl).toBe(seconds(30));
  });
});
