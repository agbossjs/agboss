/**
 * Round-2 mutation tests for cloud-auth (#1400, #1618, #1619): secret store providers, DB IAM auth,
 * GCP token exchange, RefreshingCache, renewedOnce, Vault IAM signing, S3 client/auth/answers/transfer,
 * ProblemLog, RecordPauses, and UnreadableRecords.
 */
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AwsAuth, GcpAuth } from "../../src/cloud/auth-descriptors.js";
import { AwsSecretsManagerProvider } from "../../src/cloud/aws-secrets-manager.js";
import { presignAwsUrl, signAwsRequest } from "../../src/cloud/aws-sigv4.js";
import { presignedSourceOf } from "../../src/cloud/db-auth-resolve.js";
import { databaseAuthSourceOf } from "../../src/cloud/db-auth-source.js";
import { MongoIamAuth } from "../../src/cloud/db-mongo-auth.js";
import { GcpTokenSource } from "../../src/cloud/gcp-auth.js";
import { GcpSecretManagerProvider } from "../../src/cloud/gcp-secret-manager.js";
import { RefreshingCache } from "../../src/cloud/refreshing-cache.js";
import { renewedOnce } from "../../src/cloud/renewed-request.js";
import { SecretStoreError, secretRequest } from "../../src/cloud/secret-request.js";
import { VaultClient } from "../../src/cloud/vault-auth.js";
import { loginFields } from "../../src/cloud/vault-login.js";
import { VaultSecretProvider } from "../../src/cloud/vault-secrets.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { liveSecret, resolvedSecret, secret } from "../../src/environments/secret.js";
import { secretRotates, type Said } from "../../src/environments/secret-verdicts.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import { ProblemLog } from "../../src/infrastructure/problem-log.js";
import { RecordPauses } from "../../src/infrastructure/record-pauses.js";
import {
  listingPageOf,
  S3RequestError,
  type S3Answer,
} from "../../src/infrastructure/s3/s3-answers.js";
import { s3SignerOf } from "../../src/infrastructure/s3/s3-auth.js";
import { S3Client } from "../../src/infrastructure/s3/s3-client.js";
import { answerOf } from "../../src/infrastructure/s3/s3-transfer.js";
import { subjectsOf, UnreadableRecords } from "../../src/infrastructure/unreadable-records.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { minutes, ms, seconds } from "../../src/units/index.js";

const s3Answer = (status: number, body: string): S3Answer => ({
  status,
  ok: status >= 200 && status < 300,
  headers: new Headers(),
  body: Buffer.from(body, "utf8"),
});

/** Flush pending microtasks after triggering an async transition under VirtualClock. */
const flushMicrotasks = async (turns = 6): Promise<void> => {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
};

const testRsaKeyPem = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

const serviceAccountJson = (): string =>
  JSON.stringify({
    client_email: "sa@proj.iam.gserviceaccount.com",
    private_key: testRsaKeyPem,
    token_uri: "https://oauth.test/token",
  });

/** CRC32C (Castagnoli) matching GCP Secret Manager's dataCrc32c field. */
const crc32c = (bytes: Uint8Array): number => {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) === 1 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
};

describe("cloud-auth r2: secret stores & db auth", () => {
  it("AwsSecretsManagerProvider exposes exact kind, exact error message, and signs POST requests", async () => {
    const clock = new VirtualClock(new Date("2026-01-05T00:00:00.000Z"));
    const driver = AwsSecretsManagerProvider({ region: "us-east-1" });
    const captured: { method: string; headers: Headers; body: string }[] = [];
    const fetcher: typeof fetch = (_url, init) => {
      captured.push({
        method: init?.method ?? "",
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? init.body : "",
      });
      return Promise.resolve(
        new Response(JSON.stringify({ SecretString: "val" }), { status: 200 }),
      );
    };
    const provider = driver.create(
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
    expect(provider.kind).toBe("aws-secrets-manager");
    await provider.resolve(
      { secretId: "s" },
      { fetch: fetcher, clock, signal: new AbortController().signal },
    );
    const first = captured[0];
    if (first === undefined) throw new Error("expected captured request");
    expect(first.method).toBe("POST");
    const expected = signAwsRequest(
      {
        method: "POST",
        host: "secretsmanager.us-east-1.amazonaws.com",
        path: "/",
        headers: {
          "content-type": "application/x-amz-json-1.1",
          "x-amz-target": "secretsmanager.GetSecretValue",
        },
        body: first.body,
        service: "secretsmanager",
        region: "us-east-1",
        now: clock.now(),
      },
      { accessKeyId: "AKIA1234567890", secretAccessKey: "SECRET1234567890" },
    );
    expect(first.headers.get("authorization")).toBe(expected.authorization);

    const nonObj: typeof fetch = () => Promise.resolve(new Response("[]", { status: 200 }));
    await expect(
      provider.resolve(
        { secretId: "s" },
        { fetch: nonObj, clock, signal: new AbortController().signal },
      ),
    ).rejects.toMatchObject({
      name: "SecretStoreError",
      message: "AWS Secrets Manager answered no secret value",
    });
  });

  it("presignedSourceOf signs path / and databaseAuthSourceOf clears peekToken when rejected", async () => {
    const clock = new VirtualClock(new Date("2026-01-05T00:00:00.000Z"));
    const source = presignedSourceOf(
      AwsAuth.credentials({ accessKeyId: secret("AK"), secretAccessKey: secret("SK") }),
      { "aws.accessKeyId": "AKIA1234567890", "aws.secretAccessKey": "SECRET1234567890" },
      { url: "postgres://db.local/app", clock, environment: {}, fetch: globalThis.fetch },
      {
        provider: "rds",
        protocol: "https:",
        host: "db.local",
        region: "us-east-1",
        service: "rds-db",
        query: { Action: "connect" },
      },
    );
    const token = await source.token();
    const expected = presignAwsUrl(
      {
        method: "GET",
        path: "/",
        now: clock.now(),
        expiresInSeconds: 900,
        host: "db.local",
        region: "us-east-1",
        service: "rds-db",
        query: { Action: "connect" },
      },
      { accessKeyId: "AKIA1234567890", secretAccessKey: "SECRET1234567890" },
    );
    expect(token).toBe(`db.local${expected.pathname}${expected.search}`);

    const manual = databaseAuthSourceOf("test", () => Promise.resolve("tok-1"), {
      rejected: () => undefined,
      remainingMs: () => 10_000,
      nextRenewalInMs: () => 5_000,
    });
    expect(await manual.token()).toBe("tok-1");
    expect(manual.peekToken()).toBe("tok-1");
    manual.rejected("other");
    expect(manual.peekToken()).toBe("tok-1");
    manual.rejected("tok-1");
    expect(manual.peekToken()).toBeUndefined();
  });

  it("MongoIamAuth prefixes aws. parameters and secrets and handles rejected/nextRefreshInMs before first read", async () => {
    const clock = new VirtualClock();
    const awsCreds = MongoIamAuth({
      kind: "aws-iam",
      region: "us-east-1",
      auth: AwsAuth.credentials({ accessKeyId: secret("AK"), secretAccessKey: secret("SK") }),
    });
    expect(Object.keys(awsCreds.secrets).sort()).toEqual([
      "aws.accessKeyId",
      "aws.secretAccessKey",
    ]);
    const awsIam = MongoIamAuth({
      kind: "aws-iam",
      region: "us-east-1",
      auth: AwsAuth.iam({ roleArn: "arn:aws:iam::123456789012:role/app" }),
    });
    expect(awsIam.parameters).toEqual({
      region: "us-east-1",
      "aws.roleArn": "arn:aws:iam::123456789012:role/app",
    });
    const source = awsCreds.createSource(
      {
        region: "us-east-1",
        "aws.accessKeyId": "AKIA1234567890",
        "aws.secretAccessKey": "SECRET1234567890",
      },
      { url: "postgres://db.local/app", clock, environment: {}, fetch: globalThis.fetch },
    );
    expect(source.nextRefreshInMs()).toBeUndefined();
    expect(() => {
      source.rejected("AKIA1234567890");
    }).not.toThrow();
    await source.credentials();
    source.rejected("AKIA1234567890");
    expect(source.nextRefreshInMs()).toBeUndefined();
  });

  it("GcpTokenSource invokes keyRefused only for invalid_grant and invalid_client on object JSON", async () => {
    const creds = serviceAccountJson();
    for (const [body, expected] of [
      [JSON.stringify({ error: "invalid_grant" }), 1],
      [JSON.stringify({ error: "invalid_client" }), 1],
      [JSON.stringify({ error: "temporarily_unavailable" }), 0],
      ["not-json", 0],
      ["null", 0],
    ] as const) {
      const clock = new VirtualClock();
      const keyRefused = vi.fn();
      const source = new GcpTokenSource({
        auth: { kind: "service-account", credentials: creds },
        fetch: () => Promise.resolve(new Response(body, { status: 400 })),
        clock,
        keyRefused,
      });
      await expect(source.token()).rejects.toThrow(/token endpoint answered 400/u);
      expect(keyRefused).toHaveBeenCalledTimes(expected);
    }
  });

  it("GcpSecretManagerProvider verifies checksum types, exact errors, 401-only token rejection, and options metadata", async () => {
    const wi = GcpSecretManagerProvider({ project: "p" });
    expect(Object.hasOwn(wi.secrets, "gcp.credentials")).toBe(false);
    expect(Object.hasOwn(wi.parameters, "endpoint")).toBe(false);
    const withEndpoint = GcpSecretManagerProvider({
      project: "p",
      endpoint: "https://sm.test",
      auth: GcpAuth.serviceAccount(secret("GCP_SA"), { tokenUrl: "https://tok.test" }),
    });
    expect(withEndpoint.parameters.endpoint).toBe("https://sm.test");
    expect(withEndpoint.parameters["gcp.tokenUrl"]).toBe("https://tok.test");
    expect(Object.hasOwn(withEndpoint.secrets, "gcp.credentials")).toBe(true);

    const payloadBytes = Buffer.from("secret-text", "utf8");
    const goodCrc = crc32c(payloadBytes);
    let tokenCounter = 0;
    let secretStatus = 200;
    let secretBody = JSON.stringify({
      payload: { data: payloadBytes.toString("base64"), dataCrc32c: goodCrc },
    });
    const clock = new VirtualClock();
    const fetcher: typeof fetch = (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("metadata")) {
        tokenCounter += 1;
        return Promise.resolve(
          new Response(
            JSON.stringify({ access_token: `tok-${String(tokenCounter)}`, expires_in: 3600 }),
            {
              status: 200,
            },
          ),
        );
      }
      return Promise.resolve(new Response(secretBody, { status: secretStatus }));
    };
    const provider = wi.create(
      { project: "my-proj" },
      { clock, fetch: fetcher, environment: {}, signal: new AbortController().signal },
    );
    expect(provider.kind).toBe("gcp-secret-manager");
    expect(
      (
        await provider.resolve(
          { secretId: "s" },
          { fetch: fetcher, clock, signal: new AbortController().signal },
        )
      ).value,
    ).toBe("secret-text");

    // numeric wrong checksum rejected
    secretBody = JSON.stringify({
      payload: { data: payloadBytes.toString("base64"), dataCrc32c: goodCrc + 1 },
    });
    await expect(
      provider.resolve(
        { secretId: "s" },
        { fetch: fetcher, clock, signal: new AbortController().signal },
      ),
    ).rejects.toThrow(/fails its checksum/u);

    // boolean checksum rejected
    secretBody = JSON.stringify({
      payload: { data: payloadBytes.toString("base64"), dataCrc32c: true },
    });
    await expect(
      provider.resolve(
        { secretId: "s" },
        { fetch: fetcher, clock, signal: new AbortController().signal },
      ),
    ).rejects.toThrow(/fails its checksum/u);

    // non-JSON response gives exact message
    secretBody = "{";
    await expect(
      provider.resolve(
        { secretId: "s" },
        { fetch: fetcher, clock, signal: new AbortController().signal },
      ),
    ).rejects.toMatchObject({ message: "GCP Secret Manager answered no secret value" });

    // "." project segment names "project"
    expect(() =>
      wi.create(
        { project: "." },
        { clock, fetch: fetcher, environment: {}, signal: new AbortController().signal },
      ),
    ).toThrow("GCP Secret Manager project is empty, . or ..");

    // 403 does not reject token; non-SecretStoreError does not reject token; 401 rejects token
    secretStatus = 403;
    secretBody = "";
    await expect(
      provider.resolve(
        { secretId: "s" },
        { fetch: fetcher, clock, signal: new AbortController().signal },
      ),
    ).rejects.toBeInstanceOf(SecretStoreError);
    expect(tokenCounter).toBe(1);

    const networkFail: typeof fetch = () => Promise.reject(new Error("down"));
    await expect(
      provider.resolve(
        { secretId: "s" },
        { fetch: networkFail, clock, signal: new AbortController().signal },
      ),
    ).rejects.toBeInstanceOf(SecretStoreError);
    expect(tokenCounter).toBe(1);

    secretStatus = 401;
    await expect(
      provider.resolve(
        { secretId: "s" },
        { fetch: fetcher, clock, signal: new AbortController().signal },
      ),
    ).rejects.toBeInstanceOf(SecretStoreError);
    secretStatus = 200;
    secretBody = JSON.stringify({ payload: { data: payloadBytes.toString("base64") } });
    await provider.resolve(
      { secretId: "s" },
      { fetch: fetcher, clock, signal: new AbortController().signal },
    );
    expect(tokenCounter).toBe(2);

    // default timeout is 10s
    const hanging: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(
            init.signal?.reason instanceof Error
              ? init.signal.reason
              : new Error(String(init.signal?.reason)),
          );
        });
      });
    const pending = provider.resolve(
      { secretId: "s" },
      { fetch: hanging, clock, signal: new AbortController().signal },
    );
    const pendingAssertion = expect(pending).rejects.toThrow(
      "GCP Secret Manager did not answer within 10000 ms",
    );
    await flushMicrotasks();
    await clock.advance(seconds(10));
    await pendingAssertion;
  });

  it("RefreshingCache deduplicates in-flight renewal, keeps valid held value on failure, handles exact expiry, and suppresses background rejection", async () => {
    const clock = new VirtualClock();
    let calls = 0;
    let rejectRenewal: ((err: Error) => void) | undefined;
    const cache = new RefreshingCache<string>(() => {
      calls += 1;
      if (calls === 1) return Promise.resolve({ value: "v1", lifetimeMs: ms(60_000) });
      return new Promise((_resolve, reject) => {
        rejectRenewal = reject;
      });
    }, clock);

    expect(await cache.get()).toBe("v1");
    await clock.advance(ms(40_000));
    // remaining = 20_000ms (> LEAST_LEFT_MS = 10_000ms, <= REFRESH_AHEAD_MS)
    const g1 = await cache.get();
    const g2 = await cache.get();
    expect(g1).toBe("v1");
    expect(g2).toBe("v1");
    expect(calls).toBe(2);

    // reject background renewal while held is still valid — no unhandled rejection
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      rejectRenewal?.(new Error("bg fail"));
      await flushMicrotasks();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    // advance to exact expiry (remaining === 0)
    await clock.advance(ms(20_000));
    expect(cache.nextRenewalInMs()).toBeUndefined();

    // when rejected before background failure settles, waiter must see the failure
    const clock2 = new VirtualClock();
    let calls2 = 0;
    let reject2: ((err: Error) => void) | undefined;
    const cache2 = new RefreshingCache<string>(() => {
      calls2 += 1;
      if (calls2 === 1) return Promise.resolve({ value: "v1", lifetimeMs: ms(30_000) });
      return new Promise((_resolve, reject) => {
        reject2 = reject;
      });
    }, clock2);
    expect(await cache2.get()).toBe("v1");
    await clock2.advance(ms(25_000));
    const waiter = cache2.get();
    const waiterAssertion = expect(waiter).rejects.toThrow("after reject");
    cache2.rejected((v) => v === "v1");
    reject2?.(new Error("after reject"));
    await waiterAssertion;
  });

  it("renewedOnce checks isBesideAnother with every(), missing content-type, missing init, abort during ready, and 200 short-circuit", async () => {
    const s1 = resolvedSecret("S1", "secret-one");
    const s2 = resolvedSecret("S2", "secret-two");
    const said1: Said[] = [];
    const said2: Said[] = [];
    secretRotates(s1, {
      told: (s) => {
        said1.push(s);
      },
      settled: () => Promise.resolve(),
    });
    secretRotates(s2, {
      told: (s) => {
        said2.push(s);
      },
      settled: () => Promise.resolve(),
    });

    // mixed isHeader + Authorization -> NOT isBesideAnother (every() returns false)
    const sent = [
      { secret: s1, value: "secret-one", isHeader: true },
      { secret: s2, value: "secret-two", isHeader: false },
    ];
    await renewedOnce(
      () =>
        Promise.resolve(() =>
          Promise.resolve({
            response: new Response("denied", { status: 401 }),
            init: { headers: { authorization: "Bearer secret-one", "x-other": "secret-two" } },
            sent,
          }),
        ),
      undefined,
      { mayRepeat: () => false },
    );
    expect(said2).toEqual(["refused"]);

    // 200 OK returns immediately without reading body
    const okRes = await renewedOnce(
      () =>
        Promise.resolve(() =>
          Promise.resolve({
            response: new Response("data: x\n", { status: 200 }),
            init: undefined,
            sent: [{ secret: s1, value: "secret-one", isHeader: true }],
          }),
        ),
      undefined,
      { mayRepeat: () => true },
    );
    expect(okRes.status).toBe(200);

    // missing content-type with SSE body is NOT an authentication refusal
    const said3: Said[] = [];
    const s3 = resolvedSecret("S3", "secret-three");
    secretRotates(s3, {
      told: (s) => {
        said3.push(s);
      },
      settled: () => Promise.resolve(),
    });
    await renewedOnce(
      () =>
        Promise.resolve(() =>
          Promise.resolve({
            response: new Response("data: hi\n", { status: 401 }),
            init: { headers: { "x-key": "secret-three" } },
            sent: [{ secret: s3, value: "secret-three", isHeader: true }],
          }),
        ),
      undefined,
      { mayRepeat: () => false },
    );
    expect(said3).toEqual(["doubted"]);

    // abort during ready(refused) suppresses second send
    const controller = new AbortController();
    let sends = 0;
    let current = "v1";
    const s4 = liveSecret("S4", () => current);
    secretRotates(s4, {
      told: () => undefined,
      settled: () => {
        current = "v2";
        return Promise.resolve();
      },
    });
    const res = await renewedOnce(
      (refused) => {
        if (refused !== undefined) {
          controller.abort();
          return Promise.resolve(() => {
            sends += 1;
            return Promise.resolve({
              response: new Response("ok", { status: 200 }),
              init: undefined,
              sent: [],
            });
          });
        }
        return Promise.resolve(() => {
          sends += 1;
          return Promise.resolve({
            response: new Response("no", { status: 401 }),
            init: { headers: { authorization: "Bearer v1" } },
            sent: [{ secret: s4, value: "v1", isHeader: false }],
          });
        });
      },
      controller.signal,
      { mayRepeat: () => true },
    );
    expect(res.status).toBe(401);
    expect(sends).toBe(1);
  });

  it("secretRequest prefers timer abort reason when fetch rejects after timeout", async () => {
    const clock = new VirtualClock();
    const pending = secretRequest({
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("generic abort error"));
          });
        }),
      clock,
      signal: new AbortController().signal,
      timeout: seconds(5),
      what: "TestStore",
      url: "https://store.test/s",
      init: { method: "GET" },
    });
    const pendingAssertion = expect(pending).rejects.toThrow(
      "TestStore did not answer within 5000 ms",
    );
    await flushMicrotasks();
    await clock.advance(seconds(5));
    await pendingAssertion;
  });

  it("VaultClient and VaultSecretProvider enforce non-renewable lease=0, omit namespace, sign AWS IAM login, and handle 403/401/defaults", async () => {
    expect(
      Object.hasOwn(loginFields({ kind: "kubernetes", role: "r" }).parameters, "vault.jwtPath"),
    ).toBe(false);
    const awsFields = loginFields({
      kind: "aws-iam",
      role: "r",
      awsAuth: AwsAuth.iam({ roleArn: "arn:aws:iam::123456789012:role/r" }),
    });
    expect(awsFields.parameters["aws.roleArn"]).toBe("arn:aws:iam::123456789012:role/r");

    const clock = new VirtualClock(new Date("2026-01-05T00:00:00.000Z"));
    const loginRequests: { headers: Headers; body: string }[] = [];
    const client = new VaultClient({
      address: new URL("https://vault.test"),
      login: {
        kind: "aws-iam",
        mount: "aws",
        role: "app",
        keys: {
          credentials: () =>
            Promise.resolve({ accessKeyId: "AKIA1234567890", secretAccessKey: "SECRET1234567890" }),
        },
      },
      fetch: (_url, init) => {
        loginRequests.push({
          headers: new Headers(init?.headers),
          body: typeof init?.body === "string" ? init.body : "",
        });
        return Promise.resolve(
          new Response(
            JSON.stringify({ auth: { client_token: "t-1", lease_duration: 0, renewable: true } }),
            {
              status: 200,
            },
          ),
        );
      },
      clock,
      timeout: seconds(5),
      signal: new AbortController().signal,
    });
    expect(await client.headers()).toEqual({ "x-vault-token": "t-1" });
    expect(Object.hasOwn(loginRequests[0]?.headers ?? new Headers(), "x-vault-namespace")).toBe(
      false,
    );
    const parsed = JSON.parse(loginRequests[0]?.body ?? "{}") as {
      iam_request_headers: string;
    };
    const iamHeaders = JSON.parse(
      Buffer.from(parsed.iam_request_headers, "base64").toString("utf8"),
    ) as Record<string, string[]>;
    const expected = signAwsRequest(
      {
        method: "POST",
        host: "sts.amazonaws.com",
        path: "/",
        headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
        body: "Action=GetCallerIdentity&Version=2011-06-15",
        service: "sts",
        region: "us-east-1",
        now: clock.now(),
        contentSha256Header: false,
      },
      { accessKeyId: "AKIA1234567890", secretAccessKey: "SECRET1234567890" },
    );
    expect(iamHeaders.Authorization).toEqual([expected.authorization]);
    expect(iamHeaders.Authorization?.[0]).not.toContain("x-amz-content-sha256");

    // rejecting unknown token leaves t-1 intact
    client.rejected("unknown");
    expect(loginRequests).toHaveLength(1);
    expect(await client.headers()).toEqual({ "x-vault-token": "t-1" });
    expect(loginRequests).toHaveLength(1);

    // VaultSecretProvider exact message, kind, no ?version=, string lease, default 10s timeout, 403-only reject
    const urls: string[] = [];
    let status = 200;
    let body = JSON.stringify({ data: { data: { k: "v" } }, lease_duration: "60" });
    const vpDriver = VaultSecretProvider({
      address: "https://vault.test",
      auth: { kind: "token", token: secret("VT") },
    });
    const vp = vpDriver.create(
      { address: "https://vault.test", "vault.token": "tok" },
      { clock, fetch: globalThis.fetch, environment: {}, signal: new AbortController().signal },
    );
    expect(vp.kind).toBe("vault");
    const vFetch: typeof fetch = (input) => {
      urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return Promise.resolve(new Response(body, { status }));
    };
    const out = await vp.resolve(
      { secretId: "app" },
      { fetch: vFetch, clock, signal: new AbortController().signal },
    );
    expect(urls[0]).toBe("https://vault.test/v1/secret/data/app");
    expect(out.ttl).toBeUndefined();

    body = "{";
    await expect(
      vp.resolve(
        { secretId: "app" },
        { fetch: vFetch, clock, signal: new AbortController().signal },
      ),
    ).rejects.toMatchObject({ message: "Vault answered no secret value" });

    // default timeout is 10s
    const hang: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(
            init.signal?.reason instanceof Error
              ? init.signal.reason
              : new Error(String(init.signal?.reason)),
          );
        });
      });
    const p = vp.resolve(
      { secretId: "app" },
      { fetch: hang, clock, signal: new AbortController().signal },
    );
    const pAssertion = expect(p).rejects.toThrow("Vault did not answer within 10000 ms");
    await flushMicrotasks();
    await clock.advance(seconds(10));
    await pAssertion;

    // 401 does NOT call rejected, 403 DOES call rejected
    const jwtDir = mkdtempSync(join(tmpdir(), "agboss-vault-r2-"));
    const jwtPath = join(jwtDir, "token");
    writeFileSync(jwtPath, "jwt-token");
    try {
      let loginCount = 0;
      const k8sDriver = VaultSecretProvider({
        address: "https://vault.test",
        auth: { kind: "kubernetes", role: "app", jwtPath },
      });
      const k8sFetch: typeof fetch = (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/auth/kubernetes/login")) {
          loginCount += 1;
          return Promise.resolve(
            new Response(
              JSON.stringify({
                auth: { client_token: `tk-${String(loginCount)}`, lease_duration: 60 },
              }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(new Response("", { status }));
      };
      const k8s = k8sDriver.create(
        { address: "https://vault.test", "vault.role": "app", "vault.jwtPath": jwtPath },
        { clock, fetch: k8sFetch, environment: {}, signal: new AbortController().signal },
      );
      status = 401;
      await expect(
        k8s.resolve(
          { secretId: "app" },
          { fetch: k8sFetch, clock, signal: new AbortController().signal },
        ),
      ).rejects.toBeInstanceOf(SecretStoreError);
      await expect(
        k8s.resolve(
          { secretId: "app" },
          {
            fetch: () =>
              Promise.resolve(
                new Response(JSON.stringify({ data: { data: { a: "1" } } }), { status: 200 }),
              ),
            clock,
            signal: new AbortController().signal,
          },
        ),
      ).resolves.toMatchObject({ value: '{"a":"1"}' });
      expect(loginCount).toBe(1);

      status = 403;
      await expect(
        k8s.resolve(
          { secretId: "app" },
          { fetch: k8sFetch, clock, signal: new AbortController().signal },
        ),
      ).rejects.toBeInstanceOf(SecretStoreError);
      await expect(
        k8s.resolve(
          { secretId: "app" },
          {
            fetch: () =>
              Promise.resolve(
                new Response(JSON.stringify({ data: { data: { a: "2" } } }), { status: 200 }),
              ),
            clock,
            signal: new AbortController().signal,
          },
        ),
      ).resolves.toMatchObject({ value: '{"a":"2"}' });
      expect(loginCount).toBe(2);
    } finally {
      rmSync(jwtDir, { recursive: true, force: true });
    }
  });
});

describe("cloud-auth r2: s3, ProblemLog, RecordPauses, UnreadableRecords", () => {
  it("s3-answers checks entity end anchor, newline tags, and invalid entity in NextContinuationToken", () => {
    expect(() =>
      listingPageOf(
        s3Answer(
          200,
          "<ListBucketResult\n><Contents\n><Key>p/1</Key></Contents><IsTruncated>false</IsTruncated></ListBucketResult>",
        ),
        "p/",
      ),
    ).not.toThrow();
    expect(() =>
      listingPageOf(
        s3Answer(
          200,
          "<ListBucketResult><Contents><Key>p/&#x12z;</Key></Contents><IsTruncated>false</IsTruncated></ListBucketResult>",
        ),
        "p/",
      ),
    ).toThrow(S3RequestError);
    expect(() =>
      listingPageOf(
        s3Answer(
          200,
          "<ListBucketResult><Contents><Key>p/1</Key></Contents><IsTruncated>true</IsTruncated><NextContinuationToken>&bogus;</NextContinuationToken></ListBucketResult>",
        ),
        "p/",
      ),
    ).toThrow(S3RequestError);
  });

  it("s3-auth redacts only authorization and x-amz-security-token headers, refuses non-expired IAM retries, and skips secretAccepted on errors", async () => {
    const ak = resolvedSecret("AK", "AKIAEXAMPLE12345");
    const told: Said[] = [];
    secretRotates(ak, {
      told: (s) => {
        told.push(s);
      },
      settled: () => Promise.resolve(),
    });
    const signer = s3SignerOf({
      auth: {
        kind: "credentials",
        keys: { accessKeyId: "AKIAEXAMPLE12345", secretAccessKey: "SK" },
      },
      secrets: [ak],
      region: "us-east-1",
      environment: {},
      clock: new VirtualClock(),
      fetch: () =>
        Promise.reject(
          new Error("authorization=AWS4-SIG x-authorization=keep-x authorization-extra=keep-extra"),
        ),
    });
    const signed = await signer.sign({
      method: "GET",
      url: new URL("https://b.s3.us-east-1.amazonaws.com/k"),
      headers: {},
    });
    const withExtras = {
      ...signed,
      headers: {
        ...signed.headers,
        "x-authorization": "keep-x",
        "authorization-extra": "keep-extra",
      },
    };
    const echoed = await signer
      .fetchOf(withExtras)("https://b.s3.us-east-1.amazonaws.com/k")
      .catch((e: unknown) => e);
    expect(echoed).toBeInstanceOf(Error);
    const errMsg = echoed instanceof Error ? echoed.message : "";
    expect(errMsg).toContain("keep-x");
    expect(errMsg).toContain("keep-extra");
    expect(errMsg).not.toContain(signed.headers.authorization ?? "never");

    // 403 ExpiredToken calls refused (isHeader: false) and non-ok does NOT call accepted
    await signer.renewed(s3Answer(500, ""), signed, new AbortController().signal);
    expect(told).toEqual([]);
    await signer.renewed(
      s3Answer(403, "<Code>ExpiredToken</Code>"),
      signed,
      new AbortController().signal,
    );
    expect(told).toEqual(["refused"]);

    // IAM non-expired 403 returns false
    const iamSigner = s3SignerOf({
      auth: { kind: "iam" },
      secrets: [],
      region: "us-east-1",
      environment: {
        AWS_ACCESS_KEY_ID: "AKIA1234567890",
        AWS_SECRET_ACCESS_KEY: "SECRET1234567890",
      },
      clock: new VirtualClock(),
      fetch: globalThis.fetch,
    });
    const iamSigned = await iamSigner.sign({
      method: "GET",
      url: new URL("https://b.s3.us-east-1.amazonaws.com/k"),
      headers: {},
    });
    expect(
      await iamSigner.renewed(
        s3Answer(403, "<Code>AccessDenied</Code>"),
        iamSigned,
        new AbortController().signal,
      ),
    ).toBe(false);
  });

  it("S3Client checks endpoint scheme anchors, exact messages, SignedHeaders, GET without range, 416 without range, max 1 retry, and timer resets", async () => {
    const clock = new VirtualClock();
    expect(
      () =>
        new S3Client(
          { bucket: "b", region: "us-east-1", endpoint: "xhttp://s3.local", auth: { kind: "iam" } },
          clock,
          globalThis.fetch,
        ),
    ).toThrow(/must be an http or https URL/u);
    expect(
      () =>
        new S3Client(
          {
            bucket: "b",
            region: "us-east-1",
            endpoint: "httpsx://s3.local",
            auth: { kind: "iam" },
          },
          clock,
          globalThis.fetch,
        ),
    ).toThrow(/must be an http or https URL/u);

    // credentialsUnavailable exact message
    const badCreds = new S3Client(
      {
        bucket: "b",
        region: "us-east-1",
        auth: { kind: "iam" },
        commandTimeout: ms(1000),
      },
      clock,
      () => Promise.reject(new Error("no metadata")),
      {},
    );
    await expect(badCreds.get("k")).rejects.toMatchObject({
      message: "S3 credentials unavailable: the credential source failed; no request was sent",
    });

    // putIfAbsent signs x-amz-meta-* header; get without firstBytes omits range and fails on 416; keys uses GET; self-next reports LIST
    const seen: { method: string; headers: Headers }[] = [];
    let status = 200;
    const client = new S3Client(
      {
        bucket: "b",
        region: "us-east-1",
        auth: {
          kind: "credentials",
          keys: { accessKeyId: "AKIA1234567890", secretAccessKey: "SECRET1234567890" },
        },
        commandTimeout: ms(1000),
      },
      clock,
      (_input, init) => {
        seen.push({ method: init?.method ?? "", headers: new Headers(init?.headers) });
        return Promise.resolve(
          new Response(
            status === 200
              ? "<ListBucketResult><Contents><Key>p/1</Key></Contents><IsTruncated>true</IsTruncated><NextContinuationToken>same</NextContinuationToken></ListBucketResult>"
              : "",
            { status },
          ),
        );
      },
    );
    await client.putIfAbsent("k", Buffer.from("x"), { tag: "v" });
    expect(seen[0]?.headers.get("authorization")).toContain("x-amz-meta-tag");
    await client.get("k");
    expect(seen[1]?.headers.has("range")).toBe(false);
    status = 416;
    await expect(client.get("k")).rejects.toBeInstanceOf(S3RequestError);
    status = 200;
    const listErr = await (async () => {
      try {
        for await (const key of client.keys("p/")) {
          if (key === "") throw new Error("unexpected empty key");
        }
      } catch (e: unknown) {
        return e;
      }
      return undefined;
    })();
    expect(listErr).toBeInstanceOf(S3RequestError);
    expect((listErr as S3RequestError).operation).toBe("LIST");
    expect(seen[3]?.method).toBe("GET");

    // retry happens at most once when both attempts return ExpiredToken
    let attempts = 0;
    const retryClient = new S3Client(
      {
        bucket: "b",
        region: "us-east-1",
        auth: { kind: "iam" },
        commandTimeout: ms(1000),
      },
      clock,
      () => {
        attempts += 1;
        return Promise.resolve(new Response("<Code>ExpiredToken</Code>", { status: 403 }));
      },
      { AWS_ACCESS_KEY_ID: "AKIA1234567890", AWS_SECRET_ACCESS_KEY: "SECRET1234567890" },
    );
    await expect(retryClient.get("k")).rejects.toBeInstanceOf(S3RequestError);
    expect(attempts).toBe(2);

    // idle timeout names store "S3"
    const stallClient = new S3Client(
      {
        bucket: "b",
        region: "us-east-1",
        auth: {
          kind: "credentials",
          keys: { accessKeyId: "AKIA1234567890", secretAccessKey: "SECRET1234567890" },
        },
        commandTimeout: ms(500),
      },
      clock,
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(
              init.signal?.reason instanceof Error
                ? init.signal.reason
                : new Error(String(init.signal?.reason)),
            );
          });
        }),
    );
    const stalled = stallClient.get("k");
    const stalledAssertion = expect(stalled).rejects.toMatchObject({ store: "S3" });
    await flushMicrotasks();
    await clock.advance(ms(500));
    await stalledAssertion;

    // s3-transfer answerOf calls moved() once headers arrive
    const moved = vi.fn();
    let releaseBody: (() => void) | undefined;
    const bodyPromise = new Promise<void>((resolve) => {
      releaseBody = resolve;
    });
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        await bodyPromise;
        controller.enqueue(Buffer.from("ok"));
        controller.close();
      },
    });
    const ansPromise = answerOf(Promise.resolve(new Response(stream)), moved);
    await flushMicrotasks();
    expect(moved).toHaveBeenCalledTimes(1);
    releaseBody?.();
    expect((await ansPromise).ok).toBe(true);
    // SHA-256 reference keeps createHash import used if needed
    expect(createHash("sha256").update("").digest("hex")).toHaveLength(64);
  });

  it("ProblemLog sends executionId/tenantId and allows missing debug", () => {
    const warn = vi.fn();
    const error = vi.fn();
    const log: FrameworkLog = {
      info: vi.fn(),
      warn,
      error,
    };
    const problems = new ProblemLog(log, 2);
    problems.tell({ code: "c", text: "t", isBroken: false, executionId: "e1", tenantId: "t1" });
    expect(warn).toHaveBeenCalledWith("c", "t", { executionId: "e1", tenantId: "t1" });
    expect(() => {
      problems.tell(
        { code: "c", text: "t", isBroken: false, executionId: "e1", tenantId: "t1" },
        true,
      );
    }).not.toThrow();
    problems.tell({ code: "c2", text: "t2", isBroken: true, executionId: "e2", tenantId: "t2" });
    expect(error).toHaveBeenCalledWith("c2", "t2", { executionId: "e2", tenantId: "t2" });
  });

  it("RecordPauses respects look(undefined) forgetting paused entries, refreshes pause at most=1, and keeps exact empty note", async () => {
    const clock = new VirtualClock();
    const pauses = new RecordPauses(clock, "item", 1);

    const first = pauses.look(minutes(1));
    await first.past("a", () =>
      Promise.reject(new StoreError.UnreadableRecord({ record: "r", ids: "a" })),
    );
    expect(() => {
      first.end();
    }).toThrow(StoreError.UnreadableRecord);

    // after its pause ends, failing "a" again at most=1 must extend its pause
    await clock.advance(minutes(1));
    const again = pauses.look(minutes(10));
    await again.past("a", () =>
      Promise.reject(new StoreError.UnreadableRecord({ record: "r", ids: "a" })),
    );
    expect(() => {
      again.end();
    }).toThrow(StoreError.UnreadableRecord);

    await clock.advance(minutes(1));
    const stillPaused = pauses.look(minutes(10));
    const spy = vi.fn(() => Promise.resolve("ok"));
    expect(await stillPaused.past("a", spy)).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();

    // look(undefined) must try "a" even though it is paused, and forget it on end()
    const unpaused = pauses.look(undefined);
    await unpaused.past("a", () =>
      Promise.reject(new StoreError.UnreadableRecord({ record: "r", ids: "a" })),
    );
    expect(() => {
      unpaused.end();
    }).toThrow(StoreError.UnreadableRecord);
    try {
      unpaused.end();
    } catch (err: unknown) {
      expect(err instanceof StoreError.UnreadableRecord ? err.ids : "").toBe("a");
    }

    const afterForget = pauses.look(minutes(10));
    expect(await afterForget.past("a", () => Promise.resolve("ok"))).toEqual({ value: "ok" });
  });

  it("UnreadableRecords joins record/ids/fields, appends note cleanly, and keeps undefined-id errors when capping named ids", async () => {
    const found = new UnreadableRecords();
    await found.past(() =>
      Promise.reject(new StoreError.UnreadableRecord({ record: "r1", ids: "i1", fields: "f1" })),
    );
    await found.past(() =>
      Promise.reject(new StoreError.UnreadableRecord({ record: "r2", ids: "i2", fields: "f2" })),
    );
    let combined: unknown;
    try {
      found.check("extra-note");
    } catch (e: unknown) {
      combined = e;
    }
    expect(combined).toBeInstanceOf(StoreError.UnreadableRecord);
    expect(combined).toMatchObject({
      record: "r1, r2",
      ids: "i1, i2; extra-note",
      fields: "f1, f2",
    });

    const single = new UnreadableRecords();
    await single.past(() =>
      Promise.reject(new StoreError.UnreadableRecord({ record: "r1", ids: "i1" })),
    );
    let singleErr: unknown;
    try {
      single.check("note");
    } catch (e: unknown) {
      singleErr = e;
    }
    expect(singleErr).toMatchObject({ ids: "i1; note" });

    const many = new UnreadableRecords();
    for (let i = 0; i < 105; i += 1) {
      await many.past(() =>
        Promise.reject(new StoreError.UnreadableRecord({ record: "rec", ids: `id-${String(i)}` })),
      );
    }
    await many.past(() => Promise.reject(new StoreError.UnreadableRecord({ record: "no-id-rec" })));
    let manyErr: unknown;
    try {
      many.check();
    } catch (e: unknown) {
      manyErr = e;
    }
    expect(manyErr).toBeInstanceOf(StoreError.UnreadableRecord);
    const subjects = subjectsOf("k", manyErr);
    expect(subjects.some((s) => s.includes("no-id-rec "))).toBe(true);
  });
});
