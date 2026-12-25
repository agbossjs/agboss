/**
 * #1619: MongoDB's IAM login — `MONGODB-AWS` credentials and `MONGODB-OIDC` access tokens, taken from the same
 * sources as every other database token.
 */
import { describe, expect, it } from "vitest";
import { AwsAuth, GcpAuth } from "../../src/cloud/auth-descriptors.js";
import { CloudSqlIamAuth, type DatabaseAuthProvider } from "../../src/cloud/db-iam-auth.js";
import { MongoIamAuth } from "../../src/cloud/db-mongo-auth.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { secret } from "../../src/environments/secret.js";
import { minutes } from "../../src/units/index.js";
import { newClock, on, routed } from "./cloud.fixture.js";

const KEYS = { "aws.accessKeyId": "AKIDEXAMPLE", "aws.secretAccessKey": "SECRETEXAMPLE" };
const URL_ = "mongodb://cluster.internal/app";

describe("#1619: MongoIamAuth", () => {
  it("aws-iam is the MONGODB-AWS mechanism, with TLS, as a frozen descriptor", () => {
    const auth = MongoIamAuth({
      kind: "aws-iam",
      region: "eu-west-1",
      auth: AwsAuth.credentials({ accessKeyId: secret("A"), secretAccessKey: secret("B") }),
    });

    expect(Object.isFrozen(auth)).toBe(true);
    expect(auth.kind).toBe("mongo-iam");
    expect(auth.mechanism).toBe("aws-iam");
    expect(auth.requiresTls).toBe(true);
    expect(auth.describes).toBe("mongo-iam aws (aws-credentials)");
    expect(auth.parameters).toEqual({ region: "eu-west-1" });
  });

  it("aws-iam gives the keys the chain holds, dynamically, and tells when they are due for renewal", async () => {
    const clock = newClock();
    const auth = MongoIamAuth({
      kind: "aws-iam",
      region: "eu-west-1",
      auth: AwsAuth.credentials({ accessKeyId: secret("A"), secretAccessKey: secret("B") }),
    });
    const source = auth.createSource(
      { region: "eu-west-1", ...KEYS, "aws.sessionToken": "SESSION" },
      { url: URL_, clock, environment: {} },
    );
    expect(source.nextRefreshInMs()).toBeUndefined();

    expect(await source.credentials()).toEqual({
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "SECRETEXAMPLE",
      sessionToken: "SESSION",
    });
    // long-lived keys never come due
    expect(source.nextRefreshInMs()).toBeUndefined();
  });

  it("aws-iam with temporary keys comes due five minutes before they end", async () => {
    const clock = newClock();
    const stub = routed(
      on("GET", "http://169.254.170.23/", () =>
        Response.json({
          AccessKeyId: "POD",
          SecretAccessKey: "s",
          Token: "t",
          Expiration: new Date(clock.now().getTime() + minutes(60)).toISOString(),
        }),
      ),
    );
    const auth = MongoIamAuth({ kind: "aws-iam", region: "eu-west-1" });
    const source = auth.createSource(
      { region: "eu-west-1" },
      {
        url: URL_,
        clock,
        fetch: stub.fetch,
        environment: { AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.23/v1/credentials" },
      },
    );

    await source.credentials();
    expect(source.nextRefreshInMs()).toBe(minutes(55));
    await clock.advance(minutes(10));
    expect(source.nextRefreshInMs()).toBe(minutes(45));
  });

  it("given no clock, as a migration gives none, tells by the system's when the keys end", async () => {
    const stub = routed(
      on("GET", "http://169.254.170.23/", () =>
        Response.json({
          ...{ AccessKeyId: "POD", SecretAccessKey: "s", Token: "t" },
          Expiration: "2999-01-01T00:00:00.000Z",
        }),
      ),
    );
    const environment = {
      AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.23/v1/credentials",
    };
    const source = MongoIamAuth({ kind: "aws-iam", region: "eu-west-1" }).createSource(
      { region: "eu-west-1" },
      { url: URL_, fetch: stub.fetch, environment },
    );

    expect(await source.credentials()).toMatchObject({ accessKeyId: "POD" });
    expect(source.remainingMs()).toBeGreaterThan(0);
  });

  it("oidc is the MONGODB-OIDC mechanism over the token of any database auth provider", async () => {
    const stub = routed(
      on("GET", "http://metadata.google.internal/", () =>
        Response.json({ access_token: "oidc-token", expires_in: 3600 }),
      ),
    );
    const clock = newClock();
    const auth = MongoIamAuth({
      kind: "oidc",
      tokenProvider: CloudSqlIamAuth({ auth: GcpAuth.workloadIdentity() }),
    });
    expect(auth.describes).toBe("mongo-iam oidc (cloud-sql-iam (gcp-workload-identity))");
    expect(auth.requiresTls).toBe(true);

    const source = auth.createSource({}, { url: URL_, clock, fetch: stub.fetch, environment: {} });

    expect(await source.token()).toBe("oidc-token");
    expect(source.nextRefreshInMs()).toBe(minutes(55));
    source.rejected("oidc-token");
    expect(source.peekToken()).toBeUndefined();
  });

  it("is a branch of DatabaseAuthProvider, told apart by its kind", () => {
    const providers: DatabaseAuthProvider[] = [
      CloudSqlIamAuth(),
      MongoIamAuth({ kind: "aws-iam", region: "eu-west-1" }),
      MongoIamAuth({ kind: "oidc", tokenProvider: CloudSqlIamAuth() }),
    ];
    expect(providers.map((one) => (one.kind === "mongo-iam" ? one.mechanism : one.kind))).toEqual([
      "cloud-sql-iam",
      "aws-iam",
      "oidc",
    ]);
  });

  it("both mechanisms ask for TLS whatever their token provider says", () => {
    const provider = { ...CloudSqlIamAuth(), requiresTls: false };
    expect(MongoIamAuth({ kind: "oidc", tokenProvider: provider }).requiresTls).toBe(true);
  });

  it("oidc carries the settings and secrets of its token provider", () => {
    const provider = CloudSqlIamAuth({
      auth: GcpAuth.serviceAccount(secret("GCP_KEY"), { tokenUrl: "https://token.example/" }),
    });
    const auth = MongoIamAuth({ kind: "oidc", tokenProvider: provider });
    expect(auth.parameters).toEqual(provider.parameters);
    expect(auth.secrets).toEqual(provider.secrets);
  });
});

describe("#1619: MongoIamAuth failures", () => {
  it("aws-iam that cannot get keys fails with a DatabaseAuthFailed naming mongo-iam, the failure as its cause", async () => {
    const clock = newClock();
    const stub = routed(
      on("GET", "http://169.254.170.23/", () => new Response("no", { status: 403 })),
    );
    const auth = MongoIamAuth({ kind: "aws-iam", region: "eu-west-1" });
    const source = auth.createSource(
      { region: "eu-west-1" },
      {
        url: URL_,
        clock,
        fetch: stub.fetch,
        environment: { AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.23/v1/credentials" },
      },
    );

    const failure = await source.credentials().catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(StoreError.DatabaseAuthFailed);
    expect((failure as StoreError.DatabaseAuthFailed).provider).toBe("mongo-iam");
    expect((failure as { cause?: unknown }).cause).toBeInstanceOf(Error);
  });
});

describe("#1619: MongoAwsSource shares the source surface", () => {
  const setup = () => {
    const clock = newClock();
    let fetched = 0;
    const stub = routed(
      on("GET", "http://169.254.170.23/", () => {
        fetched += 1;
        return Response.json({
          AccessKeyId: `POD${String(fetched)}`,
          SecretAccessKey: "s",
          Token: "t",
          Expiration: new Date(clock.now().getTime() + minutes(60)).toISOString(),
        });
      }),
    );
    const auth = MongoIamAuth({ kind: "aws-iam", region: "eu-west-1" });
    const source = auth.createSource(
      { region: "eu-west-1" },
      {
        url: URL_,
        clock,
        fetch: stub.fetch,
        environment: { AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.23/v1/credentials" },
      },
    );
    return { source, clock, fetched: () => fetched };
  };

  it("warm() holds keys, and remainingMs() says how long they live", async () => {
    const { source, clock } = setup();
    expect(source.remainingMs()).toBeUndefined();

    const keys = await source.warm();

    expect(keys.accessKeyId).toBe("POD1");
    expect(source.remainingMs()).toBe(minutes(60));
    await clock.advance(minutes(10));
    expect(source.remainingMs()).toBe(minutes(50));
  });

  it("rejected() drops the keys: the next credentials() fetches new ones", async () => {
    const { source, fetched } = setup();
    const first = await source.credentials();

    source.rejected(first.accessKeyId);
    const next = await source.credentials();

    expect(fetched()).toBe(2);
    expect(next.accessKeyId).toBe("POD2");
  });

  it("holds no life to tell of once its keys were refused, until new ones are fetched", async () => {
    const { source } = setup();
    const { accessKeyId } = await source.credentials();

    source.rejected("another-key");
    expect(source.remainingMs()).toBe(minutes(60));
    source.rejected(accessKeyId);

    expect(source.remainingMs()).toBeUndefined();
    expect(source.nextRefreshInMs()).toBeUndefined();
    await source.warm();
    expect(source.remainingMs()).toBe(minutes(60));
  });

  it("rejected() of keys it does not hold changes nothing", async () => {
    const { source, fetched } = setup();
    await source.credentials();
    source.rejected("OTHER");
    await source.credentials();
    expect(fetched()).toBe(1);
  });
});
