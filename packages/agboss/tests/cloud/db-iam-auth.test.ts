/**
 * #1619 PR 5: the tokens of a database's IAM login with no SDK — RDS and Aurora, ElastiCache, Cloud SQL —
 * cached single flight, renewed five minutes early, never reused once the server refused them.
 */
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { AwsAuth, GcpAuth } from "../../src/cloud/auth-descriptors.js";
import { presignAwsUrl } from "../../src/cloud/aws-sigv4.js";
import { CloudSqlIamAuth, RdsIamAuth, RedisIamAuth } from "../../src/cloud/db-iam-auth.js";
import type { DatabaseAuthContext, DatabaseAuthProvider } from "../../src/cloud/db-auth-source.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { secret } from "../../src/environments/secret.js";
import { RefreshingCache } from "../../src/cloud/refreshing-cache.js";
import { minutes, seconds, type Milliseconds } from "../../src/units/index.js";
import { credentialsJson, isoIn, newClock, on, routed } from "./cloud.fixture.js";

const KEYS = {
  "aws.accessKeyId": "AKIDEXAMPLE",
  "aws.secretAccessKey": "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
} as const;

const settled = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) await nextTurn();
};

function contextOf(url: string, fetch: typeof globalThis.fetch = routed().fetch) {
  const clock = newClock();
  const context: DatabaseAuthContext = { url, clock, fetch, environment: {} };
  return { clock, context };
}

const PG = "postgres://iam_user@db.internal:5432/app?sslmode=require";

describe("#1619: RdsIamAuth", () => {
  it("is a frozen descriptor that names the login and asks for TLS, holding no value", () => {
    const auth = RdsIamAuth({
      region: "eu-west-1",
      auth: AwsAuth.credentials({
        accessKeyId: secret("AWS_ACCESS_KEY_ID"),
        secretAccessKey: secret("AWS_SECRET_ACCESS_KEY"),
      }),
    });

    expect(Object.isFrozen(auth)).toBe(true);
    expect(auth.kind).toBe("rds-iam");
    expect(auth.requiresTls).toBe(true);
    expect(auth.describes).toBe("rds-iam (aws-credentials)");
    expect(auth.parameters).toEqual({ region: "eu-west-1" });
    expect(Object.keys(auth.secrets).sort()).toEqual(["aws.accessKeyId", "aws.secretAccessKey"]);
  });

  it("given no clock, as a migration gives none, tells by the system's when the token ends", async () => {
    const source = RdsIamAuth({ region: "eu-west-1" }).createSource(
      { region: "eu-west-1" },
      { url: PG, environment: { AWS_ACCESS_KEY_ID: "AKID", AWS_SECRET_ACCESS_KEY: "secret" } },
    );

    expect(await source.token()).toContain("Action=connect");
    expect(source.remainingMs()).toBeGreaterThan(0);
  });

  it("signs the exact token: host:port/?Action=connect&DBUser=…, service rds-db, 900 s, no scheme", async () => {
    const { context, clock } = contextOf(PG);
    const source = RdsIamAuth({ region: "eu-west-1" }).createSource(
      { region: "eu-west-1", ...KEYS },
      context,
    );
    // the default `AwsAuth.iam()` finds no key in an empty environment: use the given keys
    const token = await RdsIamAuth({
      region: "eu-west-1",
      auth: AwsAuth.credentials({
        accessKeyId: secret("A"),
        secretAccessKey: secret("B"),
      }),
    })
      .createSource({ region: "eu-west-1", ...KEYS }, context)
      .token();

    const expected = presignAwsUrl(
      {
        method: "GET",
        host: "db.internal:5432",
        path: "/",
        query: { Action: "connect", DBUser: "iam_user" },
        service: "rds-db",
        region: "eu-west-1",
        now: clock.now(),
        expiresInSeconds: 900,
      },
      { accessKeyId: KEYS["aws.accessKeyId"], secretAccessKey: KEYS["aws.secretAccessKey"] },
    );
    expect(token).toBe(expected.href.slice("https://".length));
    expect(token.startsWith("db.internal:5432/?Action=connect&DBUser=iam_user&")).toBe(true);
    expect(token).toContain("X-Amz-Expires=900");
    expect(token).toContain("%2Feu-west-1%2Frds-db%2Faws4_request");
    expect(source.peekToken()).toBeUndefined();
  });

  it.each([
    ["postgres://u@h/db", "h:5432"],
    ["postgresql://u@h/db", "h:5432"],
    ["mysql://u@h/db", "h:3306"],
    ["postgres://u@h:6543/db", "h:6543"],
  ])("takes the host and port of %s from its url: %s", async (url, host) => {
    const { context } = contextOf(url);
    const token = await RdsIamAuth({ region: "eu-west-1", auth: staticKeys() })
      .createSource({ region: "eu-west-1", ...KEYS }, context)
      .token();
    expect(token.startsWith(`${host}/?Action=connect&DBUser=u&`)).toBe(true);
  });

  it("lets a setting win over the url, and encodes the user", async () => {
    const { context } = contextOf(PG);
    const token = await RdsIamAuth({ region: "eu-west-1", auth: staticKeys() })
      .createSource(
        {
          region: "eu-west-1",
          hostname: "proxy.internal",
          port: "6000",
          username: "a b&c",
          ...KEYS,
        },
        context,
      )
      .token();
    expect(token.startsWith("proxy.internal:6000/?Action=connect&DBUser=a%20b%26c&")).toBe(true);
  });

  it.each([
    ["postgres://db.internal/app", "the url names no user"],
    ["postgres://:pw@db.internal/app", "the url names no user"],
    ["redis://u@db.internal/app", "no port"],
    ["not a url", "the url is not valid"],
  ])("refuses %s (%s) without quoting the url", (url) => {
    const { context } = contextOf(url);
    const make = () =>
      RdsIamAuth({ region: "eu-west-1", auth: staticKeys() }).createSource(
        { region: "eu-west-1", ...KEYS },
        context,
      );
    expect(make).toThrow(ConfigError.Option);
    try {
      make();
    } catch (error) {
      expect((error as Error).message).not.toContain(url);
    }
  });

  it("is cached for ten minutes, then renewed behind the caller; the old token serves meanwhile", async () => {
    const { context, clock } = contextOf(PG);
    const source = RdsIamAuth({ region: "eu-west-1", auth: staticKeys() }).createSource(
      { region: "eu-west-1", ...KEYS },
      context,
    );
    const first = await source.token();
    expect(source.peekToken()).toBe(first);

    await clock.advance(minutes(9));
    expect(await source.token()).toBe(first);

    await clock.advance(minutes(2));
    const during = await source.token();
    await settled();
    const renewed = await source.token();
    expect(during).toBe(first);
    expect(renewed).not.toBe(first);
    expect(source.peekToken()).toBe(renewed);
  });

  it("tells when the next renewal is due: none before a token, then five minutes before its end", async () => {
    const { context, clock } = contextOf(PG);
    const source = RdsIamAuth({ region: "eu-west-1", auth: staticKeys() }).createSource(
      { region: "eu-west-1", ...KEYS },
      context,
    );
    expect(source.nextRefreshInMs()).toBeUndefined();

    await source.warm();
    expect(source.nextRefreshInMs()).toBe(minutes(10));
    await clock.advance(minutes(4));
    expect(source.nextRefreshInMs()).toBe(minutes(6));
    await clock.advance(minutes(8));
    expect(source.nextRefreshInMs()).toBe(0);
  });

  it("forgets a token the server refused: the next one is minted anew and the old is not peeked", async () => {
    const { context, clock } = contextOf(PG);
    const source = RdsIamAuth({ region: "eu-west-1", auth: staticKeys() }).createSource(
      { region: "eu-west-1", ...KEYS },
      context,
    );
    const first = await source.token();
    await clock.advance(seconds(1));

    source.rejected(first);
    expect(source.peekToken()).toBeUndefined();
    const next = await source.token();

    expect(next).not.toBe(first);
    source.rejected("another token");
    expect(source.peekToken()).toBe(next);
  });

  it("mints once for twenty callers at the same time (single flight)", async () => {
    let asked = 0;
    const stub = routed(
      on("GET", POD, () => {
        asked += 1;
        return Response.json(credentialsJson("POD", isoIn(clock, 3600)));
      }),
    );
    const clock = newClock();
    const context: DatabaseAuthContext = {
      url: PG,
      clock,
      fetch: stub.fetch,
      environment: { AWS_CONTAINER_CREDENTIALS_FULL_URI: POD },
    };
    const source = RdsIamAuth({ region: "eu-west-1" }).createSource(
      { region: "eu-west-1" },
      context,
    );

    const tokens = await Promise.all(Array.from({ length: 20 }, () => source.token()));

    expect(new Set(tokens).size).toBe(1);
    expect(asked).toBe(1);
  });

  it("lives no longer than the keys it is signed with", async () => {
    const stub = routed(
      on("GET", POD, () => Response.json(credentialsJson("POD", isoIn(clock, 420)))),
    );
    const clock = newClock();
    const source = RdsIamAuth({ region: "eu-west-1" }).createSource(
      { region: "eu-west-1" },
      {
        url: PG,
        clock,
        fetch: stub.fetch,
        environment: { AWS_CONTAINER_CREDENTIALS_FULL_URI: POD },
      },
    );

    await source.warm();

    expect(source.nextRefreshInMs()).toBe(seconds(120));
  });

  it("fails with a DatabaseAuthFailed that names the login and keeps the credential failure as its cause, and does not retry at once", async () => {
    const stub = routed(on("GET", POD, () => new Response("no", { status: 403 })));
    const { clock } = contextOf(PG);
    const source = RdsIamAuth({ region: "eu-west-1" }).createSource(
      { region: "eu-west-1" },
      {
        url: PG,
        clock,
        fetch: stub.fetch,
        environment: { AWS_CONTAINER_CREDENTIALS_FULL_URI: POD },
      },
    );

    const failure = await source.token().catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(StoreError.DatabaseAuthFailed);
    expect((failure as StoreError.DatabaseAuthFailed).provider).toBe("rds-iam");
    expect((failure as { cause?: unknown }).cause).toBeInstanceOf(Error);
    const after = stub.asked.length;
    await expect(source.token()).rejects.toBeInstanceOf(StoreError.DatabaseAuthFailed);
    expect(stub.asked).toHaveLength(after);
    await expect(source.warm()).rejects.toBeInstanceOf(StoreError.DatabaseAuthFailed);
  });
});

const POD = "http://169.254.170.23/v1/credentials";

function staticKeys() {
  return AwsAuth.credentials({ accessKeyId: secret("A"), secretAccessKey: secret("B") });
}

describe("#1619: RedisIamAuth (ElastiCache)", () => {
  it("presigns http://<cluster>/?Action=connect&User=<id> for elasticache and strips the scheme", async () => {
    const { context, clock } = contextOf("rediss://cache.internal:6379");
    const provider: DatabaseAuthProvider = RedisIamAuth({
      cloud: "aws",
      region: "us-east-1",
      clusterName: "my-cache",
      userId: "iam user",
      auth: staticKeys(),
    });
    expect(provider.kind).toBe("redis-iam");
    expect(provider.requiresTls).toBe(true);

    const token = await provider
      .createSource(
        { region: "us-east-1", clusterName: "my-cache", userId: "iam user", ...KEYS },
        context,
      )
      .token();

    const expected = presignAwsUrl(
      {
        method: "GET",
        protocol: "http:",
        host: "my-cache",
        path: "/",
        query: { Action: "connect", User: "iam user" },
        service: "elasticache",
        region: "us-east-1",
        now: clock.now(),
        expiresInSeconds: 900,
      },
      { accessKeyId: KEYS["aws.accessKeyId"], secretAccessKey: KEYS["aws.secretAccessKey"] },
    );
    expect(token).toBe(expected.href.slice("http://".length));
    expect(token.startsWith("my-cache/?Action=connect&User=iam%20user&")).toBe(true);
  });

  it("on GCP is the workload's cloud-platform token (Memorystore)", async () => {
    const stub = routed(
      on("GET", "http://metadata.google.internal/", (asked) =>
        Response.json({
          access_token: asked.url.includes("cloud-platform") ? "mem-token" : "wrong",
          expires_in: 3600,
        }),
      ),
    );
    const { clock } = contextOf("rediss://x");
    const source = RedisIamAuth({ cloud: "gcp" }).createSource(
      {},
      { url: "rediss://x", clock, fetch: stub.fetch, environment: {} },
    );

    expect(await source.token()).toBe("mem-token");
  });
});

describe("#1619: CloudSqlIamAuth", () => {
  it("is the workload's Cloud SQL login token, asked for the sqlservice.login scope whatever scopes the auth names", async () => {
    const stub = routed(
      on("GET", "http://metadata.google.internal/", (asked) =>
        Response.json({
          access_token: new URL(asked.url).searchParams.get("scopes") ?? "none",
          expires_in: 3600,
        }),
      ),
    );
    const { clock } = contextOf(PG);
    const provider = CloudSqlIamAuth({ auth: GcpAuth.workloadIdentity({ scopes: ["other"] }) });
    expect(provider.kind).toBe("cloud-sql-iam");
    expect(provider.requiresTls).toBe(true);

    const source = provider.createSource(
      {},
      { url: PG, clock, fetch: stub.fetch, environment: {} },
    );

    expect(await source.token()).toBe("https://www.googleapis.com/auth/sqlservice.login");
    expect(source.nextRefreshInMs()).toBe(minutes(55));
  });

  it("defaults to the workload's identity", () => {
    expect(CloudSqlIamAuth().describes).toBe("cloud-sql-iam (gcp-workload-identity)");
  });
});

describe("#1619: ElastiCache Serverless", () => {
  it("signs ResourceType=ServerlessCache for a serverless cache, between Action and User", async () => {
    const { context, clock } = contextOf("rediss://cache.internal:6379");
    const provider = RedisIamAuth({
      cloud: "aws",
      region: "us-east-1",
      clusterName: "my-serverless-cache",
      userId: "iam-user",
      serverless: true,
      auth: staticKeys(),
    });

    const token = await provider
      .createSource(
        { region: "us-east-1", clusterName: "my-serverless-cache", userId: "iam-user", ...KEYS },
        context,
      )
      .token();

    const expected = presignAwsUrl(
      {
        method: "GET",
        protocol: "http:",
        host: "my-serverless-cache",
        path: "/",
        query: { Action: "connect", ResourceType: "ServerlessCache", User: "iam-user" },
        service: "elasticache",
        region: "us-east-1",
        now: clock.now(),
        expiresInSeconds: 900,
      },
      { accessKeyId: KEYS["aws.accessKeyId"], secretAccessKey: KEYS["aws.secretAccessKey"] },
    );
    expect(token).toBe(expected.href.slice("http://".length));
    expect(
      token.startsWith(
        "my-serverless-cache/?Action=connect&ResourceType=ServerlessCache&User=iam-user&",
      ),
    ).toBe(true);
  });

  it("a replication group's token has no ResourceType", async () => {
    const { context } = contextOf("rediss://cache.internal:6379");
    const token = await RedisIamAuth({
      cloud: "aws",
      region: "eu-west-1",
      clusterName: "c",
      userId: "u",
      auth: staticKeys(),
    })
      .createSource({ region: "eu-west-1", clusterName: "c", userId: "u", ...KEYS }, context)
      .token();
    expect(token).not.toContain("ResourceType");
  });
});

describe("#1619: the remaining life of a token", () => {
  it("is none before a token is held, then the real life left, on every source", async () => {
    const { context, clock } = contextOf(PG);
    const source = RdsIamAuth({ region: "eu-west-1", auth: staticKeys() }).createSource(
      { region: "eu-west-1", ...KEYS },
      context,
    );
    expect(source.remainingMs()).toBeUndefined();

    await source.warm();
    expect(source.remainingMs()).toBe(minutes(15));
    await clock.advance(minutes(4));
    expect(source.remainingMs()).toBe(minutes(11));
  });

  it("is a Google token's life", async () => {
    const stub = routed(
      on("GET", "http://metadata.google.internal/", () =>
        Response.json({ access_token: "t", expires_in: 1800 }),
      ),
    );
    const { clock } = contextOf(PG);
    const source = CloudSqlIamAuth().createSource(
      {},
      { url: PG, clock, fetch: stub.fetch, environment: {} },
    );
    await source.warm();
    expect(source.remainingMs()).toBe(minutes(30));
  });
});

describe("#1619: a token at its very end", () => {
  const held = async (fetch?: typeof globalThis.fetch) => {
    const { context, clock } = contextOf(PG, fetch);
    const source = RdsIamAuth({ region: "eu-west-1", auth: staticKeys() }).createSource(
      { region: "eu-west-1", ...KEYS },
      context,
    );
    return { clock, source, first: await source.token() };
  };

  it("is renewed before a connect gets one: the server would be sent it ended", async () => {
    const { clock, source, first } = await held();
    await clock.advance((minutes(15) - 1) as Milliseconds);
    expect(source.remainingMs()).toBe(1);
    const next = await source.warm();
    expect(next).not.toBe(first);
    expect(source.peekToken()).toBe(next);
    expect(source.remainingMs()).toBe(minutes(15));
  });

  it("with more than ten seconds left it is handed out, renewed behind the caller", async () => {
    const { clock, source, first } = await held();
    await clock.advance((minutes(15) - seconds(10) - 1) as Milliseconds);
    expect(await source.warm()).toBe(first);
  });

  it("with exactly ten it is renewed", async () => {
    const { clock, source, first } = await held();
    await clock.advance((minutes(15) - seconds(10)) as Milliseconds);
    expect(await source.warm()).not.toBe(first);
  });
});

describe("#1619: RefreshingCache at the end of a value", () => {
  const cacheOf = (lifetimeMs: number) => {
    const clock = newClock();
    const state = { asked: 0, failure: undefined as Error | undefined };
    const cache = new RefreshingCache(() => {
      state.asked += 1;
      return state.failure === undefined
        ? Promise.resolve({ value: `v${String(state.asked)}`, lifetimeMs })
        : Promise.reject(state.failure);
    }, clock);
    return { clock, state, cache };
  };

  it("the exchange failed: the value in hand is used while it lasts, and its end is the failure", async () => {
    const { clock, state, cache } = cacheOf(minutes(15));
    expect(await cache.get()).toBe("v1");
    await clock.advance((minutes(15) - seconds(1)) as Milliseconds);
    state.failure = new Error("STS is down");
    expect(await cache.get()).toBe("v1");
    expect(await cache.get()).toBe("v1");
    expect(state.asked).toBe(2);
    await clock.advance(seconds(1));
    await expect(cache.get()).rejects.toThrow("STS is down");
  });

  it("a value refused while the exchange ran is not given back", async () => {
    const { clock, state, cache } = cacheOf(minutes(15));
    await cache.get();
    await clock.advance((minutes(15) - seconds(1)) as Milliseconds);
    state.failure = new Error("STS is down");
    const waiting = cache.get();
    cache.rejected(() => true);
    await expect(waiting).rejects.toThrow("STS is down");
  });

  it("one that never lives longer than that is renewed at half its life, not at every call", async () => {
    const { clock, state, cache } = cacheOf(seconds(8));
    for (let call = 0; call < 5; call += 1) expect(await cache.get()).toBe("v1");
    expect(state.asked).toBe(1);
    await clock.advance(seconds(4));
    expect(await cache.get()).toBe("v2");
  });
});
