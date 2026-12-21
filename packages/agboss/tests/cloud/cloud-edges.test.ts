/**
 * #1618 AC1, AC2 and AC5: the edges of the cloud auth foundation, one by one — which source of keys a
 * half-set environment reaches, what a refused or malformed answer is called, which keys a refusal drops,
 * the headers a signature never covers, the frames a decoder refuses. Nothing here leaves the process: every
 * answer is a scripted fetch, every file a temporary one.
 */
import { ModelProviderFailureError } from "../../src/models/transport/failure-error.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { AwsAuth, AzureAuth, GcpAuth } from "../../src/cloud/auth-descriptors.js";
import { AwsCredentialSource, type ResolvedAwsAuth } from "../../src/cloud/aws-credentials.js";
import {
  AwsEventStreamDecoder,
  AwsEventStreamError,
  MAX_FRAME_BYTES,
} from "../../src/cloud/aws-event-stream.js";
import { canonicalPathOf, canonicalQueryOf } from "../../src/cloud/aws-sigv4-canonical.js";
import { signAwsRequest } from "../../src/cloud/aws-sigv4.js";
import { credentialsOfStsXml, tagOf } from "../../src/cloud/aws-sts-xml.js";
import { EntraTokenSource, type ResolvedEntra } from "../../src/cloud/azure-entra-auth.js";
import { firstLineOf } from "../../src/cloud/first-line.js";
import { GcpTokenSource } from "../../src/cloud/gcp-auth.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { AwsSignalScanner } from "../../src/models/calls/aws-event-stream-signals.js";
import { encodeAwsFrame } from "./aws-event-stream-encoder.js";
import type { Clock } from "../../src/infrastructure/clock.js";
import { secret } from "../../src/environments/index.js";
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

const POD = "http://169.254.170.23/v1/credentials";
const IMDS = "http://169.254.169.254";
const ROLES = `${IMDS}/latest/meta-data/iam/security-credentials/`;
const MINUTE = 60_000;

/** A failure, awaited. */
const failureOf = async (run: () => Promise<unknown>): Promise<Error> =>
  (await run().then(
    () => new Error("it did not fail"),
    (error: unknown) => error,
  )) as Error;

function awsOf(
  routes: readonly Route[],
  environment: NodeJS.ProcessEnv,
  auth: ResolvedAwsAuth = { kind: "iam" },
  readFile?: (path: string) => Promise<string>,
) {
  const clock = newClock();
  const stub = routed(...routes);
  const source = new AwsCredentialSource({
    auth,
    region: "us-east-1",
    environment,
    fetch: stub.fetch,
    clock,
    ...(readFile === undefined ? {} : { readFile }),
  });
  return { source, clock, stub };
}

/** A Pod Identity agent that answers keys `AK<n>` (n counts its answers), living `seconds`; no expiry when `seconds` is undefined. */
const podAnswering = (clock: Clock | undefined, seconds = 0): Route => {
  let count = 0;
  return on("GET", POD, () => {
    count += 1;
    const expiry = clock === undefined ? "" : isoIn(clock, seconds);
    return Response.json(credentialsJson(`AK${String(count)}`, expiry));
  });
};

describe("#1618 AC1: which source a half-set environment reaches", () => {
  it.each([
    [{ AWS_ACCESS_KEY_ID: "K" }],
    [{ AWS_SECRET_ACCESS_KEY: "S" }],
    [{ AWS_ACCESS_KEY_ID: "", AWS_SECRET_ACCESS_KEY: "S" }],
    [{ AWS_ACCESS_KEY_ID: "K", AWS_SECRET_ACCESS_KEY: "" }],
  ])(
    "half a key pair (%j) fails closed, naming the variables: never a fall through to a metadata service",
    async (keys) => {
      const { source, stub } = awsOf([podAnswering(undefined)], {
        ...keys,
        AWS_CONTAINER_CREDENTIALS_FULL_URI: POD,
      });

      const failure = await failureOf(() => source.credentials());

      expect(failure).toBeInstanceOf(ConfigError.ModelProvider);
      expect(failure.message).toBe(
        "AWS credentials: AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are set one without the other",
      );
      expect(stub.asked).toHaveLength(0);
    },
  );

  it("a web identity token file with no role fails closed, naming the variables: never a fall through", async () => {
    const { source, stub } = awsOf([], { AWS_WEB_IDENTITY_TOKEN_FILE: "/web/identity" });

    const failure = await failureOf(() => source.credentials());

    expect(failure).toBeInstanceOf(ConfigError.ModelProvider);
    expect(failure.message).toBe(
      "AWS credentials: AWS_WEB_IDENTITY_TOKEN_FILE is set without AWS_ROLE_ARN",
    );
    expect(stub.asked).toHaveLength(0);
  });

  it("IRSA reads the token file from the disk when no reader is given, trimmed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "irsa-"));
    const file = join(dir, "token");
    writeFileSync(file, "  jwt-on-disk\n");
    const { source, stub } = awsOf(
      [on("POST", "https://sts.us-east-1.amazonaws.com/", () => new Response(stsXml("W", "")))],
      { AWS_WEB_IDENTITY_TOKEN_FILE: file, AWS_ROLE_ARN: "arn:aws:iam::1:role/r" },
    );

    const failure = await failureOf(() => source.credentials());

    // the answer has no usable Expiration; what matters is the request it took
    expect(failure).toBeInstanceOf(ConfigError.ModelProvider);
    expect(new URLSearchParams(stub.asked[0]?.body).get("WebIdentityToken")).toBe("jwt-on-disk");
  });
});

describe("#1618 AC1: keys with no expiry, and the keys a refusal drops", () => {
  it("keys the agent gives with no Expiration live for ever: asked once", async () => {
    const { source, stub, clock } = awsOf([podAnswering(undefined)], {
      AWS_CONTAINER_CREDENTIALS_FULL_URI: POD,
    });

    await source.credentials();
    await clock.advance(milliseconds(24 * 60 * MINUTE));
    await source.credentials();

    expect(stub.asked).toHaveLength(1);
  });

  it("a refusal of other keys drops nothing; a refusal of the keys in hand renews them", async () => {
    const clock = newClock();
    const stub = routed(podAnswering(clock, 3600));
    const source = new AwsCredentialSource({
      auth: { kind: "iam" },
      region: "us-east-1",
      environment: { AWS_CONTAINER_CREDENTIALS_FULL_URI: POD },
      fetch: stub.fetch,
      clock,
    });

    expect((await source.credentials()).accessKeyId).toBe("AK1");
    source.rejected("SOMEONE-ELSE");
    expect((await source.credentials()).accessKeyId).toBe("AK1");
    source.rejected("AK1");
    expect((await source.credentials()).accessKeyId).toBe("AK2");
    expect(stub.asked).toHaveLength(2);
  });

  it("with a role assumed, a refusal of the base keys renews them at the next AssumeRole", async () => {
    const clock = newClock();
    let assumed = 0;
    const stub = routed(
      podAnswering(clock, 3600),
      on("POST", "https://sts.us-east-1.amazonaws.com/", () => {
        assumed += 1;
        return new Response(
          stsXml(`ROLE${String(assumed)}`, isoIn(clock, 3600), "AssumeRoleResponse"),
        );
      }),
    );
    const source = new AwsCredentialSource({
      auth: { kind: "iam", roleArn: "arn:aws:iam::1:role/r" },
      region: "us-east-1",
      environment: { AWS_CONTAINER_CREDENTIALS_FULL_URI: POD },
      fetch: stub.fetch,
      clock,
    });

    expect((await source.credentials()).accessKeyId).toBe("ROLE1");
    source.rejected("AK1");
    // the role's keys are still in hand: no one asks the agent again yet
    expect((await source.credentials()).accessKeyId).toBe("ROLE1");
    source.rejected("ROLE1");
    expect((await source.credentials()).accessKeyId).toBe("ROLE2");

    const pod = stub.asked.filter((asked) => asked.url === POD);
    expect(pod).toHaveLength(2);
  });

  it("AssumeRole is a signed form POST of the base keys, exactly as SigV4 signs it", async () => {
    const clock = newClock();
    const stub = routed(
      on("POST", "https://sts.us-east-1.amazonaws.com/", () => Response.json({}, { status: 500 })),
    );
    const source = new AwsCredentialSource({
      auth: { kind: "iam", roleArn: "arn:aws:iam::1:role/r", roleSessionName: "s" },
      region: "us-east-1",
      environment: { AWS_ACCESS_KEY_ID: "BASE", AWS_SECRET_ACCESS_KEY: "BASESECRET" },
      fetch: stub.fetch,
      clock,
    });

    await failureOf(() => source.credentials());
    const asked = stub.asked[0];
    const expected = signAwsRequest(
      {
        method: "POST",
        host: "sts.us-east-1.amazonaws.com",
        path: "/",
        headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
        body: asked?.body ?? "",
        service: "sts",
        region: "us-east-1",
        now: clock.now(),
      },
      { accessKeyId: "BASE", secretAccessKey: "BASESECRET" },
    );

    expect(asked?.method).toBe("POST");
    expect(asked?.headers["content-type"]).toBe("application/x-www-form-urlencoded; charset=utf-8");
    expect(asked?.headers.authorization).toBe(expected.authorization);
  });
});

describe("#1618 AC1: the metadata services' refusals", () => {
  it("the ECS and Pod Identity calls carry no authorization header when there is no token", async () => {
    const ecs = awsOf(
      [on("GET", "http://169.254.170.2/", () => Response.json(credentialsJson("E", "")))],
      {
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/creds",
      },
    );
    const pod = awsOf([podAnswering(undefined)], { AWS_CONTAINER_CREDENTIALS_FULL_URI: POD });

    await ecs.source.credentials();
    await pod.source.credentials();

    expect(ecs.stub.asked[0]?.url).toBe("http://169.254.170.2/creds");
    expect(ecs.stub.asked[0]?.headers).not.toHaveProperty("authorization");
    expect(pod.stub.asked[0]?.headers).not.toHaveProperty("authorization");
  });

  it("an answer with no Token has no session token at all", async () => {
    const { source } = awsOf(
      [
        on("GET", POD, () =>
          Response.json({ AccessKeyId: "K", SecretAccessKey: "S", Expiration: "" }),
        ),
      ],
      { AWS_CONTAINER_CREDENTIALS_FULL_URI: POD },
    );

    const keys = await source.credentials();

    expect(keys).toStrictEqual({ accessKeyId: "K", secretAccessKey: "S" });
  });

  it("an IMDSv2 token refused is a ConfigError naming the status, and no read is made with it", async () => {
    const { source, stub } = awsOf(
      [on("PUT", `${IMDS}/latest/api/token`, () => new Response("denied", { status: 403 }))],
      {},
    );

    const failure = await failureOf(() => source.credentials());

    expect(failure).toBeInstanceOf(ConfigError.ModelProvider);
    expect(failure.message).toBe("AWS credentials: the instance metadata service answered 403");
    expect(stub.asked).toHaveLength(1);
  });

  it("a role list refused says so; a role's keys refused name the service; the role is the first line, trimmed", async () => {
    const listing = (answer: () => Response) =>
      awsOf(
        [
          on("PUT", `${IMDS}/latest/api/token`, () => new Response("tok")),
          on("GET", ROLES, (asked) =>
            asked.url === ROLES ? answer() : new Response("gone", { status: 500 }),
          ),
        ],
        {},
      );

    const noList = await failureOf(() =>
      listing(() => new Response("x", { status: 404 })).source.credentials(),
    );
    const listed = listing(() => new Response("web-role\r\nother-role\n"));
    const noKeys = await failureOf(() => listed.source.credentials());

    expect(noList).toBeInstanceOf(ConfigError.ModelProvider);
    expect(noList.message).toBe(
      "AWS credentials: the instance metadata service listed no role (404)",
    );
    // the service's 500 is its outage, named by its cause
    expect(noKeys).toBeInstanceOf(ModelProviderFailureError);
    expect((noKeys.cause as Error).message).toBe("the AWS metadata service answered 500");
    expect(listed.stub.asked.at(-1)?.url).toBe(`${ROLES}web-role`);
    expect(listed.stub.asked.at(-1)?.headers["x-aws-ec2-metadata-token"]).toBe("tok");
  });

  it("a single-line role list with no line break is the role whole", async () => {
    const { source, stub } = awsOf(
      [
        on("PUT", `${IMDS}/latest/api/token`, () => new Response("tok")),
        on("GET", ROLES, (asked) =>
          asked.url === ROLES ? new Response("role") : Response.json(credentialsJson("R", "")),
        ),
      ],
      {},
    );

    expect((await source.credentials()).accessKeyId).toBe("R");
    expect(stub.asked.at(-1)?.url).toBe(`${ROLES}role`);
  });
});

describe("#1618 AC1: the canonical request's edges", () => {
  it("an empty path is the root, for S3 and every other service", () => {
    expect(canonicalPathOf("", "sts")).toBe("/");
    expect(canonicalPathOf("", "s3")).toBe("/");
  });

  it("values of one name are sorted too, and a name sorts before a longer one it starts", () => {
    expect(canonicalQueryOf({ a: ["z", "b", "m"], ab: "1", A: "2" })).toBe("A=2&a=b&a=m&a=z&ab=1");
  });

  it.each([
    "cache-control",
    "connection",
    "expect",
    "from",
    "keep-alive",
    "max-forwards",
    "pragma",
    "referer",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "user-agent",
    "x-amzn-trace-id",
  ])("%s is never signed: it may change between the signer and the server", (name) => {
    const headers = signAwsRequest(
      {
        method: "GET",
        host: "example.amazonaws.com",
        path: "/",
        headers: { [name]: "v", "x-amz-meta": "kept" },
        service: "service",
        region: "us-east-1",
        now: new Date("2015-08-30T12:36:00Z"),
      },
      { accessKeyId: "AK", secretAccessKey: "S" },
    );

    expect(headers.authorization).toContain(
      "SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-meta,",
    );
  });
});

describe("#1618 AC1: STS answers", () => {
  it("a tag that is not there is none; one that is, its text with entities decoded", () => {
    expect(tagOf("<A>x</A>", "B")).toBeUndefined();
    expect(tagOf("<A></A>", "A")).toBe("");
    expect(tagOf("<A>a&amp;b&lt;&gt;&quot;&apos;</A>", "A")).toBe("a&b<>\"'");
  });

  it("an answer with no session token, or no Expiration, is refused by what it lacks", () => {
    const whole = stsXml("K", "2030-01-01T00:00:00Z");

    expect(() =>
      credentialsOfStsXml(whole.replace(/<SessionToken>.*<\/SessionToken>/, "")),
    ).toThrow("AWS credentials: the STS answer holds no credentials");
    expect(() => credentialsOfStsXml(whole.replace(/<Expiration>.*<\/Expiration>/, ""))).toThrow(
      "AWS credentials: the STS answer holds no usable Expiration",
    );
  });
});

/** A frame of raw header bytes and a payload, its checksums right. */
function rawFrame(headers: Uint8Array, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const total = 12 + headers.length + payload.length + 4;
  const prelude = Buffer.alloc(12);
  prelude.writeUInt32BE(total, 0);
  prelude.writeUInt32BE(headers.length, 4);
  prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8);
  const body = Buffer.concat([prelude, headers, payload]);
  const trailer = Buffer.alloc(4);
  trailer.writeUInt32BE(crc32(body), 0);
  return new Uint8Array(Buffer.concat([body, trailer]));
}

/** A prelude alone, its checksum right. */
function prelude(total: number, headers: number): Uint8Array {
  const bytes = Buffer.alloc(12);
  bytes.writeUInt32BE(total, 0);
  bytes.writeUInt32BE(headers, 4);
  bytes.writeUInt32BE(crc32(bytes.subarray(0, 8)), 8);
  return new Uint8Array(bytes);
}

/** `:message-type` = event, then `rest`. */
const eventHeaders = (...rest: readonly number[]): Uint8Array =>
  new Uint8Array([13, ...Buffer.from(":message-type"), 7, 0, 5, ...Buffer.from("event"), ...rest]);

describe("#1618 AC5: frames the decoder refuses, and the ones at its bounds", () => {
  const decode = (bytes: Uint8Array) => new AwsEventStreamDecoder().push(bytes);

  it("a broken frame is an AwsEventStreamError, by name", () => {
    const failure = (() => {
      try {
        decode(rawFrame(new Uint8Array([3, ...Buffer.from("abc")])));
        return undefined;
      } catch (error) {
        return error as Error;
      }
    })();

    expect(failure).toBeInstanceOf(AwsEventStreamError);
    expect(failure?.name).toBe("AwsEventStreamError");
    expect(failure?.message).toBe("a header's name is cut short");
  });

  it("a string header whose length field is cut, or whose value runs past the headers, is refused", () => {
    // the value's type and one byte of its two-byte length, then the headers end
    expect(() => decode(rawFrame(eventHeaders(1, ...Buffer.from("x"), 7, 0)))).toThrow(
      "a header's value is cut short",
    );
    // a length one past what is left
    expect(() => decode(rawFrame(eventHeaders(1, ...Buffer.from("x"), 7, 0, 3, 65, 66)))).toThrow(
      "a header's value is cut short",
    );
  });

  it("an empty string value that ends the headers exactly is read", () => {
    const [event] = decode(rawFrame(eventHeaders(1, ...Buffer.from("x"), 7, 0, 0)));

    expect(event?.headers).toEqual({ ":message-type": "event", x: "" });
  });

  it("a frame of a prelude and a trailer alone is of a length in bounds, and has no message type", () => {
    expect(() => decode(rawFrame(new Uint8Array(0)))).toThrow(
      "a frame has the message type undefined",
    );
  });

  it("a frame of the largest length is waited for, one byte longer is refused", () => {
    expect(decode(prelude(MAX_FRAME_BYTES, 0))).toEqual([]);
    expect(() => decode(prelude(MAX_FRAME_BYTES + 1, 0))).toThrow(
      `a frame's length ${String(MAX_FRAME_BYTES + 1)} is out of bounds`,
    );
  });

  it("headers longer than the frame leaves room for are refused at the prelude", () => {
    expect(() => decode(prelude(20, 5))).toThrow("a frame's headers are longer than the frame");
    expect(decode(prelude(20, 4))).toEqual([]);
  });
});

function entraOf(
  routes: readonly Route[],
  entra: ResolvedEntra,
  environment: NodeJS.ProcessEnv = {},
  readFile?: (path: string) => Promise<string>,
) {
  const clock = newClock();
  const stub = routed(...routes);
  const source = new EntraTokenSource({
    entra,
    environment,
    fetch: stub.fetch,
    clock,
    ...(readFile === undefined ? {} : { readFile }),
  });
  return { source, clock, stub };
}

const LOGIN = "https://login.microsoftonline.com/";
const AZURE_IMDS = "http://169.254.169.254/metadata/identity/oauth2/token";
const SP = { tenantId: "t", clientId: "c", clientSecret: "s" };

describe("#1618 AC2: Entra ID's edges", () => {
  it("an empty clientSecret is none: the token comes from the managed identity", async () => {
    const { source, stub } = entraOf(
      [on("GET", AZURE_IMDS, () => Response.json({ access_token: "mi", expires_in: 3600 }))],
      { clientSecret: "" },
    );

    expect(await source.token()).toBe("mi");
    expect(stub.asked[0]?.headers.metadata).toBe("true");
  });

  it.each([
    [
      { access_token: 5, expires_in: 3600 },
      "Entra ID: the token endpoint answered no access_token",
    ],
    [
      { access_token: "", expires_in: 3600 },
      "Entra ID: the token endpoint answered no access_token",
    ],
    [{ access_token: "t" }, "Entra ID: the token endpoint answered no usable expiry"],
  ])("an answer %j is refused: %s", async (body, message) => {
    const { source } = entraOf([on("POST", LOGIN, () => Response.json(body))], SP);

    const failure = await failureOf(() => source.token());

    expect(failure).toBeInstanceOf(ConfigError.ModelProvider);
    expect(failure.message).toBe(message);
  });

  it("expires_in that is not a positive number gives way to expires_on; an expiry now or past is refused", async () => {
    const at = (body: (nowSeconds: number) => Record<string, unknown>) => {
      const clock = newClock();
      const stub = routed(
        on("POST", LOGIN, () => Response.json(body(clock.now().getTime() / 1000))),
      );
      return {
        clock,
        source: new EntraTokenSource({ entra: SP, environment: {}, fetch: stub.fetch, clock }),
        stub,
      };
    };

    for (const expiresIn of [0, -5]) {
      const run = at((now) => ({
        access_token: "on",
        expires_in: expiresIn,
        expires_on: now + 3600,
      }));
      expect(await run.source.token(), String(expiresIn)).toBe("on");
      // it lives the hour expires_on says: asked once inside it
      await run.clock.advance(milliseconds(30 * MINUTE));
      await run.source.token();
      expect(run.stub.asked).toHaveLength(1);
    }
    for (const offset of [0, -10]) {
      const run = at((now) => ({ access_token: "on", expires_on: now + offset }));
      expect((await failureOf(() => run.source.token())).message).toBe(
        "Entra ID: the token endpoint answered no usable expiry",
      );
    }
  });

  it("a refusal names its OAuth2 code and the first line of its description, cut; else that there is no code", async () => {
    const refusal = async (answer: Response) =>
      (await failureOf(() => entraOf([on("POST", LOGIN, () => answer)], SP).source.token()))
        .message;

    expect(
      await refusal(
        Response.json(
          { error: "invalid_client", error_description: `AADSTS7000215: bad\n${"x".repeat(9)}` },
          { status: 401 },
        ),
      ),
    ).toBe("Entra ID: the token endpoint answered 401 (invalid_client: AADSTS7000215: bad)");
    expect(
      await refusal(
        Response.json({ error: "e", error_description: "y".repeat(300) }, { status: 400 }),
      ),
    ).toBe(`Entra ID: the token endpoint answered 400 (e: ${"y".repeat(200)})`);
    expect(await refusal(Response.json({ error: 5 }, { status: 400 }))).toBe(
      "Entra ID: the token endpoint answered 400 (no error code)",
    );
    expect(await refusal(new Response("<html>", { status: 400 }))).toBe(
      "Entra ID: the token endpoint answered 400 (no error code)",
    );
  });

  it("Workload Identity reads its token file from the disk when no reader is given, trimmed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "entra-"));
    const file = join(dir, "azure-token");
    writeFileSync(file, " federated-jwt\n");
    const { source, stub } = entraOf(
      [on("POST", LOGIN, () => Response.json({ access_token: "wi", expires_in: 3600 }))],
      {},
      { AZURE_FEDERATED_TOKEN_FILE: file, AZURE_TENANT_ID: "t", AZURE_CLIENT_ID: "c" },
    );

    expect(await source.token()).toBe("wi");
    expect(new URLSearchParams(stub.asked[0]?.body).get("client_assertion")).toBe("federated-jwt");
  });

  it("a managed identity's resource drops only a trailing /.default", async () => {
    const { source, stub } = entraOf(
      [on("GET", AZURE_IMDS, () => Response.json({ access_token: "mi", expires_in: 3600 }))],
      { scope: "https://res.example/.default/inner" },
    );

    await source.token();

    expect(new URL(stub.asked[0]?.url ?? "").searchParams.get("resource")).toBe(
      "https://res.example/.default/inner",
    );
  });

  it("an IDENTITY_ENDPOINT with no IDENTITY_HEADER is not hosted: the instance metadata service answers", async () => {
    const { source, stub } = entraOf(
      [on("GET", AZURE_IMDS, () => Response.json({ access_token: "mi", expires_in: 3600 }))],
      {},
      { IDENTITY_ENDPOINT: "http://127.0.0.1:4/msi/token" },
    );

    expect(await source.token()).toBe("mi");
    expect(stub.asked[0]?.url.startsWith(AZURE_IMDS)).toBe(true);
  });

  it("a hosted endpoint elsewhere is refused naming IDENTITY_ENDPOINT; a client id that is no identifier names clientId", async () => {
    const elsewhere = entraOf(
      [],
      {},
      {
        IDENTITY_ENDPOINT: "https://evil.example.com/token",
        IDENTITY_HEADER: "h",
      },
    );
    const badId = entraOf([], { clientId: "not an id" });

    expect((await failureOf(() => elsewhere.source.token())).message).toMatch(
      /^IDENTITY_ENDPOINT is not a azure-identity metadata address/,
    );
    expect(elsewhere.stub.asked).toHaveLength(0);
    expect((await failureOf(() => badId.source.token())).message).toBe(
      "Entra ID: clientId is missing or not an identifier",
    );
  });

  it("a managed identity refused is a ConfigError naming the status", async () => {
    const { source } = entraOf(
      [on("GET", AZURE_IMDS, () => Response.json({ error: "invalid_request" }, { status: 400 }))],
      {},
    );

    const failure = await failureOf(() => source.token());

    expect(failure).toBeInstanceOf(ConfigError.ModelProvider);
    expect(failure.message).toBe("Entra ID: the token endpoint answered 400 (invalid_request)");
  });
});

const GCP_METADATA = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts";

function gcpOf(answer: () => Response) {
  const clock = newClock();
  const stub = routed(on("GET", GCP_METADATA, answer));
  const source = new GcpTokenSource({
    auth: { kind: "workload-identity" },
    fetch: stub.fetch,
    clock,
  });
  return { source, clock, stub };
}

describe("#1618: Google's metadata token", () => {
  it("lives its expires_in seconds: asked once inside them, again past the five minutes before the end", async () => {
    let count = 0;
    const { source, clock, stub } = gcpOf(() => {
      count += 1;
      return Response.json({ access_token: `g${String(count)}`, expires_in: 900 });
    });

    expect(await source.token()).toBe("g1");
    await clock.advance(milliseconds(9 * MINUTE));
    expect(await source.token()).toBe("g1");
    expect(stub.asked).toHaveLength(1);
    await clock.advance(milliseconds(2 * MINUTE));
    expect(await source.token()).toBe("g1");
    for (let turn = 0; turn < 20; turn += 1) await nextTurn();
    expect(await source.token()).toBe("g2");
    expect(stub.asked).toHaveLength(2);
  });

  it("a refusal of another token drops nothing; of the token in hand, it is asked anew", async () => {
    let count = 0;
    const { source, stub } = gcpOf(() => {
      count += 1;
      return Response.json({ access_token: `g${String(count)}`, expires_in: 3600 });
    });

    await source.token();
    source.rejected("other");
    expect(await source.token()).toBe("g1");
    source.rejected("g1");
    expect(await source.token()).toBe("g2");
    expect(stub.asked).toHaveLength(2);
  });

  it.each([
    { expires_in: 3600 },
    { access_token: "", expires_in: 3600 },
    { access_token: 7, expires_in: 3600 },
    { access_token: "t", expires_in: 0 },
    { access_token: "t" },
  ])("an answer %j is refused as no usable token", async (body) => {
    const failure = await failureOf(() => gcpOf(() => Response.json(body)).source.token());

    expect(failure).toBeInstanceOf(ConfigError.ModelProvider);
    expect(failure.message).toBe("GCP credentials: the metadata server answered no usable token");
  });

  it("a service account's token is dropped by its own refusal", async () => {
    const { generateKeyPairSync } = await import("node:crypto");
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const key = JSON.stringify({
      type: "service_account",
      client_email: "sa@p.iam.gserviceaccount.com",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
    });
    let count = 0;
    const stub = routed(
      on("POST", "https://oauth2.googleapis.com/token", () => {
        count += 1;
        return Response.json({ access_token: `sa${String(count)}`, expires_in: 3600 });
      }),
    );
    const source = new GcpTokenSource({
      auth: { kind: "service-account", credentials: key },
      fetch: stub.fetch,
      clock: newClock(),
    });

    expect(await source.token()).toBe("sa1");
    source.rejected("sa1");
    expect(await source.token()).toBe("sa2");
  });
});

describe("#1618: the descriptors and a refusal's quoted text", () => {
  it("a descriptor holds only the options that were set: no key for an unset one", () => {
    expect(Object.keys(GcpAuth.workloadIdentity())).toEqual(["kind"]);
    expect(Object.keys(GcpAuth.serviceAccount(secret("K")))).toEqual(["kind", "credentials"]);
    expect(Object.keys(AwsAuth.iam({ roleArn: undefined }))).toEqual(["kind"]);
    expect(Object.keys(AzureAuth.entraId({ tenantId: "t", clientId: undefined }))).toEqual([
      "kind",
      "tenantId",
    ]);
  });

  it("the first line is up to the first line break, cut to the most asked", () => {
    expect(firstLineOf("one\ntwo", 10)).toBe("one");
    expect(firstLineOf("one", 10)).toBe("one");
    expect(firstLineOf("abcdef\nx", 3)).toBe("abc");
    expect(firstLineOf("", 3)).toBe("");
  });

  it("files a source cannot read fail its exchange", async () => {
    const { source } = awsOf(
      [],
      { AWS_WEB_IDENTITY_TOKEN_FILE: "/missing", AWS_ROLE_ARN: "arn:aws:iam::1:role/r" },
      { kind: "iam" },
      files({}),
    );

    expect((await failureOf(() => source.credentials())).message).toBe("no such file: /missing");
  });
});

describe("#1618 AC5: what a frame signals to the guard", () => {
  const signalsOf = (eventType: string, payload: string) =>
    new AwsSignalScanner().push(encodeAwsFrame({ eventType, payload }));

  it("a payload that is JSON but no object says nothing, whatever the event", () => {
    expect(signalsOf("contentBlockDelta", "null")).toEqual([]);
    expect(signalsOf("contentBlockStart", "null")).toEqual([]);
  });

  it("only a contentBlockDelta's delta is content: another event's is not", () => {
    expect(signalsOf("messageStart", JSON.stringify({ delta: { text: "x" } }))).toEqual([]);
    expect(signalsOf("contentBlockDelta", JSON.stringify({ delta: { text: "x" } }))).toEqual([
      { kind: "content" },
    ]);
  });
});
