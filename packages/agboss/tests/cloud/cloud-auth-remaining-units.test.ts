/**
 * Direct behavior tests for remaining surviving/uncovered mutants in `cloud-auth` (#1400, #1618, #1619):
 * db-auth-resolve, db-iam-auth, renewed-request, secret-places, secret-request, vault-auth, vault-login,
 * and unreadable-records.
 */
import { describe, expect, it, vi } from "vitest";
import { GcpAuth } from "../../src/cloud/auth-descriptors.js";
import {
  descriptor,
  googleSourceOf,
  presignedSourceOf,
  required,
  resolvedAwsOf,
  resolvedGcpOf,
} from "../../src/cloud/db-auth-resolve.js";
import { CloudSqlIamAuth, RdsIamAuth, RedisIamAuth } from "../../src/cloud/db-iam-auth.js";
import { MOST_REFRESH_GAP_MS, RefreshingCache } from "../../src/cloud/refreshing-cache.js";
import { keptKeysOf, renewedOnce, secretsRenewed } from "../../src/cloud/renewed-request.js";
import { canonicalPlaceOf } from "../../src/cloud/secret-places.js";
import {
  isOwnStoreError,
  ownStoreError,
  secretRequest,
  SecretStoreError,
  withCredential,
} from "../../src/cloud/secret-request.js";
import { VaultClient } from "../../src/cloud/vault-auth.js";
import { loginFields, loginOf } from "../../src/cloud/vault-login.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { secret } from "../../src/environments/secret.js";
import type { Clock } from "../../src/infrastructure/clock.js";
import {
  isUntried,
  subjectsOf,
  UnreadableRecords,
  untriedFailure,
} from "../../src/infrastructure/unreadable-records.js";
import type { AnsweredRequest, SentSecret } from "../../src/models/secret-refusals.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { ms } from "../../src/units/index.js";
import { rotating, TestStore } from "../environments/support/rotating.js";

const requestUrlOf = (input: string | URL | Request): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

const headerValueOf = (headers: RequestInit["headers"], name: string): string | null =>
  new Headers(headers).get(name);

describe("#1619: db-auth-resolve", () => {
  it("refuses empty strings in required(), includes apiKey secrets in descriptor(), and preserves AWS/GCP resolved shapes", () => {
    expect(() => required({ k: "" }, "k")).toThrow("database IAM auth: k is not set");
    expect(() => required({}, "k")).toThrow("database IAM auth: k is not set");
    expect(required({ k: "v" }, "k")).toBe("v");

    const saRef = secret("GCP_SA");
    const withApiKey = descriptor({
      kind: "cloud-sql-iam",
      label: "cloud-sql",
      parameters: {},
      settings: { label: "api-key", parameters: {}, secrets: {}, apiKey: saRef },
      prefix: "gcp.",
      createSource: () => {
        throw new Error("unused");
      },
    });
    expect(withApiKey.secrets).toEqual({ "gcp.credentials": saRef });

    const withoutApiKey = descriptor({
      kind: "cloud-sql-iam",
      label: "cloud-sql",
      parameters: {},
      settings: { label: "wi", parameters: {}, secrets: {} },
      prefix: "gcp.",
      createSource: () => {
        throw new Error("unused");
      },
    });
    expect(withoutApiKey.secrets).toEqual({});

    const awsIam = resolvedAwsOf(
      { kind: "iam", metadataTimeout: ms(1000), exchangeTimeout: ms(2000) },
      {
        "aws.roleArn": "arn:aws:iam::123:role/r",
        "aws.externalId": "ext",
        "aws.roleSessionName": "sess",
      },
    );
    expect(awsIam).toEqual({
      kind: "iam",
      roleArn: "arn:aws:iam::123:role/r",
      externalId: "ext",
      roleSessionName: "sess",
      metadataTimeout: ms(1000),
      exchangeTimeout: ms(2000),
    });

    const gcpWi = resolvedGcpOf(
      GcpAuth.workloadIdentity({ metadataTimeout: ms(1500) }),
      { "gcp.serviceAccountEmail": "sa@proj.iam.gserviceaccount.com" },
      "scope-a",
    );
    expect(gcpWi).toEqual({
      kind: "workload-identity",
      serviceAccountEmail: "sa@proj.iam.gserviceaccount.com",
      scopes: ["scope-a"],
      metadataTimeout: ms(1500),
    });

    const gcpSa = resolvedGcpOf(
      { kind: "service-account", credentials: saRef, exchangeTimeout: ms(2500) },
      { "gcp.credentials": '{"type":"service_account"}', "gcp.tokenUrl": "https://tok.test" },
      "scope-b",
    );
    expect(gcpSa).toEqual({
      kind: "service-account",
      credentials: '{"type":"service_account"}',
      tokenUrl: "https://tok.test",
      scopes: ["scope-b"],
      exchangeTimeout: ms(2500),
    });
    expect(() =>
      resolvedGcpOf({ kind: "service-account", credentials: saRef }, {}, "scope-b"),
    ).toThrow("database IAM auth: gcp.credentials is not set");
  });

  it("presigns path / and drops AWS keys again at the exact MOST_REFRESH_GAP_MS boundary", async () => {
    const clock = new VirtualClock();
    let fetchCount = 0;
    const fakeFetch: typeof fetch = () => {
      fetchCount += 1;
      const suffix = String(fetchCount);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            AccessKeyId: `AK${suffix}`,
            SecretAccessKey: `SK${suffix}`,
            Token: `TOK${suffix}`,
            Expiration: new Date(clock.now().getTime() + 3_600_000).toISOString(),
          }),
          { status: 200 },
        ),
      );
    };
    const source = presignedSourceOf(
      { kind: "iam" },
      {},
      {
        url: "postgres://u@db.test/app",
        environment: { AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://127.0.0.1:9999/creds" },
        fetch: fakeFetch,
        clock,
      },
      {
        provider: "rds-iam",
        protocol: "https:",
        host: "db.test:5432",
        query: { Action: "connect", DBUser: "u" },
        service: "rds-db",
        region: "us-east-1",
      },
    );

    const first = await source.token();
    expect(first.startsWith("db.test:5432/?")).toBe(true);
    expect(fetchCount).toBe(1);

    // first refusal only marks suspect; second drops keys and sets droppedAt
    source.rejected(first);
    const afterFirst = await source.token();
    expect(fetchCount).toBe(1);
    source.rejected(afterFirst);
    const afterSecond = await source.token();
    expect(fetchCount).toBe(2);

    // advance EXACTLY MOST_REFRESH_GAP_MS (now - droppedAt === MOST_REFRESH_GAP_MS)
    await clock.advance(ms(MOST_REFRESH_GAP_MS));
    source.rejected(afterSecond);
    const afterSuspect = await source.token();
    expect(fetchCount).toBe(2);
    source.rejected(afterSuspect);
    await source.token();
    expect(fetchCount).toBe(3);
  });

  it("googleSourceOf forwards rejected() to the underlying GcpTokenSource", async () => {
    const clock = new VirtualClock();
    let calls = 0;
    const fakeFetch: typeof fetch = () => {
      calls += 1;
      return Promise.resolve(
        new Response(JSON.stringify({ access_token: `tok-${String(calls)}`, expires_in: 3600 }), {
          status: 200,
        }),
      );
    };
    const source = googleSourceOf(
      GcpAuth.workloadIdentity(),
      {},
      { url: "postgres://u@h/db", environment: {}, fetch: fakeFetch, clock },
      "https://www.googleapis.com/auth/sqlservice.login",
      "cloud-sql-iam",
    );
    const first = await source.token();
    expect(first).toBe("tok-1");
    source.rejected(first);
    const second = await source.token();
    expect(second).toBe("tok-2");
    expect(calls).toBe(2);
  });
});

describe("#1619: db-iam-auth", () => {
  it("reports exact messages for invalid URL, missing host, missing port, empty port, and missing user", () => {
    const clock = new VirtualClock();
    const provider = RdsIamAuth({ region: "us-east-1", port: 5433 });
    expect(provider.parameters.port).toBe("5433");

    expect(() =>
      provider.createSource({ region: "us-east-1" }, { url: "not a url", environment: {}, clock }),
    ).toThrow("database IAM auth: the connection url is not valid");

    expect(() =>
      provider.createSource(
        { region: "us-east-1" },
        { url: "file:///app", environment: {}, clock },
      ),
    ).toThrow("database IAM auth: the connection url names no host");

    const noPort = RdsIamAuth({ region: "us-east-1" });
    expect(() =>
      noPort.createSource(
        { region: "us-east-1" },
        { url: "redis://u@db.internal/app", environment: {}, clock },
      ),
    ).toThrow("database IAM auth: the connection url names no port and the scheme has no default");

    expect(() =>
      noPort.createSource(
        { region: "us-east-1", port: "" },
        { url: "postgres://u@db.internal/app", environment: {}, clock },
      ),
    ).toThrow("database IAM auth: the connection url names no port and the scheme has no default");

    expect(() =>
      noPort.createSource(
        { region: "us-east-1" },
        { url: "postgres://db.internal/app", environment: {}, clock },
      ),
    ).toThrow("database IAM auth: the connection url names no user");
  });

  it("exposes exact kind, label, prefix, parameters, and provider names for RedisIamAuth and CloudSqlIamAuth", async () => {
    const clock = new VirtualClock();
    const gcpRedis = RedisIamAuth({
      cloud: "gcp",
      auth: GcpAuth.workloadIdentity({ serviceAccountEmail: "sa@proj.iam.gserviceaccount.com" }),
    });
    expect(gcpRedis.kind).toBe("redis-iam");
    expect(gcpRedis.describes).toBe("redis-iam (gcp-workload-identity)");
    expect(gcpRedis.parameters).toEqual({
      "gcp.serviceAccountEmail": "sa@proj.iam.gserviceaccount.com",
    });

    const failingFetch: typeof fetch = () => Promise.resolve(new Response("no", { status: 500 }));
    await expect(
      gcpRedis
        .createSource({}, { url: "redis://h", environment: {}, fetch: failingFetch, clock })
        .token(),
    ).rejects.toMatchObject({ provider: "redis-iam" });

    const awsRedis = RedisIamAuth({
      cloud: "aws",
      region: "us-east-1",
      clusterName: "my-cluster",
      userId: "my-user",
      auth: {
        kind: "credentials",
        accessKeyId: secret("AK"),
        secretAccessKey: secret("SK"),
      },
    });
    expect(awsRedis.describes).toBe("redis-iam (aws-credentials)");
    expect(awsRedis.parameters).toEqual({
      region: "us-east-1",
      clusterName: "my-cluster",
      userId: "my-user",
    });
    expect(awsRedis.secrets).toHaveProperty("aws.accessKeyId");
    const awsBadSource = awsRedis.createSource(
      {
        region: "us-east-1",
        clusterName: "my-cluster",
        userId: "my-user",
        "aws.accessKeyId": "AKIA",
        "aws.secretAccessKey": "SK",
      },
      {
        url: "redis://h",
        environment: {},
        clock: {
          now: () => {
            throw new Error("boom");
          },
          monotonicNow: () => clock.monotonicNow(),
          sleep: (d, s) => clock.sleep(d, s),
        },
      },
    );
    await expect(awsBadSource.token()).rejects.toMatchObject({ provider: "redis-iam" });

    const sql = CloudSqlIamAuth({
      auth: GcpAuth.workloadIdentity({ serviceAccountEmail: "sa@proj.iam.gserviceaccount.com" }),
    });
    expect(sql.parameters).toEqual({
      "gcp.serviceAccountEmail": "sa@proj.iam.gserviceaccount.com",
    });
    await expect(
      sql
        .createSource({}, { url: "postgres://u@h/db", environment: {}, fetch: failingFetch, clock })
        .token(),
    ).rejects.toMatchObject({ provider: "cloud-sql-iam" });
  });
});

describe("#1619: renewed-request", () => {
  it("keptKeysOf keeps only exact idempotency-key and x-idempotency-key headers", () => {
    expect(keptKeysOf(undefined)).toEqual({});
    expect(
      keptKeysOf({ response: new Response(null, { status: 401 }), sent: [], init: undefined }),
    ).toEqual({});
    const refused: AnsweredRequest = {
      response: new Response(null, { status: 401 }),
      sent: [],
      init: {
        headers: {
          "Idempotency-Key": "k1",
          "X-Idempotency-Key": "k2",
          "x-idempotency-key-extra": "no",
          "my-idempotency-key": "no",
          "content-type": "application/json",
        },
      },
    };
    expect(keptKeysOf(refused)).toEqual({
      "idempotency-key": "k1",
      "x-idempotency-key": "k2",
    });
  });

  it("handles non-SSE prefix content-type, bracketed plain text, missing content-type, and clone errors", async () => {
    for (const responseFactory of [
      () => new Response("", { status: 401, headers: { "content-type": "x-text/event-stream" } }),
      () => new Response("login [required]", { status: 401 }),
    ]) {
      const store = new TestStore("old-value");
      const { manager, secrets } = await rotating([["ref", store]]);
      const [sec] = secrets;
      if (sec === undefined) throw new Error("no secret");
      store.value = "new-value";
      let calls = 0;
      const result = await renewedOnce(
        () => {
          calls += 1;
          const value = sec.reveal();
          return Promise.resolve(() =>
            Promise.resolve({
              response: calls === 1 ? responseFactory() : new Response("ok", { status: 200 }),
              init: { method: "POST", headers: { "x-key": value } },
              sent: [{ secret: sec, value, isHeader: false }],
            }),
          );
        },
        undefined,
        { mayRepeat: () => true },
      );
      expect(result.status).toBe(200);
      expect(calls).toBe(2);
      await manager.close();
    }

    // clone() throwing is swallowed by unlessLeft and returns false (not retried)
    const store = new TestStore("old-value");
    const { manager, secrets } = await rotating([["ref", store]]);
    const [sec] = secrets;
    if (sec === undefined) throw new Error("no secret");
    const uncloneable = new Response("denied", { status: 401 });
    vi.spyOn(uncloneable, "clone").mockImplementation(() => {
      throw new Error("already read");
    });
    let cloneCalls = 0;
    const refused = await renewedOnce(
      () => {
        cloneCalls += 1;
        return Promise.resolve(() =>
          Promise.resolve({
            response: uncloneable,
            sent: [{ secret: sec, value: sec.reveal(), isHeader: false }],
            init: undefined,
          }),
        );
      },
      undefined,
      { mayRepeat: () => true },
    );
    expect(refused.status).toBe(401);
    expect(cloneCalls).toBe(1);

    await manager.close();
  });

  it("secretsRenewed returns false when aborted or reveal throws, and renewedOnce respects endsWithCall, abort during ready, empty sent, and mixed headers", async () => {
    const store = new TestStore("old-value");
    const { manager, secrets } = await rotating([["ref", store]]);
    const [sec] = secrets;
    if (sec === undefined) throw new Error("no secret");

    const aborted = AbortSignal.abort(new Error("gone"));
    expect(await secretsRenewed([{ secret: sec, value: "stale", isHeader: false }], aborted)).toBe(
      false,
    );

    const throwStore = new TestStore("v");
    const throwRot = await rotating([["ref-throw", throwStore]]);
    const [throwingSecret] = throwRot.secrets;
    if (throwingSecret === undefined) throw new Error("no secret");
    vi.spyOn(throwingSecret, "reveal").mockImplementation(() => {
      throw new Error("revoked");
    });
    expect(await secretsRenewed([{ secret: throwingSecret, value: "v", isHeader: false }])).toBe(
      false,
    );
    await throwRot.manager.close();

    // endsWithCall() === true with aborted signal prevents sending first request
    const sendFirst = vi.fn(() =>
      Promise.resolve({ response: new Response("ok"), sent: [] as SentSecret[], init: undefined }),
    );
    await expect(
      renewedOnce(() => Promise.resolve(sendFirst), aborted, {
        mayRepeat: () => true,
        endsWithCall: () => true,
      }),
    ).rejects.toThrow("gone");
    expect(sendFirst).not.toHaveBeenCalled();

    // endsWithCall() === true with undefined signal still sends
    const noSignalSend = vi.fn(() =>
      Promise.resolve({ response: new Response("ok"), sent: [] as SentSecret[], init: undefined }),
    );
    expect(
      (
        await renewedOnce(() => Promise.resolve(noSignalSend), undefined, {
          mayRepeat: () => true,
          endsWithCall: () => true,
        })
      ).status,
    ).toBe(200);
    expect(noSignalSend).toHaveBeenCalledTimes(1);

    // 401 with empty sent returns refusal without calling ready(refused)
    let readyCount = 0;
    expect(
      (
        await renewedOnce(
          () => {
            readyCount += 1;
            return Promise.resolve(() =>
              Promise.resolve({
                response: new Response("no", { status: 401 }),
                sent: [],
                init: undefined,
              }),
            );
          },
          undefined,
          { mayRepeat: () => true },
        )
      ).status,
    ).toBe(401);
    expect(readyCount).toBe(1);

    // non-401 with sent does not retry
    let okCount = 0;
    expect(
      (
        await renewedOnce(
          () => {
            okCount += 1;
            return Promise.resolve(() =>
              Promise.resolve({
                response: new Response("ok", { status: 200 }),
                sent: [{ secret: sec, value: sec.reveal(), isHeader: false }],
                init: undefined,
              }),
            );
          },
          undefined,
          { mayRepeat: () => true },
        )
      ).status,
    ).toBe(200);
    expect(okCount).toBe(1);

    // aborting while ready(refused) runs prevents the repeat send
    const controller = new AbortController();
    store.value = "old-value";
    let sendCount = 0;
    const abortDuringReady = await renewedOnce(
      (refused) => {
        if (refused !== undefined) controller.abort(new Error("cancelled-late"));
        return Promise.resolve(() => {
          sendCount += 1;
          store.value = "new-value";
          return Promise.resolve({
            response: new Response("denied", { status: 401 }),
            init: { headers: { "x-key": sec.reveal() } },
            sent: [{ secret: sec, value: sec.reveal(), isHeader: false }],
          });
        });
      },
      controller.signal,
      { mayRepeat: () => true },
    );
    expect(abortDuringReady.status).toBe(401);
    expect(sendCount).toBe(1);

    // mixed isHeader with Authorization header is NOT beside-another: refusal marks secret and retries
    const store2 = new TestStore("v1");
    const rot2 = await rotating([["ref2", store2]]);
    const [sec2] = rot2.secrets;
    if (sec2 === undefined) throw new Error("no secret");
    const store3 = new TestStore("h1");
    const rot3 = await rotating([["ref3", store3]]);
    const [sec3] = rot3.secrets;
    if (sec3 === undefined) throw new Error("no secret");
    let mixedCalls = 0;
    const mixedResult = await renewedOnce(
      () => {
        mixedCalls += 1;
        if (mixedCalls === 1) store2.value = "v2";
        return Promise.resolve(() =>
          Promise.resolve({
            response:
              mixedCalls === 1
                ? new Response("denied", { status: 401 })
                : new Response("ok", { status: 200 }),
            init: {
              headers: {
                authorization: "Bearer other",
                "x-h": sec3.reveal(),
                "x-b": sec2.reveal(),
              },
            },
            sent: [
              { secret: sec3, value: sec3.reveal(), isHeader: true },
              { secret: sec2, value: sec2.reveal(), isHeader: false },
            ],
          }),
        );
      },
      undefined,
      { mayRepeat: () => true },
    );
    expect(mixedResult.status).toBe(200);
    expect(mixedCalls).toBe(2);

    // omitted isUnsent rethrows error thrown by the second send
    const store4 = new TestStore("old");
    const rot4 = await rotating([["ref4", store4]]);
    const [sec4] = rot4.secrets;
    if (sec4 === undefined) throw new Error("no secret");
    let errCalls = 0;
    await expect(
      renewedOnce(
        () => {
          errCalls += 1;
          const v = sec4.reveal();
          if (errCalls === 1) store4.value = "new";
          return Promise.resolve(() => {
            if (errCalls === 2) return Promise.reject(new Error("second-failed"));
            return Promise.resolve({
              response: new Response("denied", { status: 401 }),
              init: { headers: { "x-k": v } },
              sent: [{ secret: sec4, value: v, isHeader: false }],
            });
          });
        },
        undefined,
        { mayRepeat: () => true },
      ),
    ).rejects.toThrow("second-failed");

    // 401 with init undefined and isHeader true exercises optional chaining in carriedBy, isBesideAnother, and repeatOf
    const store5 = new TestStore("h-old");
    const rot5 = await rotating([["ref5", store5]]);
    const [sec5] = rot5.secrets;
    if (sec5 === undefined) throw new Error("no secret");
    let noInitCalls = 0;
    const noInitResult = await renewedOnce(
      () => {
        noInitCalls += 1;
        return Promise.resolve(() =>
          Promise.resolve({
            response: new Response("denied", { status: 401 }),
            sent: [{ secret: sec5, value: sec5.reveal(), isHeader: true }],
            init: undefined,
          }),
        );
      },
      undefined,
      { mayRepeat: () => false },
    );
    expect(noInitResult.status).toBe(401);
    expect(noInitCalls).toBe(1);

    await manager.close();
    await rot2.manager.close();
    await rot3.manager.close();
    await rot4.manager.close();
    await rot5.manager.close();
  });
});

describe("#1619: secret-places", () => {
  it("normalizes AWS, GCP, and Vault places with exact boundaries and defaults", () => {
    const awsDefault = canonicalPlaceOf(
      { kind: "aws-secrets-manager", settings: { region: "us-east-1" } },
      "my-sec",
    );
    expect(awsDefault).toEqual({
      store: "aws-secrets-manager|endpoint=aws|region=us-east-1",
      id: "my-sec",
      account: undefined,
    });

    // host suffix spoof is not AWS
    const spoofed = canonicalPlaceOf(
      {
        kind: "aws-secrets-manager",
        settings: {
          endpoint: "https://secretsmanager.us-east-1.amazonaws.com.evil.test/",
          region: "us-east-1",
        },
      },
      "my-sec",
    );
    expect(spoofed.store).toContain("https://secretsmanager.us-east-1.amazonaws.com.evil.test");

    // SECRET_ARN anchored at both ends, ARN_SUFFIX anchored at end
    const prefixedArn = "prefix:arn:aws:secretsmanager:us-east-1:123:secret:my-sec-AbCdEf";
    expect(canonicalPlaceOf({ kind: "aws-secrets-manager", settings: {} }, prefixedArn).id).toBe(
      prefixedArn,
    );
    const newlineArn = "arn:aws:secretsmanager:us-east-1:123:secret:foo\nbar";
    expect(canonicalPlaceOf({ kind: "aws-secrets-manager", settings: {} }, newlineArn).id).toBe(
      newlineArn,
    );
    expect(
      canonicalPlaceOf(
        { kind: "aws-secrets-manager", settings: {} },
        "arn:aws:secretsmanager:us-east-1:123:secret:my-sec-AbCdEf-real",
      ).id,
    ).toBe("my-sec-AbCdEf-real");

    // ROLE_ARN anchored at start
    expect(
      canonicalPlaceOf(
        {
          kind: "aws-secrets-manager",
          settings: {},
          roleArn: "prefix:arn:aws:iam::123456789012:role/app",
        },
        "my-sec",
      ).account,
    ).toBeUndefined();

    // settings are sorted and joined with "|"
    const a = canonicalPlaceOf({ kind: "aws-secrets-manager", settings: { z: "2", a: "1" } }, "s");
    const b = canonicalPlaceOf({ kind: "aws-secrets-manager", settings: { a: "1", z: "2" } }, "s");
    expect(a.store).toBe(b.store);
    expect(a.store).toBe("aws-secrets-manager|a=1|endpoint=aws|z=2");

    // Vault defaults when settings omitted and multiple leading/trailing slashes stripped
    expect(canonicalPlaceOf({ kind: "vault", settings: {} }, "///sec///")).toEqual({
      store: "vault|address=",
      id: "sec",
    });
    expect(
      canonicalPlaceOf(
        {
          kind: "vault",
          settings: { address: "https://v.test/", namespace: "//ns//", mount: "//kv//" },
        },
        "//a/b//",
      ),
    ).toEqual({
      store: "vault|address=https://v.test",
      id: "ns/kv/a/b",
    });

    // GCP default endpoint
    expect(
      canonicalPlaceOf({ kind: "gcp-secret-manager", settings: { project: "p" } }, "id"),
    ).toEqual({
      store: "gcp-secret-manager|endpoint=https://secretmanager.googleapis.com|project=p",
      id: "id",
    });
  });
});

describe("#1619: secret-request", () => {
  it("distinguishes own vs foreign SecretStoreError and preserves name", () => {
    const own = ownStoreError({ message: "own", status: 503 });
    const foreign = new SecretStoreError({ message: "foreign" });
    expect(own.name).toBe("SecretStoreError");
    expect(isOwnStoreError(own)).toBe(true);
    expect(isOwnStoreError(foreign)).toBe(false);
  });

  it("handles null error body, >1 MiB body, timeout vs network error, releases timers, and rethrows SecretStoreError in withCredential", async () => {
    const baseClock = new VirtualClock();
    const timerSignals: AbortSignal[] = [];
    const trackedClock: Clock = {
      now: () => baseClock.now(),
      monotonicNow: () => baseClock.monotonicNow(),
      sleep: (delay, signal) => {
        if (signal !== undefined) timerSignals.push(signal);
        return baseClock.sleep(delay, signal);
      },
    };

    // non-ok with null body
    await expect(
      secretRequest({
        fetch: () => Promise.resolve(new Response(null, { status: 404 })),
        clock: trackedClock,
        signal: new AbortController().signal,
        timeout: ms(1000),
        what: "Store",
        url: "https://s.test",
        init: {},
      }),
    ).rejects.toThrow("Store answered 404");
    expect(timerSignals.length).toBeGreaterThan(0);
    expect(timerSignals.every((s) => s.aborted)).toBe(true);

    // > 1 MiB body
    const tooLarge = new Uint8Array(1024 * 1024 + 1);
    await expect(
      secretRequest({
        fetch: () => Promise.resolve(new Response(tooLarge, { status: 200 })),
        clock: trackedClock,
        signal: new AbortController().signal,
        timeout: ms(1000),
        what: "Store",
        url: "https://s.test",
        init: {},
      }),
    ).rejects.toThrow("Store answered more than 1048576 bytes");
    expect(timerSignals.every((s) => s.aborted)).toBe(true);

    // network error
    await expect(
      secretRequest({
        fetch: () => Promise.reject(new Error("secret-header-leak")),
        clock: trackedClock,
        signal: new AbortController().signal,
        timeout: ms(1000),
        what: "Store",
        url: "https://s.test",
        init: {},
      }),
    ).rejects.toThrow("Store could not be reached");
    expect(timerSignals.every((s) => s.aborted)).toBe(true);

    // timeout error when fetch rejects synchronously inside abort handler
    const promise = secretRequest({
      fetch: (_url, init) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener("abort", () => {
            rej(new Error("late"));
          });
        }),
      clock: trackedClock,
      signal: new AbortController().signal,
      timeout: ms(500),
      what: "Store",
      url: "https://s.test",
      init: {},
    });
    const timeoutExpectation = expect(promise).rejects.toThrow(
      "Store did not answer within 500 ms",
    );
    await baseClock.advance(ms(500));
    await timeoutExpectation;

    // withCredential rethrows SecretStoreError directly
    const existing = ownStoreError({ message: "already-store-error" });
    await expect(
      withCredential("Store", new AbortController().signal, () => Promise.reject(existing)),
    ).rejects.toBe(existing);
  });
});

describe("#1619: vault-auth & vault-login", () => {
  it("VaultClient ignores rejected unknown token, sends namespace and content-type, parses invalid JSON, validates grant, handles lease 0, and renews with {}", async () => {
    const clock = new VirtualClock();
    const calls: { url: string; body: string; contentType: string | null; ns: string | null }[] =
      [];
    const responses: Response[] = [
      new Response(
        JSON.stringify({ auth: { client_token: "t1", lease_duration: 60, renewable: true } }),
        { status: 200 },
      ),
      new Response(
        JSON.stringify({ auth: { client_token: "t1", lease_duration: 60, renewable: true } }),
        { status: 200 },
      ),
    ];
    const fakeFetch: typeof fetch = (input, init) => {
      calls.push({
        url: requestUrlOf(input),
        body: typeof init?.body === "string" ? init.body : "",
        contentType: headerValueOf(init?.headers, "content-type"),
        ns: headerValueOf(init?.headers, "x-vault-namespace"),
      });
      const next = responses.shift();
      if (next === undefined) throw new Error("unexpected fetch");
      return Promise.resolve(next);
    };
    const client = new VaultClient({
      address: new URL("https://vault.test"),
      namespace: "team-a",
      login: {
        kind: "kubernetes",
        mount: "kubernetes",
        role: "app",
        jwt: () => Promise.resolve("jwt"),
      },
      fetch: fakeFetch,
      clock,
      timeout: ms(1000),
    });

    expect(await client.headers()).toEqual({
      "x-vault-token": "t1",
      "x-vault-namespace": "team-a",
    });
    expect(calls[0]?.contentType).toBe("application/json");
    expect(calls[0]?.ns).toBe("team-a");

    // rejecting a different token must NOT drop t1 or its renewable grant; after 1s it is still valid (kills lease / 1000)
    client.rejected("other-token");
    await clock.advance(ms(1_000));
    expect(await client.headers()).toEqual({
      "x-vault-token": "t1",
      "x-vault-namespace": "team-a",
    });
    expect(calls).toHaveLength(1);
    await clock.advance(ms(58_000));
    expect(await client.headers()).toEqual({
      "x-vault-token": "t1",
      "x-vault-namespace": "team-a",
    });
    expect(calls[1]?.url).toContain("/v1/auth/token/renew-self");
    expect(calls[1]?.body).toBe("{}");

    // invalid JSON and invalid grant payloads produce NO_TOKEN
    for (const badBody of [
      "{bad-json",
      JSON.stringify({ auth: { client_token: "", lease_duration: 10 } }),
      JSON.stringify({ auth: { client_token: 42, lease_duration: 10 } }),
      JSON.stringify({ auth: { client_token: "t", lease_duration: "10" } }),
      JSON.stringify({ auth: { client_token: "t", lease_duration: -1 } }),
    ]) {
      const badClient = new VaultClient({
        address: new URL("https://vault.test"),
        login: {
          kind: "kubernetes",
          mount: "kubernetes",
          role: "app",
          jwt: () => Promise.resolve("jwt"),
        },
        fetch: () => Promise.resolve(new Response(badBody, { status: 200 })),
        clock,
        timeout: ms(1000),
      });
      await expect(badClient.headers()).rejects.toThrow("Vault answered no client token");
    }

    // lease_duration: 0 is non-renewable and never expires
    let zeroCalls = 0;
    const zeroClient = new VaultClient({
      address: new URL("https://vault.test"),
      login: {
        kind: "kubernetes",
        mount: "kubernetes",
        role: "app",
        jwt: () => Promise.resolve("jwt"),
      },
      fetch: () => {
        zeroCalls += 1;
        return Promise.resolve(
          new Response(
            JSON.stringify({ auth: { client_token: "root", lease_duration: 0, renewable: true } }),
            { status: 200 },
          ),
        );
      },
      clock,
      timeout: ms(1000),
    });
    await zeroClient.headers();
    await clock.advance(ms(1_000_000));
    await zeroClient.headers();
    expect(zeroCalls).toBe(1);
  });

  it("VaultClient AWS IAM login signs POST / without contentSha256 or session token when absent", async () => {
    const clock = new VirtualClock();
    let capturedBody = "";
    const client = new VaultClient({
      address: new URL("https://vault.test"),
      login: {
        kind: "aws-iam",
        mount: "aws",
        role: "app",
        serverId: "vault.test",
        keys: {
          credentials: () => Promise.resolve({ accessKeyId: "AKIA", secretAccessKey: "SK" }),
        },
      },
      fetch: (_url, init) => {
        capturedBody = typeof init?.body === "string" ? init.body : "";
        return Promise.resolve(
          new Response(JSON.stringify({ auth: { client_token: "t", lease_duration: 60 } }), {
            status: 200,
          }),
        );
      },
      clock,
      timeout: ms(1000),
    });
    await client.headers();
    const parsed = JSON.parse(capturedBody) as {
      iam_http_request_method: string;
      iam_request_url: string;
      iam_request_headers: string;
    };
    expect(parsed.iam_http_request_method).toBe("POST");
    expect(Buffer.from(parsed.iam_request_url, "base64").toString()).toBe(
      "https://sts.amazonaws.com/",
    );
    const headers = JSON.parse(
      Buffer.from(parsed.iam_request_headers, "base64").toString(),
    ) as Record<string, string[]>;
    expect(headers["X-Amz-Security-Token"]).toBeUndefined();
    expect(headers["X-Amz-Content-Sha256"]).toBeUndefined();
    expect(headers["X-Vault-AWS-IAM-Server-ID"]).toEqual(["vault.test"]);
  });

  it("loginFields and loginOf cover kubernetes, aws-iam prefixes, jwtPath label, and HTTPS headerValue guard", async () => {
    expect(loginFields({ kind: "kubernetes", role: "r" })).toEqual({
      parameters: { "vault.role": "r" },
      secrets: {},
      label: "kubernetes",
    });
    expect(loginFields({ kind: "kubernetes", role: "r", jwtPath: "/tok" })).toEqual({
      parameters: { "vault.role": "r", "vault.jwtPath": "/tok" },
      secrets: {},
      label: "kubernetes",
    });

    const ak = secret("AK");
    const sk = secret("SK");
    const awsFields = loginFields({
      kind: "aws-iam",
      role: "r",
      headerValue: "hv",
      awsAuth: { kind: "credentials", accessKeyId: ak, secretAccessKey: sk },
    });
    expect(awsFields.parameters).toEqual({ "vault.role": "r", "vault.headerValue": "hv" });
    expect(awsFields.secrets).toHaveProperty("aws.accessKeyId", ak);
    expect(awsFields.secrets).toHaveProperty("aws.secretAccessKey", sk);
    expect(loginFields({ kind: "aws-iam", role: "r" }).parameters).not.toHaveProperty(
      "vault.headerValue",
    );

    const clock = new VirtualClock();
    let readLabel = "";
    const k8sLogin = loginOf(
      { kind: "kubernetes", role: "r" },
      { "vault.role": "r" },
      {
        clock,
        fetch: globalThis.fetch,
        environment: {},
        signal: new AbortController().signal,
        readFile: (_path, label) => {
          readLabel = label;
          return Promise.resolve("jwt-tok");
        },
      },
      new URL("https://vault.test"),
    );
    if (k8sLogin.kind !== "kubernetes") throw new Error("expected kubernetes");
    expect(await k8sLogin.jwt()).toBe("jwt-tok");
    expect(readLabel).toBe("VaultSecretProvider jwtPath");

    expect(() =>
      loginOf(
        { kind: "aws-iam", role: "r" },
        { "vault.role": "r" },
        {
          clock,
          fetch: globalThis.fetch,
          environment: {},
          signal: new AbortController().signal,
        },
        new URL("https://vault.test"),
      ),
    ).toThrow(ConfigError.Option);
    expect(() =>
      loginOf(
        { kind: "aws-iam", role: "r" },
        { "vault.role": "r" },
        {
          clock,
          fetch: globalThis.fetch,
          environment: {},
          signal: new AbortController().signal,
        },
        new URL("https://vault.test"),
      ),
    ).toThrow(
      "VaultSecretProvider: an AWS IAM login to a Vault that is not on this machine needs headerValue",
    );

    const awsLogin = loginOf(
      {
        kind: "aws-iam",
        role: "r",
        headerValue: "hv",
        awsAuth: { kind: "iam" },
      },
      {
        "vault.role": "r",
        "vault.headerValue": "hv",
        "aws.roleArn": "arn:aws:iam::123456789012:role/test",
      },
      {
        clock,
        fetch: (input) => {
          expect(requestUrlOf(input)).toContain("sts.us-east-1.amazonaws.com");
          return Promise.resolve(
            new Response(
              "<AssumeRoleResponse><AssumeRoleResult><Credentials><AccessKeyId>AK</AccessKeyId><SecretAccessKey>SK</SecretAccessKey><SessionToken>ST</SessionToken><Expiration>2099-01-01T00:00:00Z</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>",
              { status: 200 },
            ),
          );
        },
        environment: { AWS_ACCESS_KEY_ID: "AKIA", AWS_SECRET_ACCESS_KEY: "SK" },
        signal: new AbortController().signal,
      },
      new URL("https://vault.test"),
    );
    if (awsLogin.kind !== "aws-iam") throw new Error("expected aws-iam");
    expect(await awsLogin.keys.credentials()).toEqual({
      accessKeyId: "AK",
      secretAccessKey: "SK",
      sessionToken: "ST",
      expiresAt: Date.parse("2099-01-01T00:00:00Z"),
    });
  });
});

describe("#1400: unreadable-records", () => {
  it("subjectsOf, untriedFailure, distinctOf, joined, and UnreadableRecords.check handle all branches", async () => {
    const plainErr = new Error("plain-boom");
    expect(subjectsOf("sweep", plainErr)).toEqual(["sweep: Error: plain-boom"]);
    expect(subjectsOf("sweep", plainErr, ["rec-1", "rec-2"])).toEqual([
      "sweep: Error: plain-boom: rec-1",
      "sweep: Error: plain-boom: rec-2",
    ]);

    const emptyRecord = new StoreError.UnreadableRecord({});
    expect(subjectsOf("sweep", emptyRecord)).toEqual([
      `sweep: ${StoreError.UnreadableRecord.code}:  `,
    ]);
    const onlyFields = new StoreError.UnreadableRecord({ record: "pause", fields: "payload" });
    expect(subjectsOf("sweep", onlyFields)).toEqual([
      `sweep: ${StoreError.UnreadableRecord.code}: pause payload`,
    ]);

    const untried = untriedFailure({ record: "run", ids: "r1" });
    expect(isUntried(untried)).toBe(true);
    expect(untried.fields).toBe("(not read at this look)");
    expect(subjectsOf("sweep", untried)).toEqual([`sweep: ${StoreError.UnreadableRecord.code}`]);

    // single error without note rethrows exact instance
    const single = new UnreadableRecords();
    const e1 = new StoreError.UnreadableRecord({ record: "run", ids: "id1", fields: "f1" });
    await single.past(() => Promise.reject(e1));
    let caughtSingle: unknown;
    try {
      single.check();
    } catch (error) {
      caughtSingle = error;
    }
    expect(caughtSingle).toBe(e1);

    // single error with note wraps with "; note" and cause: first
    let caughtNoted: unknown;
    try {
      single.check("next try later");
    } catch (error) {
      caughtNoted = error;
    }
    expect(caughtNoted).toBeInstanceOf(StoreError.UnreadableRecord);
    if (!(caughtNoted instanceof StoreError.UnreadableRecord)) throw new Error("expected error");
    expect(caughtNoted.ids).toBe("id1; next try later");
    expect(caughtNoted.cause).toBe(e1);

    // mixed untried + tried is NOT untried; two untried IS untried
    const allUntried = new UnreadableRecords();
    await allUntried.past(() => Promise.reject(untriedFailure({ record: "run", ids: "u1" })));
    await allUntried.past(() => Promise.reject(untriedFailure({ record: "run", ids: "u2" })));
    let caughtAllUntried: unknown;
    try {
      allUntried.check();
    } catch (error) {
      caughtAllUntried = error;
    }
    expect(isUntried(caughtAllUntried)).toBe(true);

    const mixed = new UnreadableRecords();
    await mixed.past(() => Promise.reject(untriedFailure({ record: "run", ids: "u1" })));
    await mixed.past(() =>
      Promise.reject(new StoreError.UnreadableRecord({ record: "run", ids: "t1", fields: "f1" })),
    );
    let caughtMixed: unknown;
    try {
      mixed.check();
    } catch (error) {
      caughtMixed = error;
    }
    expect(isUntried(caughtMixed)).toBe(false);
    expect(caughtMixed instanceof StoreError.UnreadableRecord && caughtMixed.cause).toBeInstanceOf(
      AggregateError,
    );
  });

  it("nested UnreadableRecords.check preserves recordsOf, drops empty/undefined ids, and caps named ids at 100", async () => {
    // nested combined failure preserves recordsOf in outer failure, drops undefined/"" and caps at 100
    const inner = new UnreadableRecords();
    await inner.past(() =>
      Promise.reject(new StoreError.UnreadableRecord({ record: "r", ids: "a1", fields: "fa" })),
    );
    await inner.past(() =>
      Promise.reject(new StoreError.UnreadableRecord({ record: "r", ids: "a2", fields: "fb" })),
    );
    let innerErr: unknown;
    try {
      inner.check();
    } catch (error) {
      innerErr = error;
    }
    const outer = new UnreadableRecords();
    if (!(innerErr instanceof StoreError.UnreadableRecord)) throw new Error("expected error");
    await outer.past(() => Promise.reject(innerErr));
    await outer.past(() =>
      Promise.reject(new StoreError.UnreadableRecord({ record: "r", fields: "no-id" })),
    );
    await outer.past(() =>
      Promise.reject(new StoreError.UnreadableRecord({ record: "r", ids: "", fields: "empty-id" })),
    );
    for (let i = 0; i < 102; i += 1) {
      await outer.past(() =>
        Promise.reject(
          new StoreError.UnreadableRecord({ record: "r", ids: `k${String(i)}`, fields: "fx" }),
        ),
      );
    }
    let outerErr: unknown;
    try {
      outer.check();
    } catch (error) {
      outerErr = error;
    }
    expect(outerErr).toBeInstanceOf(StoreError.UnreadableRecord);
    if (!(outerErr instanceof StoreError.UnreadableRecord)) throw new Error("expected error");
    expect(outerErr.ids).toContain(", ");
    expect(outerErr.ids).toContain("and 3 more");
    const outerSubjects = subjectsOf("sweep", outerErr);
    expect(outerSubjects.some((s) => s.endsWith(": r a1"))).toBe(true);
    expect(outerSubjects.some((s) => s.endsWith(": r a2"))).toBe(true);
    expect(outerSubjects.some((s) => s.endsWith(": r no-id"))).toBe(true);
    expect(outerSubjects.some((s) => s.endsWith(": r empty-id"))).toBe(true);
    expect(outerSubjects.some((s) => s.endsWith(": r k98"))).toBe(true);
    expect(outerSubjects.some((s) => s.endsWith(": r k99"))).toBe(false);
    expect(outerSubjects.some((s) => s.endsWith(": r k101"))).toBe(false);
  });
});

describe("#1618: RefreshingCache", () => {
  it("coalesces onto an already-rejected #refreshing before finally clears it so expiry still rejects", async () => {
    let now = 0;
    const clock: Clock = {
      now: () => new Date(now),
      monotonicNow: () => now,
      sleep: () => Promise.resolve(),
    };
    let rejectSecond: ((error: unknown) => void) | undefined;
    let calls = 0;
    const cache = new RefreshingCache<string>(() => {
      calls += 1;
      if (calls === 1) return Promise.resolve({ value: "old", lifetimeMs: 1_000 });
      return new Promise<never>((_, reject) => {
        rejectSecond = reject;
      });
    }, clock);

    expect(await cache.get()).toBe("old");
    now = 995;
    const first = cache.get();
    const boom = new Error("exchange failed");
    rejectSecond?.(boom);
    // Advance past onReject (which sets #failed) but before .finally() clears #refreshing
    await Promise.resolve();
    await Promise.resolve();
    now = 999; // 1 ms left
    const second = cache.get();
    now = 1_001; // expires while awaiting renewed

    await expect(second).rejects.toBe(boom);
    await expect(first).rejects.toBe(boom);
    expect(calls).toBe(2);
  });
});
