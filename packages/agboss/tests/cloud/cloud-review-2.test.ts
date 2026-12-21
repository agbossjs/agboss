/**
 * #1618 second review: a credential service's outage fails over as a model's would, a body is read within a
 * bound, a short-lived or already expired credential starts no storm of exchanges, Google's service-account
 * token renews as AWS keys and Entra tokens do, and SigV4 folds only the whitespace that goes on the wire.
 */
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AwsCredentialSource } from "../../src/cloud/aws-credentials.js";
import { signedHeadersOf } from "../../src/cloud/aws-sigv4-canonical.js";
import { bytesWithin, textWithin } from "../../src/cloud/bounded-body.js";
import { credentialFetchOf, MOST_CREDENTIAL_BYTES } from "../../src/cloud/credential-fetch.js";
import { GcpTokenSource } from "../../src/cloud/gcp-auth.js";
import {
  MOST_REFRESH_GAP_MS,
  REFRESH_AHEAD_MS,
  RefreshingCache,
} from "../../src/cloud/refreshing-cache.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { isFailoverError } from "../../src/models/failover-error.js";
import { ModelFailure } from "../../src/models/model-failure.js";
import { ModelProviderFailureError } from "../../src/models/transport/failure-error.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { milliseconds } from "../models/time.js";
import { credentialsJson, isoIn, newClock, on, routed } from "./cloud.fixture.js";

const failureOf = async (run: () => Promise<unknown>): Promise<Error> =>
  (await run().then(
    () => new Error("it did not fail"),
    (error: unknown) => error,
  )) as Error;

const reasonOf = (failure: Error): string =>
  failure.cause instanceof Error ? failure.cause.message : failure.message;

/** A body of `size` bytes in chunks of `chunk`. */
function bodyOf(size: number, chunk = 64 * 1024): ReadableStream<Uint8Array> {
  let left = size;
  return new ReadableStream({
    pull(controller) {
      if (left <= 0) {
        controller.close();
        return;
      }
      const next = Math.min(chunk, left);
      left -= next;
      controller.enqueue(new Uint8Array(next).fill(120));
    },
  });
}

describe("#1618 review 2 (M1): a credential service's outage fails over", () => {
  const sendOf = (answer: () => Response) =>
    credentialFetchOf(
      () => Promise.resolve(answer()),
      new VirtualClock(),
      seconds(1),
      "the service",
    );

  it.each([
    [503, ModelFailure.ServerError],
    [500, ModelFailure.ServerError],
    [429, ModelFailure.RateLimited],
    [408, ModelFailure.Timeout],
  ])(
    "a %i is the provider's failure (%s): the call fails over, the service named",
    async (status, failure) => {
      const outage = await failureOf(() =>
        sendOf(() => new Response("down", { status }))("http://a.test/"),
      );

      expect(outage).toBeInstanceOf(ModelProviderFailureError);
      expect(outage).toMatchObject({ failure });
      expect(reasonOf(outage)).toBe(`the service answered ${String(status)}`);
      expect(isFailoverError(outage, undefined)).toBe(true);
    },
  );

  it("a refusal (a 4xx) is no outage: the answer is handed to the source, which names it", async () => {
    const answer = await sendOf(() => new Response("no", { status: 403 }))("http://a.test/");

    expect(answer.status).toBe(403);
    expect(await answer.text()).toBe("no");
  });

  it("no answer in time and no connection are outages too", async () => {
    const clock = new VirtualClock();
    const hanging = credentialFetchOf(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        }),
      clock,
      seconds(1),
      "the service",
    );
    const unreachable = credentialFetchOf(
      () => Promise.reject(new TypeError("fetch failed")),
      clock,
      seconds(1),
      "the service",
    );

    const late = hanging("http://a.test/").catch((error: unknown) => error as Error);
    await clock.advance(milliseconds(1000));
    const timedOut = await late;
    const lost = await failureOf(() => unreachable("http://a.test/"));

    expect(timedOut).toMatchObject({ failure: ModelFailure.Timeout });
    expect(lost).toMatchObject({ failure: ModelFailure.NetworkError });
    expect(isFailoverError(timedOut, undefined) && isFailoverError(lost, undefined)).toBe(true);
  });

  it("IMDS, STS, Entra ID and Google failing on their side fail over; a refusal of theirs does not", async () => {
    const imds = new AwsCredentialSource({
      auth: { kind: "iam" },
      region: "us-east-1",
      environment: {},
      fetch: routed(on("PUT", "http://169.254.169.254/", () => new Response("x", { status: 503 })))
        .fetch,
      clock: newClock(),
    });
    const refusedImds = new AwsCredentialSource({
      auth: { kind: "iam" },
      region: "us-east-1",
      environment: {},
      fetch: routed(on("PUT", "http://169.254.169.254/", () => new Response("x", { status: 403 })))
        .fetch,
      clock: newClock(),
    });

    const outage = await failureOf(() => imds.credentials());
    const refusal = await failureOf(() => refusedImds.credentials());

    expect(isFailoverError(outage, undefined)).toBe(true);
    expect(refusal).toBeInstanceOf(ConfigError.ModelProvider);
    expect(isFailoverError(refusal, undefined)).toBe(false);
  });
});

describe("#1618 review 2 (L1): a body read within a bound", () => {
  it("a credential answer of the bound is read; one byte more is an outage, the rest unread", async () => {
    const sendOf = (size: number) =>
      credentialFetchOf(
        () => Promise.resolve(new Response(bodyOf(size))),
        new VirtualClock(),
        seconds(1),
        "the service",
      );

    expect(
      (await (await sendOf(MOST_CREDENTIAL_BYTES)("http://a.test/")).arrayBuffer()).byteLength,
    ).toBe(MOST_CREDENTIAL_BYTES);
    const outage = await failureOf(() => sendOf(MOST_CREDENTIAL_BYTES + 1)("http://a.test/"));
    expect(outage).toMatchObject({ failure: ModelFailure.ServerError });
    expect(reasonOf(outage)).toBe(
      `the service answered more than ${String(MOST_CREDENTIAL_BYTES)} bytes`,
    );
    expect(MOST_CREDENTIAL_BYTES).toBe(1_048_576);
  });

  it("bytesWithin reads a body in its chunks, none for no body, and stops past the bound", async () => {
    expect(await bytesWithin(new Response(bodyOf(10, 3)), 10)).toEqual(
      new Uint8Array(10).fill(120),
    );
    expect(await bytesWithin(new Response(null), 10)).toEqual(new Uint8Array(0));
    expect(await bytesWithin(new Response(bodyOf(11, 3)), 10)).toBeUndefined();
    expect(await textWithin(new Response("héllo"), 10, "x")).toBe("héllo");
    await expect(textWithin(new Response("too long"), 3, "the API")).rejects.toThrow(
      "the API answered more than 3 bytes",
    );
  });
});

describe("#1618 review 2 (M4): no storm of exchanges", () => {
  it("a value of a short life is renewed at most once every half of it, and never more often than a minute", async () => {
    const clock = new VirtualClock();
    let calls = 0;
    const cache = new RefreshingCache(() => {
      calls += 1;
      return Promise.resolve({ value: `v${String(calls)}`, lifetimeMs: 2 * 60_000 });
    }, clock);

    expect(await cache.get()).toBe("v1");
    // inside the window from the start: yet no exchange until half of its life is gone
    for (let ask = 0; ask < 5; ask += 1) await cache.get();
    await clock.advance(milliseconds(59_999));
    await cache.get();
    expect(calls).toBe(1);
    await clock.advance(milliseconds(1));
    expect(await cache.get()).toBe("v1");
    await new Promise((resolve) => setImmediate(resolve));
    expect(calls).toBe(2);
    expect(MOST_REFRESH_GAP_MS).toBe(60_000);
    expect(REFRESH_AHEAD_MS).toBe(300_000);
  });

  it("a long-lived value inside its window waits at most a minute between renewals", async () => {
    const clock = new VirtualClock();
    let calls = 0;
    const cache = new RefreshingCache(() => {
      calls += 1;
      return calls === 1
        ? Promise.resolve({ value: "v1", lifetimeMs: 10 * 60_000 })
        : Promise.reject(new Error("down"));
    }, clock);
    await cache.get();

    await clock.advance(milliseconds(59_999));
    await cache.get();
    expect(calls).toBe(1);
  });

  it("a value that has already expired on arrival is refused, with the reason, and backed off", async () => {
    const clock = new VirtualClock();
    let calls = 0;
    const cache = new RefreshingCache(() => {
      calls += 1;
      return Promise.resolve({ value: "stale", lifetimeMs: calls === 1 ? 0 : Number.NaN });
    }, clock);

    const failure = await failureOf(() => cache.get());
    await failureOf(() => cache.get());

    expect(failure).toBeInstanceOf(ConfigError.ModelProvider);
    expect(failure.message).toBe(
      "the credential service answered a value that has already expired (is this host's clock ahead of it?)",
    );
    expect(calls).toBe(1);
    await clock.advance(milliseconds(1000));
    await expect(cache.get()).rejects.toThrow(/already expired/);
    expect(calls).toBe(2);
  });

  it("AWS keys whose Expiration has passed are refused, not used and asked for at every call", async () => {
    const clock = newClock();
    const stub = routed(
      on("GET", "http://169.254.170.23/", () =>
        Response.json(credentialsJson("OLD", isoIn(clock, -60))),
      ),
    );
    const source = new AwsCredentialSource({
      auth: { kind: "iam" },
      region: "us-east-1",
      environment: { AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.23/c" },
      fetch: stub.fetch,
      clock,
    });

    await expect(source.credentials()).rejects.toThrow(/already expired/);
    await expect(source.credentials()).rejects.toThrow(/already expired/);
    expect(stub.asked).toHaveLength(1);
  });
});

describe("#1618 review 2 (M3): Google's service-account token, renewed as the others are", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = JSON.stringify({
    type: "service_account",
    client_email: "sa@p.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
  });
  const TOKEN = "https://oauth2.googleapis.com/token";

  function accountOf(answer: (call: number) => Response, scopes?: readonly string[]) {
    const clock = newClock();
    let calls = 0;
    const stub = routed(
      on("POST", TOKEN, () => {
        calls += 1;
        return answer(calls);
      }),
    );
    const source = new GcpTokenSource({
      auth: {
        kind: "service-account",
        credentials: key,
        ...(scopes === undefined ? {} : { scopes }),
      },
      fetch: stub.fetch,
      clock,
    });
    return { source, clock, stub, calls: () => calls };
  }

  const scopeOf = (body: string): unknown => {
    const assertion = new URLSearchParams(body).get("assertion") ?? "";
    const claims = assertion.split(".")[1] ?? "";
    return (JSON.parse(Buffer.from(claims, "base64url").toString("utf8")) as { scope: unknown })
      .scope;
  };

  it("is renewed behind the token in hand, which is served at once: a slow endpoint delays no call", async () => {
    const clock = newClock();
    let calls = 0;
    const source = new GcpTokenSource({
      auth: { kind: "service-account", credentials: key },
      clock,
      fetch: () => {
        calls += 1;
        return calls === 1
          ? Promise.resolve(Response.json({ access_token: "a1", expires_in: 3600 }))
          : new Promise<Response>(() => undefined);
      },
    });
    expect(await source.token()).toBe("a1");
    await clock.advance(milliseconds(56 * 60_000));

    expect(await source.token()).toBe("a1");
    expect(await source.token()).toBe("a1");
    expect(calls).toBe(2);
  });

  it("a refused exchange names its OAuth2 error, is backed off, and a token a header cannot carry is refused", async () => {
    const refused = accountOf(() =>
      Response.json({ error: "invalid_grant", error_description: "bad\nkey" }, { status: 400 }),
    );
    const unsafe = accountOf(() => Response.json({ access_token: "a\nb", expires_in: 3600 }));
    const empty = accountOf(() => Response.json({}, { status: 400 }));

    const failure = await failureOf(() => refused.source.token());
    await failureOf(() => refused.source.token());

    expect(failure.message).toBe(
      "GCP credentials: the token endpoint answered 400 (invalid_grant: bad)",
    );
    expect(refused.calls()).toBe(1);
    expect((await failureOf(() => unsafe.source.token())).message).toBe(
      "the token endpoint's access_token holds a character a header cannot carry (only printable ASCII)",
    );
    expect((await failureOf(() => empty.source.token())).message).toBe(
      "GCP credentials: the token endpoint answered 400 (no error code)",
    );
  });

  it("asks for its scopes, space-separated; none or an empty list is cloud-platform; the grant is a JWT bearer", async () => {
    const answer = () => Response.json({ access_token: "a", expires_in: 3600 });
    const two = accountOf(answer, ["https://a.example/x", "https://b.example/y"]);
    const none = accountOf(answer);
    const empty = accountOf(answer, []);

    await Promise.all([two.source.token(), none.source.token(), empty.source.token()]);

    expect(scopeOf(two.stub.asked[0]?.body ?? "")).toBe("https://a.example/x https://b.example/y");
    expect(scopeOf(none.stub.asked[0]?.body ?? "")).toBe(
      "https://www.googleapis.com/auth/cloud-platform",
    );
    expect(scopeOf(empty.stub.asked[0]?.body ?? "")).toBe(
      "https://www.googleapis.com/auth/cloud-platform",
    );
    expect(new URLSearchParams(two.stub.asked[0]?.body).get("grant_type")).toBe(
      "urn:ietf:params:oauth:grant-type:jwt-bearer",
    );
    expect(two.stub.asked[0]?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
  });
});

describe("#1618 review 2 (L5): the whitespace a signature folds", () => {
  it("only spaces and tabs inside, and HTTP whitespace at the ends: any other space is signed as it goes", () => {
    expect(
      signedHeadersOf({
        "x-a": " \t a \t\t b \r\n",
        "x-b": "a  b",
        "x-c": " c ",
        "x-d": "\na",
      }),
    ).toEqual([
      ["x-a", "a b"],
      ["x-b", "a  b"],
      ["x-c", " c "],
      ["x-d", "a"],
    ]);
  });
});

describe("#1618 review 2: edges the shard asks for", () => {
  it("a value of a minute is renewed behind its callers after half of it, not after a minute", async () => {
    const clock = new VirtualClock();
    let calls = 0;
    const cache = new RefreshingCache(() => {
      calls += 1;
      return Promise.resolve({ value: `v${String(calls)}`, lifetimeMs: 60_000 });
    }, clock);
    await cache.get();

    await clock.advance(milliseconds(29_999));
    await cache.get();
    expect(calls).toBe(1);
    await clock.advance(milliseconds(1));
    await cache.get();
    await new Promise((resolve) => setImmediate(resolve));
    expect(calls).toBe(2);
  });

  it("variables set to empty texts are not set: the chain reaches the instance", async () => {
    const roles = "http://169.254.169.254/latest/meta-data/iam/security-credentials/";
    const source = new AwsCredentialSource({
      auth: { kind: "iam" },
      region: "us-east-1",
      environment: {
        AWS_CONTAINER_CREDENTIALS_FULL_URI: "",
        AWS_WEB_IDENTITY_TOKEN_FILE: "",
        AWS_ROLE_ARN: "",
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "",
      },
      fetch: routed(
        on("PUT", "http://169.254.169.254/latest/api/token", () => new Response("tok")),
        on("GET", roles, (asked) =>
          asked.url === roles ? new Response("role") : Response.json(credentialsJson("EC2", "")),
        ),
      ).fetch,
      clock: newClock(),
    });

    expect((await source.credentials()).accessKeyId).toBe("EC2");
  });

  it("a refusal of the instance's role keys, or of Google's metadata server, names the service and its status", async () => {
    const roles = "http://169.254.169.254/latest/meta-data/iam/security-credentials/";
    const instance = new AwsCredentialSource({
      auth: { kind: "iam" },
      region: "us-east-1",
      environment: {},
      fetch: routed(
        on("PUT", "http://169.254.169.254/latest/api/token", () => new Response("tok")),
        on("GET", roles, (asked) =>
          asked.url === roles ? new Response("role") : new Response("no", { status: 404 }),
        ),
      ).fetch,
      clock: newClock(),
    });
    const google = new GcpTokenSource({
      auth: { kind: "workload-identity" },
      fetch: () => Promise.resolve(new Response("no", { status: 403 })),
      clock: newClock(),
    });

    expect((await failureOf(() => instance.credentials())).message).toBe(
      "AWS credentials: the instance metadata service answered 404",
    );
    const refused = await failureOf(() => google.token());
    expect(refused).toBeInstanceOf(ConfigError.ModelProvider);
    expect(refused.message).toBe("GCP credentials: the metadata server answered 403");
  });

  it("a service account's assertion is issued now, in seconds", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const clock = newClock();
    const stub = routed(
      on("POST", "https://oauth2.googleapis.com/token", () =>
        Response.json({ access_token: "a", expires_in: 3600 }),
      ),
    );
    const source = new GcpTokenSource({
      auth: {
        kind: "service-account",
        credentials: JSON.stringify({
          type: "service_account",
          client_email: "sa@p.iam.gserviceaccount.com",
          private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
        }),
      },
      fetch: stub.fetch,
      clock,
    });

    await source.token();
    const assertion = new URLSearchParams(stub.asked[0]?.body).get("assertion") ?? "";
    const claims = JSON.parse(
      Buffer.from(assertion.split(".")[1] ?? "", "base64url").toString("utf8"),
    ) as { iat: number; exp: number };

    expect(claims.iat).toBe(Math.floor(clock.now().getTime() / 1000));
    expect(claims.exp).toBe(claims.iat + 3600);
  });
});
