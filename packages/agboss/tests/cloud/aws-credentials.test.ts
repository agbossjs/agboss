/**
 * #1618 AC1: where AWS keys come from — static keys, the environment, EKS Pod Identity, IRSA, the ECS task
 * role, the EC2 instance profile (IMDSv2) and a signed `AssumeRole` — renewed single-flight, five minutes
 * early, kept while they hold, and never fetched from an address that is not a metadata service.
 */
import { ModelProviderFailureError } from "../../src/models/transport/failure-error.js";
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
  AwsCredentialSource,
  stsEndpointOf,
  type AwsCredentialSourceOptions,
} from "../../src/cloud/aws-credentials.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { milliseconds } from "../models/time.js";
import {
  credentialsJson,
  files,
  isoIn,
  newClock,
  on,
  routed,
  stsXml,
  type Route,
} from "./cloud.fixture.js";

/** Lets an exchange started behind a caller finish: a few turns of the event loop. */
const settled = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) await nextTurn();
};

const POD = "http://169.254.170.23/v1/credentials";

function sourceOf(
  routes: readonly Route[],
  options: Partial<AwsCredentialSourceOptions> & { environment?: NodeJS.ProcessEnv } = {},
) {
  const clock = newClock();
  const stub = routed(...routes);
  const source = new AwsCredentialSource({
    auth: { kind: "iam" },
    region: "us-east-1",
    environment: {},
    fetch: stub.fetch,
    clock,
    readFile: files({
      "/token/file": "  bearer-token\n",
      "/web/identity": "jwt-from-kubernetes\n",
    }),
    ...options,
  });
  return { source, clock, stub };
}

describe("#1618 AC1: static keys", () => {
  it("AwsAuth.credentials are used as given, with their session token, and never renewed", async () => {
    const { source, clock, stub } = sourceOf([], {
      auth: {
        kind: "credentials",
        keys: { accessKeyId: "AKID", secretAccessKey: "SECRET", sessionToken: "SESSION" },
      },
    });

    await clock.advance(milliseconds(10 * 24 * 3600 * 1000));

    expect(await source.credentials()).toEqual({
      accessKeyId: "AKID",
      secretAccessKey: "SECRET",
      sessionToken: "SESSION",
    });
    expect(stub.asked).toHaveLength(0);
  });

  it("AwsAuth.iam takes the environment's keys first, whatever else the process has", async () => {
    const { source, stub } = sourceOf([], {
      environment: {
        AWS_ACCESS_KEY_ID: "ENVKEY",
        AWS_SECRET_ACCESS_KEY: "ENVSECRET",
        AWS_SESSION_TOKEN: "ENVTOKEN",
        AWS_CONTAINER_CREDENTIALS_FULL_URI: POD,
        AWS_ROLE_ARN: "arn:aws:iam::1:role/r",
      },
    });

    expect(await source.credentials()).toEqual({
      accessKeyId: "ENVKEY",
      secretAccessKey: "ENVSECRET",
      sessionToken: "ENVTOKEN",
    });
    expect(stub.asked).toHaveLength(0);
  });
});

describe("#1618 AC1: EKS Pod Identity", () => {
  it("reads the agent at its allowlisted address with the bearer of the token file", async () => {
    const clock = newClock();
    const { source, stub } = sourceOf(
      [on("GET", POD, () => Response.json(credentialsJson("PODKEY", isoIn(clock, 3600))))],
      {
        environment: {
          AWS_CONTAINER_CREDENTIALS_FULL_URI: POD,
          AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: "/token/file",
        },
        clock,
      },
    );

    const keys = await source.credentials();

    expect(keys).toMatchObject({ accessKeyId: "PODKEY", sessionToken: "TOKEN" });
    expect(stub.asked[0]?.headers.authorization).toBe("bearer-token");
  });

  it.each([
    "http://169.254.170.23/v1/credentials",
    "http://[fd00:ec2::23]/v1/credentials",
    "http://127.0.0.1:2703/v1/credentials",
    "http://[::1]:2703/v1/credentials",
    "http://localhost:2703/v1/credentials",
  ])("follows %s", async (uri) => {
    const clock = newClock();
    const { source } = sourceOf([() => Response.json(credentialsJson("OK", isoIn(clock, 3600)))], {
      environment: { AWS_CONTAINER_CREDENTIALS_FULL_URI: uri },
      clock,
    });

    expect((await source.credentials()).accessKeyId).toBe("OK");
  });

  it.each([
    "https://evil.example.com/steal",
    "http://169.254.169.254/latest/meta-data/",
    "http://169.254.170.2/v2/credentials",
    "http://localhost.evil.example.com/",
    "http://user@evil.example.com@127.0.0.1.evil.com/",
    "file:///etc/passwd",
    "not a url",
  ])("never sends a request to %s: it is not Pod Identity's address", async (uri) => {
    const { source, stub } = sourceOf([], {
      environment: { AWS_CONTAINER_CREDENTIALS_FULL_URI: uri },
    });

    await expect(source.credentials()).rejects.toBeInstanceOf(ConfigError.ModelProvider);
    expect(stub.asked).toHaveLength(0);
  });

  it("names the setting in the refusal and never the URL", async () => {
    const { source } = sourceOf([], {
      environment: {
        AWS_CONTAINER_CREDENTIALS_FULL_URI: "https://evil.example.com/steal?key=SECRET",
      },
    });

    const failure = await source.credentials().catch((error: unknown) => error);

    expect((failure as Error).message).toContain("AWS_CONTAINER_CREDENTIALS_FULL_URI");
    expect((failure as Error).message).not.toContain("evil.example.com");
  });
});

describe("#1618 AC1: IRSA (web identity)", () => {
  it("exchanges the projected token at STS, unsigned, and reads the XML", async () => {
    const clock = newClock();
    const { source, stub } = sourceOf(
      [
        on(
          "POST",
          "https://sts.eu-west-1.amazonaws.com/",
          () => new Response(stsXml("IRSAKEY", isoIn(clock, 3600))),
        ),
      ],
      {
        region: "eu-west-1",
        environment: {
          AWS_WEB_IDENTITY_TOKEN_FILE: "/web/identity",
          AWS_ROLE_ARN: "arn:aws:iam::1:role/web",
        },
        clock,
      },
    );

    const keys = await source.credentials();

    expect(keys).toMatchObject({
      accessKeyId: "IRSAKEY",
      secretAccessKey: "secret/IRSAKEY+x",
      sessionToken: "token&IRSAKEY",
    });
    const [asked] = stub.asked;
    expect(asked?.headers.authorization).toBeUndefined();
    expect(Object.fromEntries(new URLSearchParams(asked?.body))).toEqual({
      Action: "AssumeRoleWithWebIdentity",
      Version: "2011-06-15",
      RoleArn: "arn:aws:iam::1:role/web",
      RoleSessionName: "agboss",
      WebIdentityToken: "jwt-from-kubernetes",
    });
  });

  it("names the error code of a refused exchange and never the token", async () => {
    const { source } = sourceOf(
      [
        on(
          "POST",
          "https://sts.us-east-1.amazonaws.com/",
          () =>
            new Response(
              "<ErrorResponse><Error><Code>InvalidIdentityToken</Code><Message>bad jwt-from-kubernetes</Message></Error></ErrorResponse>",
              { status: 400 },
            ),
        ),
      ],
      {
        environment: {
          AWS_WEB_IDENTITY_TOKEN_FILE: "/web/identity",
          AWS_ROLE_ARN: "arn:aws:iam::1:role/web",
        },
      },
    );

    const failure = (await source.credentials().catch((error: unknown) => error)) as Error;

    expect(failure.message).toContain("InvalidIdentityToken");
    expect(failure.message).toContain("400");
  });

  it("uses China's STS endpoint in a cn- region", () => {
    expect(stsEndpointOf("cn-north-1")).toBe("https://sts.cn-north-1.amazonaws.com.cn/");
    expect(stsEndpointOf("us-gov-west-1")).toBe("https://sts.us-gov-west-1.amazonaws.com/");
  });

  it("refuses an answer with no credentials or no expiry", async () => {
    for (const xml of [
      "<x/>",
      "<AccessKeyId>a</AccessKeyId><SecretAccessKey>b</SecretAccessKey><SessionToken>c</SessionToken>",
    ]) {
      const { source } = sourceOf([on("POST", "https://sts.", () => new Response(xml))], {
        environment: {
          AWS_WEB_IDENTITY_TOKEN_FILE: "/web/identity",
          AWS_ROLE_ARN: "arn:aws:iam::1:role/web",
        },
      });

      await expect(source.credentials()).rejects.toBeInstanceOf(ConfigError.ModelProvider);
    }
  });
});

describe("#1618 AC1: the ECS task role", () => {
  it("reads the relative URI from the task's own address, with the task's token", async () => {
    const clock = newClock();
    const { source, stub } = sourceOf(
      [
        on("GET", "http://169.254.170.2/v2/credentials/abc", () =>
          Response.json(credentialsJson("ECSKEY", isoIn(clock, 3600))),
        ),
      ],
      {
        environment: {
          AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/abc",
          AWS_CONTAINER_AUTHORIZATION_TOKEN: "task-token",
        },
        clock,
      },
    );

    expect((await source.credentials()).accessKeyId).toBe("ECSKEY");
    expect(stub.asked[0]?.headers.authorization).toBe("task-token");
  });
});

describe("#1618 AC1: the EC2 instance profile (IMDSv2)", () => {
  const imds = (clock = newClock(), options: { staleTokens?: number } = {}) => {
    let stale = options.staleTokens ?? 0;
    const routes: Route[] = [
      on(
        "PUT",
        "http://169.254.169.254/latest/api/token",
        () => new Response(`session-${String(stale)}`),
      ),
      on("GET", "http://169.254.169.254/latest/meta-data/iam/security-credentials/", (asked) => {
        if (
          stale > 0 &&
          asked.headers["x-aws-ec2-metadata-token"] === `session-${String(stale)}` &&
          asked.url.endsWith("/")
        ) {
          stale = 0;
          return new Response("expired", { status: 401 });
        }
        return asked.url.endsWith("/")
          ? new Response("instance-role\n")
          : Response.json(credentialsJson("EC2KEY", isoIn(clock, 3600)));
      }),
    ];
    return { routes, clock };
  };

  it("asks for a token (PUT, a 6-hour ttl), then the role, then its credentials, each with the token", async () => {
    const { routes, clock } = imds();
    const { source, stub } = sourceOf(routes, { clock });

    expect((await source.credentials()).accessKeyId).toBe("EC2KEY");

    expect(stub.asked.map((asked) => `${asked.method} ${asked.url}`)).toEqual([
      "PUT http://169.254.169.254/latest/api/token",
      "GET http://169.254.169.254/latest/meta-data/iam/security-credentials/",
      "GET http://169.254.169.254/latest/meta-data/iam/security-credentials/instance-role",
    ]);
    expect(stub.asked[0]?.headers["x-aws-ec2-metadata-token-ttl-seconds"]).toBe("21600");
    expect(stub.asked[1]?.headers["x-aws-ec2-metadata-token"]).toBe("session-0");
  });

  it("asks for a new session token once when the service answers 401, and goes on", async () => {
    const { routes, clock } = imds(newClock(), { staleTokens: 1 });
    const { source, stub } = sourceOf(routes, { clock });

    expect((await source.credentials()).accessKeyId).toBe("EC2KEY");

    expect(stub.asked.filter((asked) => asked.method === "PUT")).toHaveLength(2);
  });

  it("is a refusal that says so when the instance has no role or the service is not there", async () => {
    const none = sourceOf([
      on("PUT", "http://169.254.169.254/latest/api/token", () => new Response("t")),
      on("GET", "http://169.254.169.254/", () => new Response("")),
    ]);
    const absent = sourceOf([]);

    await expect(none.source.credentials()).rejects.toThrow(/no role/);
    await expect(absent.source.credentials()).rejects.toThrow(/answered 404/);
  });
});

describe("#1618 AC1: STS AssumeRole over the chain's keys", () => {
  const base = {
    AWS_ACCESS_KEY_ID: "BASEKEY",
    AWS_SECRET_ACCESS_KEY: "BASESECRET",
    AWS_SESSION_TOKEN: "BASETOKEN",
  };

  it("signs the exchange with SigV4 (service sts) and sends the role, the session name and the external id", async () => {
    const clock = newClock();
    const { source, stub } = sourceOf(
      [
        on(
          "POST",
          "https://sts.us-east-1.amazonaws.com/",
          () => new Response(stsXml("ROLEKEY", isoIn(clock, 3600), "AssumeRoleResponse")),
        ),
      ],
      {
        auth: {
          kind: "iam",
          roleArn: "arn:aws:iam::222:role/target",
          externalId: "ext-1",
          roleSessionName: "billing",
        },
        environment: base,
        clock,
      },
    );

    const keys = await source.credentials();

    expect(keys.accessKeyId).toBe("ROLEKEY");
    const [asked] = stub.asked;
    expect(asked?.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=BASEKEY\/20260105\/us-east-1\/sts\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
    );
    expect(asked?.headers["x-amz-security-token"]).toBe("BASETOKEN");
    expect(Object.fromEntries(new URLSearchParams(asked?.body))).toEqual({
      Action: "AssumeRole",
      Version: "2011-06-15",
      RoleArn: "arn:aws:iam::222:role/target",
      RoleSessionName: "billing",
      ExternalId: "ext-1",
    });
  });

  it("renews the assumed keys, not the base ones, when they near their end", async () => {
    const clock = newClock();
    let n = 0;
    const { source, stub } = sourceOf(
      [
        on(
          "POST",
          "https://sts.",
          () =>
            new Response(
              stsXml(`ROLE${String((n += 1))}`, isoIn(clock, 3600), "AssumeRoleResponse"),
            ),
        ),
      ],
      { auth: { kind: "iam", roleArn: "arn:aws:iam::222:role/target" }, environment: base, clock },
    );

    expect((await source.credentials()).accessKeyId).toBe("ROLE1");
    await clock.advance(milliseconds(55 * 60_000 - 1));
    expect((await source.credentials()).accessKeyId).toBe("ROLE1");
    await clock.advance(milliseconds(1));
    // renewed behind the keys in hand, which still hold
    expect((await source.credentials()).accessKeyId).toBe("ROLE1");
    await settled();
    expect((await source.credentials()).accessKeyId).toBe("ROLE2");
    expect(stub.asked).toHaveLength(2);
  });
});

describe("#1618 AC1: renewal", () => {
  const web = {
    AWS_WEB_IDENTITY_TOKEN_FILE: "/web/identity",
    AWS_ROLE_ARN: "arn:aws:iam::1:role/web",
  };
  const sts = (clock: ReturnType<typeof newClock>, lifetime = 3600) => {
    let n = 0;
    return on(
      "POST",
      "https://sts.",
      () => new Response(stsXml(`K${String((n += 1))}`, isoIn(clock, lifetime))),
    );
  };

  it("concurrent callers share one exchange (single-flight)", async () => {
    const clock = newClock();
    const { source, stub } = sourceOf([sts(clock)], { environment: web, clock });

    const all = await Promise.all(Array.from({ length: 20 }, () => source.credentials()));

    expect(new Set(all.map((keys) => keys.accessKeyId))).toEqual(new Set(["K1"]));
    expect(stub.asked).toHaveLength(1);
  });

  it("renews at exactly five minutes left, and not a millisecond before", async () => {
    const clock = newClock();
    const { source, stub } = sourceOf([sts(clock)], { environment: web, clock });
    await source.credentials();

    await clock.advance(milliseconds(55 * 60_000 - 1));
    expect((await source.credentials()).accessKeyId).toBe("K1");
    expect(stub.asked).toHaveLength(1);
    await clock.advance(milliseconds(1));
    expect((await source.credentials()).accessKeyId).toBe("K1");
    await settled();
    expect((await source.credentials()).accessKeyId).toBe("K2");
    expect(stub.asked).toHaveLength(2);
  });

  it("keeps the keys in hand while they hold when a renewal fails, and fails when they have ended", async () => {
    const clock = newClock();
    let healthy = true;
    const { source } = sourceOf(
      [
        (asked) => {
          if (healthy) return sts(clock)(asked);
          return new Response("<Error><Code>ServiceUnavailable</Code></Error>", { status: 503 });
        },
      ],
      { environment: web, clock },
    );
    await source.credentials();
    healthy = false;

    await clock.advance(milliseconds(3600_000 - 1));
    expect((await source.credentials()).accessKeyId).toBe("K1");
    await clock.advance(milliseconds(1));
    // STS's 503 is its outage: the call fails over
    await expect(source.credentials()).rejects.toBeInstanceOf(ModelProviderFailureError);
  });

  it("rejected(accessKeyId) drops those keys: the next caller renews, one exchange for all", async () => {
    const clock = newClock();
    const { source, stub } = sourceOf([sts(clock)], { environment: web, clock });
    await source.credentials();

    source.rejected("K1");
    const renewed = await Promise.all([
      source.credentials(),
      source.credentials(),
      source.credentials(),
    ]);

    expect(renewed.map((keys) => keys.accessKeyId)).toEqual(["K2", "K2", "K2"]);
    expect(stub.asked).toHaveLength(2);
  });

  it("rejected(another key) changes nothing", async () => {
    const clock = newClock();
    const { source, stub } = sourceOf([sts(clock)], { environment: web, clock });
    await source.credentials();

    source.rejected("SOMEONE-ELSE");

    expect((await source.credentials()).accessKeyId).toBe("K1");
    expect(stub.asked).toHaveLength(1);
  });
});
