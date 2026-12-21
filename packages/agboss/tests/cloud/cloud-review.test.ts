/**
 * #1618 security review: credential requests on a fetch of their own (no redirect, their own timeouts, a
 * failure that quotes nothing it was sent), every secret bound for a header checked when it is read, the
 * binary decoder's copies bounded, token files that are regular files of a bounded size, the canonical request
 * of a refused signature kept out of an STS refusal, and the edges of SigV4's canonical headers.
 */
import { ModelFailure } from "../../src/models/model-failure.js";
import { ModelProviderFailureError } from "../../src/models/transport/failure-error.js";
import { mkdtempSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AwsAuth, AzureAuth, GcpAuth } from "../../src/cloud/auth-descriptors.js";
import {
  AwsCredentialSource,
  type AwsCredentialSourceOptions,
} from "../../src/cloud/aws-credentials.js";
import { awsErrorTextOf } from "../../src/cloud/aws-error-text.js";
import { AwsEventStreamDecoder } from "../../src/cloud/aws-event-stream.js";
import { presignAwsUrl, signAwsRequest } from "../../src/cloud/aws-sigv4.js";
import { credentialsOfStsXml, refusalOfStsXml } from "../../src/cloud/aws-sts-xml.js";
import { EntraTokenSource } from "../../src/cloud/azure-entra-auth.js";
import {
  credentialFetchOf,
  DEFAULT_EXCHANGE_TIMEOUT,
  DEFAULT_METADATA_TIMEOUT,
  headerValueOf,
} from "../../src/cloud/credential-fetch.js";
import { GcpTokenSource } from "../../src/cloud/gcp-auth.js";
import { MOST_TOKEN_FILE_BYTES, readTokenFile } from "../../src/cloud/token-file.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { milliseconds } from "../models/time.js";
import { runProcess } from "../helpers/process.js";
import { encodeAwsFrame } from "./aws-event-stream-encoder.js";
import {
  credentialsJson,
  isoIn,
  newClock,
  on,
  routed,
  stsXml,
  type Route,
} from "./cloud.fixture.js";

const SECRET = "s3cr3t\nInjected: 1";
const POD = "http://169.254.170.23/v1/credentials";
const IMDS = "http://169.254.169.254";

/** What a failure says: an outage's by its cause, a refusal by itself. */
const reasonOf = (failure: Error): string =>
  failure.cause instanceof Error ? failure.cause.message : failure.message;

/** A failure, awaited. */
const failureOf = async (run: () => Promise<unknown>): Promise<Error> =>
  (await run().then(
    () => new Error("it did not fail"),
    (error: unknown) => error,
  )) as Error;

/** Every text an error carries, down its chain of causes: its message, its stack, its own fields. */
function textsOf(error: unknown): string {
  const texts: string[] = [];
  for (let at: unknown = error; at !== undefined && at !== null;) {
    texts.push(JSON.stringify(at));
    if (at instanceof Error) texts.push(at.name, at.message, at.stack ?? "");
    at = at instanceof Error ? at.cause : undefined;
  }
  return texts.join("\n");
}

/** A fetch that answers when its request is aborted, never before: a service that does not answer. */
const silent: typeof fetch = (_input, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      reject(new Error("aborted"));
    });
  });

function awsOf(
  routes: readonly Route[],
  environment: NodeJS.ProcessEnv,
  options: Partial<AwsCredentialSourceOptions> = {},
) {
  const clock = newClock();
  const stub = routed(...routes);
  const source = new AwsCredentialSource({
    auth: { kind: "iam" },
    region: "us-east-1",
    environment,
    fetch: stub.fetch,
    clock,
    ...options,
  });
  return { source, clock, stub };
}

describe("#1618 review: a credential request's own fetch", () => {
  it("follows no redirect, and waits no longer than its timeout, on the runtime clock", async () => {
    const clock = new VirtualClock();
    let seen: RequestInit | undefined;
    const send = credentialFetchOf(
      (input, init) => {
        seen = init;
        return silent(input, init);
      },
      clock,
      seconds(2),
      "the test service",
    );

    const asked = send("http://169.254.169.254/x").catch((error: unknown) => error);
    await clock.advance(milliseconds(1999));
    expect(seen?.redirect).toBe("error");
    expect(seen?.signal?.aborted).toBe(false);
    await clock.advance(milliseconds(1));
    const failure = (await asked) as Error;

    expect(failure).toBeInstanceOf(ModelProviderFailureError);
    expect(failure).toMatchObject({ failure: ModelFailure.Timeout });
    expect(reasonOf(failure)).toBe("the test service did not answer within 2000 ms");
  });

  it("reads the whole body within its time, and keeps the status and the headers", async () => {
    const send = credentialFetchOf(
      () =>
        Promise.resolve(
          new Response("body", { status: 403, headers: { "x-amzn-errortype": "AccessDenied" } }),
        ),
      new VirtualClock(),
      seconds(1),
      "x",
    );
    const empty = credentialFetchOf(
      () => Promise.resolve(new Response(null, { status: 204 })),
      new VirtualClock(),
      seconds(1),
      "x",
    );

    const answer = await send("http://a.test/");
    expect(answer.status).toBe(403);
    expect(answer.headers.get("x-amzn-errortype")).toBe("AccessDenied");
    expect(await answer.text()).toBe("body");
    expect((await empty("http://a.test/")).status).toBe(204);
  });

  it("a request the platform refuses (a header value it will not carry) fails naming the service, quoting nothing, with no cause", async () => {
    const send = credentialFetchOf(
      () =>
        Promise.reject(new TypeError(`Headers.append: "${SECRET}" is an invalid header value.`)),
      new VirtualClock(),
      seconds(1),
      "the test service",
    );

    const failure = await failureOf(() => send("http://a.test/"));

    expect(failure).toMatchObject({ failure: ModelFailure.NetworkError });
    expect(reasonOf(failure)).toBe("the test service could not be reached");
    // the platform's error, which quotes the value, is no cause of it
    expect((failure.cause as Error).cause).toBeUndefined();
    expect(textsOf(failure)).not.toContain("s3cr3t");
  });

  it("the defaults: a second for a metadata service, ten for an exchange", () => {
    expect(DEFAULT_METADATA_TIMEOUT).toBe(1_000);
    expect(DEFAULT_EXCHANGE_TIMEOUT).toBe(10_000);
  });

  it("IMDS that does not answer fails AwsAuth.iam() after its metadataTimeout; the default is a second", async () => {
    const quick = awsOf([], {}, { fetch: silent });
    const patient = awsOf(
      [],
      {},
      {
        fetch: silent,
        auth: { kind: "iam", metadataTimeout: seconds(3) },
      },
    );

    const quickFailure = quick.source.credentials().catch((error: unknown) => error);
    const patientFailure = patient.source.credentials().catch((error: unknown) => error);
    await quick.clock.advance(milliseconds(1000));
    await patient.clock.advance(milliseconds(1000));
    expect(reasonOf((await quickFailure) as Error)).toBe(
      "the AWS metadata service did not answer within 1000 ms",
    );
    let settledEarly = false;
    void patientFailure.then(() => (settledEarly = true));
    await patient.clock.advance(milliseconds(1000));
    expect(settledEarly).toBe(false);
    await patient.clock.advance(milliseconds(1000));
    expect(reasonOf((await patientFailure) as Error)).toBe(
      "the AWS metadata service did not answer within 3000 ms",
    );
  });

  it("every metadata and STS request follows no redirect", async () => {
    const pod = awsOf([on("GET", POD, () => Response.json(credentialsJson("P", "")))], {
      AWS_CONTAINER_CREDENTIALS_FULL_URI: POD,
    });
    const clock = newClock();
    const sts = awsOf(
      [
        on(
          "POST",
          "https://sts.",
          () => new Response(stsXml("R", isoIn(clock, 3600), "AssumeRoleResponse")),
        ),
      ],
      { AWS_ACCESS_KEY_ID: "K", AWS_SECRET_ACCESS_KEY: "S" },
      { auth: { kind: "iam", roleArn: "arn:aws:iam::1:role/r" }, clock },
    );

    await pod.source.credentials();
    await sts.source.credentials();

    expect(pod.stub.asked.map((asked) => asked.redirect)).toEqual(["error"]);
    expect(sts.stub.asked.map((asked) => asked.redirect)).toEqual(["error"]);
  });

  it("a slow STS in the renewal window delays no call: the keys in hand are served at once", async () => {
    const clock = newClock();
    let calls = 0;
    const stub = routed();
    const source = new AwsCredentialSource({
      auth: { kind: "iam", roleArn: "arn:aws:iam::1:role/r" },
      region: "us-east-1",
      environment: { AWS_ACCESS_KEY_ID: "K", AWS_SECRET_ACCESS_KEY: "S" },
      clock,
      fetch: (input, init) => {
        calls += 1;
        return calls === 1
          ? stub
              .fetch(input, init)
              .then(() => new Response(stsXml("R1", isoIn(clock, 3600), "AssumeRoleResponse")))
          : silent(input, init);
      },
    });
    await source.credentials();
    await clock.advance(milliseconds(56 * 60_000));

    const served = await source.credentials();

    expect(served.accessKeyId).toBe("R1");
    expect(calls).toBe(2);
  });

  it("the timeouts are settings of the descriptors, kept as given", () => {
    expect(AwsAuth.iam({ metadataTimeout: seconds(2), exchangeTimeout: seconds(20) })).toEqual({
      kind: "iam",
      metadataTimeout: 2_000,
      exchangeTimeout: 20_000,
    });
    expect(AzureAuth.entraId({ metadataTimeout: seconds(3) })).toEqual({
      kind: "entra-id",
      metadataTimeout: 3_000,
    });
    expect(GcpAuth.workloadIdentity({ metadataTimeout: seconds(4) })).toEqual({
      kind: "workload-identity",
      metadataTimeout: 4_000,
    });
    expect(
      Object.keys(GcpAuth.serviceAccount("k" as never, { exchangeTimeout: seconds(5) })),
    ).toEqual(["kind", "credentials", "exchangeTimeout"]);
  });
});

describe("#1618 review: a secret bound for a header is checked when it is read", () => {
  it("a header value is printable ASCII, else refused by its setting alone", () => {
    expect(headerValueOf("abc ~", "S")).toBe("abc ~");
    expect(() => headerValueOf(undefined, "S")).toThrow(
      "S holds a character a header cannot carry",
    );
    for (const bad of [SECRET, "", "é", "a\tb", "a\u007fb"])
      expect(() => headerValueOf(bad, "THE_SETTING"), JSON.stringify(bad)).toThrow(
        "THE_SETTING holds a character a header cannot carry (only printable ASCII)",
      );
  });

  it.each([
    [{ AWS_ACCESS_KEY_ID: SECRET, AWS_SECRET_ACCESS_KEY: "S" }, "AWS_ACCESS_KEY_ID"],
    [
      { AWS_ACCESS_KEY_ID: "K", AWS_SECRET_ACCESS_KEY: "S", AWS_SESSION_TOKEN: SECRET },
      "AWS_SESSION_TOKEN",
    ],
  ])(
    "the environment's keys %j: refused naming %s, the value nowhere",
    async (environment, setting) => {
      const { source } = awsOf([], environment);

      const failure = await failureOf(() => source.credentials());

      expect(failure.message).toBe(
        `${setting} holds a character a header cannot carry (only printable ASCII)`,
      );
      expect(textsOf(failure)).not.toContain("s3cr3t");
    },
  );

  it("AwsAuth.credentials' keys are refused when the source is made", () => {
    const make = (keys: { accessKeyId: string; sessionToken?: string }) => () =>
      new AwsCredentialSource({
        auth: { kind: "credentials", keys: { secretAccessKey: "S", ...keys } },
        region: "us-east-1",
        environment: {},
        fetch: silent,
      });

    expect(make({ accessKeyId: SECRET })).toThrow(/^AwsAuth.credentials accessKeyId holds/);
    expect(make({ accessKeyId: "K", sessionToken: SECRET })).toThrow(
      /^AwsAuth.credentials sessionToken holds/,
    );
    expect(make({ accessKeyId: "K", sessionToken: "T" })).not.toThrow();
  });

  it("the container token is trimmed; one a header cannot carry is refused naming its variable", async () => {
    const good = awsOf([on("GET", POD, () => Response.json(credentialsJson("P", "")))], {
      AWS_CONTAINER_CREDENTIALS_FULL_URI: POD,
      AWS_CONTAINER_AUTHORIZATION_TOKEN: "  bearer-token \n",
    });
    const bad = awsOf([], {
      AWS_CONTAINER_CREDENTIALS_FULL_URI: POD,
      AWS_CONTAINER_AUTHORIZATION_TOKEN: SECRET,
    });
    const badFile = awsOf(
      [],
      {
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/c",
        AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: "/token",
      },
      { readFile: () => Promise.resolve(SECRET) },
    );

    await good.source.credentials();
    const failure = await failureOf(() => bad.source.credentials());
    const fileFailure = await failureOf(() => badFile.source.credentials());

    expect(good.stub.asked[0]?.headers.authorization).toBe("bearer-token");
    expect(failure.message).toMatch(/^AWS_CONTAINER_AUTHORIZATION_TOKEN holds/);
    expect(fileFailure.message).toMatch(/^AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE holds/);
    expect(textsOf(failure) + textsOf(fileFailure)).not.toContain("s3cr3t");
  });

  it("keys and tokens a service answers are checked too: the metadata JSON, IMDSv2's token, STS's keys", async () => {
    const json = awsOf([on("GET", POD, () => Response.json(credentialsJson("P", "", SECRET)))], {
      AWS_CONTAINER_CREDENTIALS_FULL_URI: POD,
    });
    const imds = awsOf([on("PUT", `${IMDS}/latest/api/token`, () => new Response(SECRET))], {});
    const sts = awsOf(
      [
        on(
          "POST",
          "https://sts.",
          () =>
            new Response(
              stsXml("R", "2030-01-01T00:00:00Z", "AssumeRoleResponse").replace(
                /<SessionToken>.*<\/SessionToken>/,
                `<SessionToken>${SECRET}</SessionToken>`,
              ),
            ),
        ),
      ],
      { AWS_ACCESS_KEY_ID: "K", AWS_SECRET_ACCESS_KEY: "S" },
      { auth: { kind: "iam", roleArn: "arn:aws:iam::1:role/r" } },
    );

    const failures = await Promise.all(
      [json, imds, sts].map(({ source }) => failureOf(() => source.credentials())),
    );

    expect(failures.map((failure) => failure.message)).toEqual([
      "the metadata service's Token holds a character a header cannot carry (only printable ASCII)",
      "the IMDSv2 session token holds a character a header cannot carry (only printable ASCII)",
      "the STS answer's SessionToken holds a character a header cannot carry (only printable ASCII)",
    ]);
    expect(failures.map(textsOf).join("\n")).not.toContain("s3cr3t");
  });

  it("Azure's IDENTITY_HEADER and an access_token are refused by name", async () => {
    const hosted = new EntraTokenSource({
      entra: {},
      environment: { IDENTITY_ENDPOINT: "http://127.0.0.1:4/msi", IDENTITY_HEADER: SECRET },
      fetch: silent,
      clock: newClock(),
    });
    const answered = new EntraTokenSource({
      entra: { tenantId: "t", clientId: "c", clientSecret: "x" },
      environment: {},
      fetch: () => Promise.resolve(Response.json({ access_token: SECRET, expires_in: 3600 })),
      clock: newClock(),
    });
    const google = new GcpTokenSource({
      auth: { kind: "workload-identity" },
      fetch: () => Promise.resolve(Response.json({ access_token: SECRET, expires_in: 3600 })),
      clock: newClock(),
    });

    const failures = [
      await failureOf(() => hosted.token()),
      await failureOf(() => answered.token()),
      await failureOf(() => google.token()),
    ];

    expect(failures.map((failure) => failure.message)).toEqual([
      "IDENTITY_HEADER holds a character a header cannot carry (only printable ASCII)",
      "the token endpoint's access_token holds a character a header cannot carry (only printable ASCII)",
      "the metadata server's access_token holds a character a header cannot carry (only printable ASCII)",
    ]);
    expect(failures.map(textsOf).join("\n")).not.toContain("s3cr3t");
  });
});

describe("#1618 review: an STS refusal never quotes a canonical request", () => {
  it("is cut at the canonical string a refused signature goes on with, and at its first line", () => {
    const xml = `<ErrorResponse><Error><Code>SignatureDoesNotMatch</Code><Message>The request signature we calculated does not match.\n\nThe Canonical String for this request should have been\n'POST\n/\n\nhost:sts.amazonaws.com\nx-amz-security-token:TOKENVALUE'</Message></Error></ErrorResponse>`;

    const refusal = refusalOfStsXml(403, xml);

    expect(refusal.message).toBe(
      "AWS credentials: STS answered 403 (SignatureDoesNotMatch: The request signature we calculated does not match.)",
    );
    expect(textsOf(refusal)).not.toContain("TOKENVALUE");
    expect(refusalOfStsXml(400, "<Code>X</Code><Message>one\ntwo</Message>").message).toBe(
      "AWS credentials: STS answered 400 (X: one)",
    );
  });
});

describe("#1618 review: what an AWS error may say of itself", () => {
  it("keeps the text before a quoted canonical request on its line, and nothing when it starts with one", () => {
    expect(
      awsErrorTextOf("Bad sig.  The Canonical String for this request should have been TOKEN", 200),
    ).toBe("Bad sig.");
    expect(
      awsErrorTextOf("The Canonical String for this request should have been TOKEN", 200),
    ).toBe("");
    expect(awsErrorTextOf("plain text", 200)).toBe("plain text");
    expect(awsErrorTextOf("abcdef", 3)).toBe("abc");
  });
});

describe("#1618 review: token files", () => {
  /** A fresh folder for each test: a FIFO made by a run before is never in the way. */
  const folder = () => mkdtempSync(join(tmpdir(), "token-files-"));

  it("a regular file is read, through a symbolic link as Kubernetes projects it", async () => {
    const dir = folder();
    const file = join(dir, "real");
    writeFileSync(file, "jwt\n");
    symlinkSync(file, join(dir, "link"));

    expect(await readTokenFile(join(dir, "link"), "THE_FILE")).toBe("jwt\n");
  });

  it("a file read is closed: no descriptor is left open", async () => {
    const file = join(folder(), "token");
    writeFileSync(file, "jwt");
    const open = (): number => readdirSync("/dev/fd").length;
    const before = open();

    await readTokenFile(file, "THE_FILE");
    await readTokenFile(file, "THE_FILE");

    expect(open()).toBe(before);
  });

  it("a FIFO or a device is refused, never read; neither is a missing file", async () => {
    const dir = folder();
    const fifo = join(dir, "fifo");
    await runProcess("mkfifo", [fifo]);

    await expect(readTokenFile(fifo, "THE_FILE")).rejects.toThrow("THE_FILE names no regular file");
    await expect(readTokenFile("/dev/null", "THE_FILE")).rejects.toThrow(
      "THE_FILE names no regular file",
    );
    await expect(readTokenFile(join(dir, "missing"), "THE_FILE")).rejects.toThrow(
      "THE_FILE names no file that can be read",
    );
  });

  it("a file larger than the bound is refused; one of the bound is read", async () => {
    const dir = folder();
    const big = join(dir, "big");
    const most = join(dir, "most");
    writeFileSync(big, "x".repeat(MOST_TOKEN_FILE_BYTES + 1));
    writeFileSync(most, "y".repeat(MOST_TOKEN_FILE_BYTES));

    await expect(readTokenFile(big, "THE_FILE")).rejects.toThrow(
      `THE_FILE names a file of more than ${String(MOST_TOKEN_FILE_BYTES)} bytes`,
    );
    expect(await readTokenFile(most, "THE_FILE")).toHaveLength(MOST_TOKEN_FILE_BYTES);
    expect(MOST_TOKEN_FILE_BYTES).toBe(65_536);
  });

  it("IRSA's token file is read so: a FIFO there fails the chain, naming the variable", async () => {
    const dir = folder();
    const fifo = join(dir, "irsa-fifo");
    await runProcess("mkfifo", [fifo]);
    const { source, stub } = awsOf([], {
      AWS_WEB_IDENTITY_TOKEN_FILE: fifo,
      AWS_ROLE_ARN: "arn:aws:iam::1:role/r",
    });

    const failure = await failureOf(() => source.credentials());

    expect(failure.message).toBe("AWS_WEB_IDENTITY_TOKEN_FILE names no regular file");
    expect(stub.asked).toHaveLength(0);
  });
});

describe("#1618 review: the decoder's copies", () => {
  it("a 1 MiB frame that comes a byte at a time is copied once, not a byte at a time", () => {
    const payload = new Uint8Array(1024 * 1024).fill(7);
    const frame = encodeAwsFrame({ eventType: "contentBlockDelta", payload });
    const decoder = new AwsEventStreamDecoder();
    const join = Buffer.concat.bind(Buffer);
    const copied: number[] = [];
    // a third copy fails at once: a decoder that copies a byte at a time is caught in its first bytes, not timed
    const concat = vi
      .spyOn(Buffer, "concat")
      .mockImplementation((list: readonly Uint8Array[], length?: number) => {
        copied.push(length ?? -1);
        if (copied.length > 2) throw new Error("a third copy of one frame");
        return join(list, length);
      });
    const set = vi.spyOn(Uint8Array.prototype, "set");
    try {
      let events = 0;
      for (let at = 0; at < frame.length; at += 1)
        events += decoder.push(frame.subarray(at, at + 1)).length;

      expect(events).toBe(1);
      // one copy of the prelude, one of the frame: never a copy per byte
      expect(copied).toEqual([12, frame.length]);
      expect(set).not.toHaveBeenCalled();
      expect(decoder.pending).toBe(false);
    } finally {
      concat.mockRestore();
      set.mockRestore();
    }
  });

  it("frames split across chunks anywhere come out whole, the rest held for the next", () => {
    const one = encodeAwsFrame({ eventType: "a", payload: "{}" });
    const two = encodeAwsFrame({ eventType: "b", payload: "{}" });
    const both = new Uint8Array([...one, ...two]);
    const decoder = new AwsEventStreamDecoder();

    const first = decoder.push(both.subarray(0, one.length + 3));
    expect(first.map((event) => event.eventType)).toEqual(["a"]);
    expect(decoder.pending).toBe(true);
    const second = decoder.push(both.subarray(one.length + 3));
    expect(second.map((event) => event.eventType)).toEqual(["b"]);
    expect(decoder.pending).toBe(false);
  });
});

describe("#1618 review: SigV4's canonical headers", () => {
  const keys = { accessKeyId: "AK", secretAccessKey: "S" };
  const now = new Date("2015-08-30T12:36:00Z");

  it("a presigned URL names in X-Amz-SignedHeaders every header it signs", () => {
    const url = presignAwsUrl(
      {
        method: "GET",
        host: "example.amazonaws.com",
        path: "/",
        headers: { "X-Amz-Meta-Tag": "v" },
        service: "s3",
        region: "us-east-1",
        now,
        expiresInSeconds: 60,
      },
      keys,
    );

    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("host;x-amz-meta-tag");
  });

  it("names that differ only in case are one header, their values joined in the order given", () => {
    const merged = signAwsRequest(
      {
        method: "GET",
        host: "example.amazonaws.com",
        path: "/",
        headers: { "X-Meta": "a", "x-meta": "b" },
        service: "service",
        region: "us-east-1",
        now,
      },
      keys,
    );
    const joined = signAwsRequest(
      {
        method: "GET",
        host: "example.amazonaws.com",
        path: "/",
        headers: { "x-meta": "a,b" },
        service: "service",
        region: "us-east-1",
        now,
      },
      keys,
    );

    expect(merged.authorization).toContain(
      "SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-meta,",
    );
    expect(merged.authorization).toBe(joined.authorization);
  });
});

describe("#1618 review: each source's own timeouts and names", () => {
  const settledIn = async (clock: VirtualClock, run: Promise<unknown>, ms: number) => {
    let done = false;
    const result = run.then(
      () => new Error("it did not fail"),
      (error: unknown) => {
        done = true;
        return error as Error;
      },
    );
    await clock.advance(milliseconds(ms - 1));
    const early = done;
    await clock.advance(milliseconds(1));
    return { early, failure: await result };
  };

  it("STS gets ten seconds by default, and is named", async () => {
    const clock = newClock();
    let calls = 0;
    const source = new AwsCredentialSource({
      auth: { kind: "iam", roleArn: "arn:aws:iam::1:role/r" },
      region: "us-east-1",
      environment: { AWS_ACCESS_KEY_ID: "K", AWS_SECRET_ACCESS_KEY: "S" },
      clock,
      fetch: (input, init) => {
        calls += 1;
        return silent(input, init);
      },
    });

    const { early, failure } = await settledIn(clock, source.credentials(), 10_000);

    expect(early).toBe(false);
    expect(reasonOf(failure)).toBe("STS did not answer within 10000 ms");
    expect(calls).toBe(1);
  });

  it("Entra ID gets ten seconds and a managed identity one, by default, each named", async () => {
    const principal = newClock();
    const managed = newClock();
    const exchange = new EntraTokenSource({
      entra: { tenantId: "t", clientId: "c", clientSecret: "x" },
      environment: {},
      fetch: silent,
      clock: principal,
    });
    const identity = new EntraTokenSource({
      entra: {},
      environment: {},
      fetch: silent,
      clock: managed,
    });

    const slow = await settledIn(principal, exchange.token(), 10_000);
    const quick = await settledIn(managed, identity.token(), 1_000);

    expect([slow.early, quick.early]).toEqual([false, false]);
    expect(reasonOf(slow.failure)).toBe("Entra ID's token endpoint did not answer within 10000 ms");
    expect(reasonOf(quick.failure)).toBe(
      "the managed identity endpoint did not answer within 1000 ms",
    );
  });

  it("Google's token endpoint gets ten seconds and its metadata server one, by default, each named", async () => {
    const { generateKeyPairSync } = await import("node:crypto");
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const key = JSON.stringify({
      type: "service_account",
      client_email: "sa@p.iam.gserviceaccount.com",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
    });
    const accountClock = newClock();
    const metadataClock = newClock();
    const account = new GcpTokenSource({
      auth: { kind: "service-account", credentials: key },
      fetch: silent,
      clock: accountClock,
    });
    const metadata = new GcpTokenSource({
      auth: { kind: "workload-identity" },
      fetch: silent,
      clock: metadataClock,
    });

    const slow = await settledIn(accountClock, account.token(), 10_000);
    const quick = await settledIn(metadataClock, metadata.token(), 1_000);

    expect([slow.early, quick.early]).toEqual([false, false]);
    expect(reasonOf(slow.failure)).toBe("Google's token endpoint did not answer within 10000 ms");
    expect(reasonOf(quick.failure)).toBe("Google's metadata server did not answer within 1000 ms");
  });

  it("a request that answered in time is no longer timed: its signal is never aborted after", async () => {
    const clock = new VirtualClock();
    let signal: AbortSignal | undefined;
    const send = credentialFetchOf(
      (_input, init) => {
        signal = init?.signal ?? undefined;
        return Promise.resolve(new Response("ok"));
      },
      clock,
      seconds(1),
      "x",
    );

    await send("http://a.test/");
    await clock.advance(milliseconds(5_000));

    expect(signal?.aborted).toBe(false);
  });

  it("an STS answer with no AccessKeyId holds no credentials", () => {
    const xml = stsXml("K", "2030-01-01T00:00:00Z").replace("<AccessKeyId>K</AccessKeyId>", "");

    expect(() => credentialsOfStsXml(xml)).toThrow(
      "AWS credentials: the STS answer holds no credentials",
    );
  });

  it("the AccessKeyId a service answers is checked too", async () => {
    const json = awsOf([on("GET", POD, () => Response.json(credentialsJson(SECRET, "")))], {
      AWS_CONTAINER_CREDENTIALS_FULL_URI: POD,
    });
    const sts = awsOf(
      [
        on(
          "POST",
          "https://sts.",
          () =>
            new Response(
              stsXml("R", "2030-01-01T00:00:00Z", "AssumeRoleResponse").replace(
                "<AccessKeyId>R</AccessKeyId>",
                `<AccessKeyId>${SECRET}</AccessKeyId>`,
              ),
            ),
        ),
      ],
      { AWS_ACCESS_KEY_ID: "K", AWS_SECRET_ACCESS_KEY: "S" },
      { auth: { kind: "iam", roleArn: "arn:aws:iam::1:role/r" } },
    );

    expect((await failureOf(() => json.source.credentials())).message).toMatch(
      /^the metadata service's AccessKeyId holds/,
    );
    expect((await failureOf(() => sts.source.credentials())).message).toMatch(
      /^the STS answer's AccessKeyId holds/,
    );
  });

  it("IMDSv2's session token is trimmed before it is sent", async () => {
    const roles = `${IMDS}/latest/meta-data/iam/security-credentials/`;
    const { source, stub } = awsOf(
      [
        on("PUT", `${IMDS}/latest/api/token`, () => new Response("imds-token\n")),
        on("GET", roles, (asked) =>
          asked.url === roles ? new Response("role") : Response.json(credentialsJson("E", "")),
        ),
      ],
      {},
    );

    expect((await source.credentials()).accessKeyId).toBe("E");
    expect(stub.asked.at(-1)?.headers["x-aws-ec2-metadata-token"]).toBe("imds-token");
  });

  it("a token file that cannot be read names its variable: the container agent's and AKS's", async () => {
    const missing = join(mkdtempSync(join(tmpdir(), "missing-")), "none");
    const pod = awsOf([], {
      AWS_CONTAINER_CREDENTIALS_FULL_URI: POD,
      AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: missing,
    });
    const aks = new EntraTokenSource({
      entra: {},
      environment: {
        AZURE_FEDERATED_TOKEN_FILE: missing,
        AZURE_TENANT_ID: "t",
        AZURE_CLIENT_ID: "c",
      },
      fetch: silent,
      clock: newClock(),
    });

    expect((await failureOf(() => pod.source.credentials())).message).toBe(
      "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE names no file that can be read",
    );
    expect((await failureOf(() => aks.token())).message).toBe(
      "AZURE_FEDERATED_TOKEN_FILE names no file that can be read",
    );
  });
});
