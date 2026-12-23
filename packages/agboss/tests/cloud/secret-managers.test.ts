/**
 * #1619: AWS Secrets Manager and GCP Secret Manager as secret stores, with no SDK — one signed or bearer request,
 * a payload read as text, a failure that names a status and never the body.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AwsAuth, GcpAuth } from "../../src/cloud/auth-descriptors.js";
import { AwsSecretsManagerProvider } from "../../src/cloud/aws-secrets-manager.js";
import { GcpSecretManagerProvider } from "../../src/cloud/gcp-secret-manager.js";
import { crc32c } from "../../src/cloud/crc32c.js";
import type { SecretDriver } from "../../src/cloud/secret-driver.js";
import { SecretStoreError } from "../../src/cloud/secret-request.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { secret } from "../../src/environments/secret.js";
import { minutes, seconds } from "../../src/units/index.js";
import { newClock, on, routed, type Route } from "./cloud.fixture.js";

const KEYS = { "aws.accessKeyId": "AKIDEXAMPLE", "aws.secretAccessKey": "SECRETEXAMPLE" };
const keysAuth = AwsAuth.credentials({ accessKeyId: secret("A"), secretAccessKey: secret("B") });

function open(
  driver: SecretDriver,
  resolved: Record<string, string>,
  routes: readonly Route[],
  environment: NodeJS.ProcessEnv = {},
) {
  const clock = newClock();
  const stub = routed(...routes);
  const provider = driver.create(resolved, { clock, fetch: stub.fetch, environment });
  const call = (
    target: { secretId: string; version?: string },
    signal = new AbortController().signal,
  ) => provider.resolve(target, { fetch: stub.fetch, clock, signal });
  return { call, stub, clock, provider };
}

const awsRoute = (
  answer: (body: Record<string, unknown>) => Response | Record<string, unknown>,
): Route =>
  on("POST", "https://secretsmanager.eu-west-1.amazonaws.com/", (asked) => {
    const made = answer(JSON.parse(asked.body) as Record<string, unknown>);
    return made instanceof Response ? made : Response.json(made);
  });

describe("#1619: AwsSecretsManagerProvider", () => {
  const driver = AwsSecretsManagerProvider({ region: "eu-west-1", auth: keysAuth });

  it("is a frozen descriptor that holds no value, names its auth and renews every fifteen minutes by default", () => {
    expect(Object.isFrozen(driver)).toBe(true);
    expect(driver.kind).toBe("aws-secrets-manager");
    expect(driver.describes).toBe("aws-secrets-manager (aws-credentials)");
    expect(driver.refreshInterval).toBe(minutes(15));
    expect(driver.parameters).toEqual({ region: "eu-west-1" });
    expect(Object.keys(driver.secrets).sort()).toEqual(["aws.accessKeyId", "aws.secretAccessKey"]);
  });

  it("takes a refresh interval of its own, and an endpoint", () => {
    const own = AwsSecretsManagerProvider({
      region: "r",
      endpoint: "http://localhost:4566",
      refreshInterval: seconds(5),
    });
    expect(own.refreshInterval).toBe(seconds(5));
    expect(own.parameters).toEqual({ region: "r", endpoint: "http://localhost:4566" });
  });

  it("signs a GetSecretValue JSON request for service secretsmanager and reads SecretString", async () => {
    const { call, stub } = open(driver, { region: "eu-west-1", ...KEYS }, [
      awsRoute(() => ({ SecretString: '{"password":"p"}', VersionId: "ver-1" })),
    ]);

    const lease = await call({ secretId: "prod/db" });

    expect(lease).toEqual({ value: '{"password":"p"}', version: "ver-1" });
    const asked = stub.asked[0];
    expect(asked?.url).toBe("https://secretsmanager.eu-west-1.amazonaws.com/");
    expect(asked?.method).toBe("POST");
    expect(asked?.headers["x-amz-target"]).toBe("secretsmanager.GetSecretValue");
    expect(asked?.headers["content-type"]).toBe("application/x-amz-json-1.1");
    expect(asked?.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/eu-west-1\/secretsmanager\/aws4_request, SignedHeaders=[a-z0-9;-]*host[a-z0-9;-]*, Signature=[0-9a-f]{64}$/,
    );
    expect(asked?.headers["x-amz-content-sha256"]).toBe(
      createHash("sha256")
        .update(asked?.body ?? "")
        .digest("hex"),
    );
    expect(JSON.parse(asked?.body ?? "")).toEqual({ SecretId: "prod/db" });
    expect(asked?.redirect).toBe("error");
  });

  it("asks for a version stage when it is given one, and only then", async () => {
    const { call, stub } = open(driver, { region: "eu-west-1", ...KEYS }, [
      awsRoute(() => ({ SecretString: "x" })),
    ]);

    await call({ secretId: "s", version: "AWSPREVIOUS" });
    await call({ secretId: "s" });

    expect(JSON.parse(stub.asked[0]?.body ?? "")).toEqual({
      SecretId: "s",
      VersionStage: "AWSPREVIOUS",
    });
    expect(JSON.parse(stub.asked[1]?.body ?? "")).toEqual({ SecretId: "s" });
  });

  it("reads a SecretBinary as UTF-8 text", async () => {
    const { call } = open(driver, { region: "eu-west-1", ...KEYS }, [
      awsRoute(() => ({ SecretBinary: Buffer.from("binary-é").toString("base64") })),
    ]);
    expect((await call({ secretId: "s" })).value).toBe("binary-é");
  });

  it("goes to the endpoint it is given, and to the China partition's host for cn- regions", async () => {
    const local = open(
      driver,
      { region: "eu-west-1", endpoint: "http://localhost:4566", ...KEYS },
      [on("POST", "http://localhost:4566/", () => Response.json({ SecretString: "x" }))],
    );
    await local.call({ secretId: "s" });
    expect(local.stub.asked[0]?.url).toBe("http://localhost:4566/");

    const china = open(
      AwsSecretsManagerProvider({ region: "cn-north-1", auth: keysAuth }),
      { region: "cn-north-1", ...KEYS },
      [
        on("POST", "https://secretsmanager.cn-north-1.amazonaws.com.cn/", () =>
          Response.json({ SecretString: "x" }),
        ),
      ],
    );
    await china.call({ secretId: "s" });
    expect(china.stub.asked).toHaveLength(1);
  });

  it("refuses an endpoint that is not https, before any request", () => {
    const attempt = () =>
      open(driver, { region: "eu-west-1", endpoint: "http://evil.example.com", ...KEYS }, []);
    expect(attempt).toThrow(ConfigError.Option);
  });

  it.each([400, 403, 404, 429, 500, 503])(
    "a %i is a SecretStoreError with the status and not the body",
    async (status) => {
      const { call } = open(driver, { region: "eu-west-1", ...KEYS }, [
        awsRoute(() => new Response('{"__type":"X","message":"BODY-SECRET"}', { status })),
      ]);
      const failure = await call({ secretId: "s" }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(SecretStoreError);
      expect((failure as SecretStoreError).status).toBe(status);
      expect((failure as Error).message).not.toContain("BODY-SECRET");
    },
  );

  it("an answer with neither SecretString nor SecretBinary is a failure that quotes nothing", async () => {
    const { call } = open(driver, { region: "eu-west-1", ...KEYS }, [
      awsRoute(() => ({ Name: "NAME-OF-IT" })),
    ]);
    const failure = await call({ secretId: "s" }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SecretStoreError);
    expect((failure as Error).message).toBe("AWS Secrets Manager answered no secret value");
  });

  it("an answer that is not JSON fails without quoting it", async () => {
    const { call } = open(driver, { region: "eu-west-1", ...KEYS }, [
      awsRoute(() => new Response("TEXT-OF-ANSWER")),
    ]);
    const failure = await call({ secretId: "s" }).catch((error: unknown) => error);
    expect((failure as Error).message).toBe("AWS Secrets Manager answered no secret value");
  });

  it("gives up after its timeout on the clock, with a failure without a status", async () => {
    const clock = newClock();
    const never: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
      });
    const provider = AwsSecretsManagerProvider({
      region: "eu-west-1",
      auth: keysAuth,
      timeout: seconds(3),
    }).create({ region: "eu-west-1", ...KEYS }, { clock, fetch: never, environment: {} });
    const pending = provider.resolve(
      { secretId: "s" },
      { fetch: never, clock, signal: new AbortController().signal },
    );
    const settled = pending.catch((error: unknown) => error);

    await clock.advance(seconds(3));

    const failure = await settled;
    expect(failure).toBeInstanceOf(SecretStoreError);
    expect((failure as SecretStoreError).status).toBeUndefined();
    expect((failure as Error).message).toBe("AWS Secrets Manager did not answer within 3000 ms");
  });

  it("stops when the caller's signal aborts", async () => {
    const never: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
      });
    const clock = newClock();
    const provider = driver.create(
      { region: "eu-west-1", ...KEYS },
      { clock, fetch: never, environment: {} },
    );
    const controller = new AbortController();
    const pending = provider.resolve(
      { secretId: "s" },
      { fetch: never, clock, signal: controller.signal },
    );
    const settled = pending.catch((error: unknown) => error);

    controller.abort();

    expect(await settled).toBeInstanceOf(Error);
  });
});

const GCP_URL =
  "https://secretmanager.googleapis.com/v1/projects/my-proj/secrets/api-key/versions/";
const workload = GcpAuth.workloadIdentity();
const tokenRoute: Route = on("GET", "http://metadata.google.internal/", () =>
  Response.json({ access_token: "gcp-token", expires_in: 3600 }),
);
const payload = (text: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: "n",
  payload: { data: Buffer.from(text).toString("base64"), ...extra },
});

describe("#1619: GcpSecretManagerProvider", () => {
  const driver = GcpSecretManagerProvider({ project: "my-proj" });

  it("is a frozen descriptor, workload identity by default, renewed every fifteen minutes by default", () => {
    expect(Object.isFrozen(driver)).toBe(true);
    expect(driver.kind).toBe("gcp-secret-manager");
    expect(driver.describes).toBe("gcp-secret-manager (gcp-workload-identity)");
    expect(driver.refreshInterval).toBe(minutes(15));
    expect(driver.parameters).toEqual({ project: "my-proj" });
  });

  it("asks versions/latest:access with the workload's bearer and decodes the payload", async () => {
    const { call, stub } = open(driver, { project: "my-proj" }, [
      tokenRoute,
      on("GET", `${GCP_URL}latest:access`, () => Response.json(payload("the-secret"))),
    ]);

    const lease = await call({ secretId: "api-key" });

    expect(lease).toEqual({ value: "the-secret" });
    const asked = stub.asked.at(-1);
    expect(asked?.headers.authorization).toBe("Bearer gcp-token");
    expect(asked?.redirect).toBe("error");
  });

  it("asks a pinned version, and encodes a secret id that is a path", async () => {
    const { call, stub } = open(
      GcpSecretManagerProvider({ project: "my-proj", auth: workload }),
      { project: "my-proj" },
      [
        tokenRoute,
        on("GET", "https://secretmanager.googleapis.com/", () => Response.json(payload("x"))),
      ],
    );

    await call({ secretId: "api-key", version: "3" });
    await call({ secretId: "../other" });

    expect(stub.asked.filter((one) => one.url.includes("secretmanager"))[0]?.url).toBe(
      `${GCP_URL}3:access`,
    );
    expect(stub.asked.filter((one) => one.url.includes("secretmanager"))[1]?.url).toBe(
      "https://secretmanager.googleapis.com/v1/projects/my-proj/secrets/..%2Fother/versions/latest:access",
    );
  });

  it("verifies dataCrc32c when the answer carries it, and refuses a payload that does not match", async () => {
    const good = open(driver, { project: "my-proj" }, [
      tokenRoute,
      on("GET", GCP_URL, () =>
        Response.json(payload("hello", { dataCrc32c: String(crc32c(Buffer.from("hello"))) })),
      ),
    ]);
    expect((await good.call({ secretId: "api-key" })).value).toBe("hello");

    const bad = open(driver, { project: "my-proj" }, [
      tokenRoute,
      on("GET", GCP_URL, () => Response.json(payload("hello", { dataCrc32c: "12345" }))),
    ]);
    const failure = await bad.call({ secretId: "api-key" }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SecretStoreError);
    expect((failure as Error).message).toBe(
      "GCP Secret Manager answered a payload that fails its checksum",
    );
    expect((failure as Error).message).not.toContain("hello");
  });

  it("goes to the endpoint it is given", async () => {
    const { call, stub } = open(
      GcpSecretManagerProvider({ project: "p", endpoint: "http://localhost:8085", auth: workload }),
      { project: "p", endpoint: "http://localhost:8085" },
      [tokenRoute, on("GET", "http://localhost:8085/", () => Response.json(payload("x")))],
    );
    await call({ secretId: "s" });
    expect(stub.asked.at(-1)?.url).toBe(
      "http://localhost:8085/v1/projects/p/secrets/s/versions/latest:access",
    );
  });

  it("uses a service account's key when the auth is one", () => {
    const own = GcpSecretManagerProvider({
      project: "p",
      auth: GcpAuth.serviceAccount(secret("KEY")),
    });
    expect(own.describes).toBe("gcp-secret-manager (gcp-service-account)");
    expect(Object.keys(own.secrets)).toEqual(["gcp.credentials"]);
  });

  it.each([401, 403, 404, 500, 503])(
    "a %i is a SecretStoreError with the status and not the body",
    async (status) => {
      const { call } = open(driver, { project: "my-proj" }, [
        tokenRoute,
        on("GET", GCP_URL, () => new Response('{"error":{"message":"BODY-SECRET"}}', { status })),
      ]);
      const failure = await call({ secretId: "api-key" }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(SecretStoreError);
      expect((failure as SecretStoreError).status).toBe(status);
      expect((failure as Error).message).not.toContain("BODY-SECRET");
    },
  );

  it.each([
    ["no payload", {}],
    ["no data", { payload: {} }],
    ["a non-text data", { payload: { data: 7 } }],
  ])("an answer with %s fails without quoting it", async (_what, body) => {
    const { call } = open(driver, { project: "my-proj" }, [
      tokenRoute,
      on("GET", GCP_URL, () => Response.json(body)),
    ]);
    const failure = await call({ secretId: "api-key" }).catch((error: unknown) => error);
    expect((failure as Error).message).toBe("GCP Secret Manager answered no secret value");
  });

  it("a 401 forgets the bearer: the next request takes a new token", async () => {
    let tokens = 0;
    let first = true;
    const { call } = open(driver, { project: "my-proj" }, [
      on("GET", "http://metadata.google.internal/", () => {
        tokens += 1;
        return Response.json({ access_token: `token-${String(tokens)}`, expires_in: 3600 });
      }),
      on("GET", GCP_URL, (asked) => {
        if (first) {
          first = false;
          return new Response("no", { status: 401 });
        }
        return asked.headers.authorization === "Bearer token-2"
          ? Response.json(payload("fresh"))
          : new Response("stale", { status: 401 });
      }),
    ]);

    await expect(call({ secretId: "api-key" })).rejects.toBeInstanceOf(SecretStoreError);
    expect((await call({ secretId: "api-key" })).value).toBe("fresh");
    expect(tokens).toBe(2);
  });
});

describe("#1619: crc32c", () => {
  it("is the Castagnoli checksum: the standard check value of 123456789 and of the empty text", () => {
    expect(crc32c(Buffer.from("123456789"))).toBe(0xe3069283);
    expect(crc32c(Buffer.from(""))).toBe(0);
  });
});

describe("#1619: which versions never change", () => {
  it("AWS: a VersionId is asked as VersionId, and no stage is immutable", async () => {
    const driver = AwsSecretsManagerProvider({ region: "eu-west-1", auth: keysAuth });
    expect(driver.supportsVersionId).toBe(true);
    expect(driver.isImmutableVersion?.("AWSCURRENT")).not.toBe(true);
    expect(driver.isImmutableVersion?.("3")).not.toBe(true);

    const { call, stub } = open(driver, { region: "eu-west-1", ...KEYS }, [
      awsRoute(() => ({ SecretString: "x" })),
    ]);
    await call({ secretId: "s", versionId: "11111111-2222-3333-4444-555555555555" } as never);

    expect(JSON.parse(stub.asked[0]?.body ?? "")).toEqual({
      SecretId: "s",
      VersionId: "11111111-2222-3333-4444-555555555555",
    });
  });

  it.each([
    ["1", true],
    ["42", true],
    ["latest", false],
    ["stable", false],
    ["3.0", false],
    ["", false],
    ["-1", false],
  ])("GCP: version %j is immutable: %s", (version, expected) => {
    const driver = GcpSecretManagerProvider({ project: "p" });
    expect(driver.supportsVersionId).not.toBe(true);
    expect(driver.isImmutableVersion?.(version)).toBe(expected);
  });
});

describe("#1619: credentials that cannot be had are the store's failure", () => {
  it("AWS: the chain failing is a SecretStoreError naming the store, the failure its cause", async () => {
    const driver = AwsSecretsManagerProvider({ region: "eu-west-1" });
    const { call } = open(
      driver,
      { region: "eu-west-1" },
      [on("GET", "http://169.254.170.23/", () => new Response("no", { status: 403 }))],
      { AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.23/v1/credentials" },
    );

    const failure = await call({ secretId: "s" }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SecretStoreError);
    expect((failure as Error).message).toBe("AWS Secrets Manager credentials could not be had");
    expect((failure as Error).cause).toBeInstanceOf(Error);
  });

  it("GCP: the token failing is a SecretStoreError too", async () => {
    const { call } = open(GcpSecretManagerProvider({ project: "p" }), { project: "p" }, [
      on("GET", "http://metadata.google.internal/", () => new Response("no", { status: 403 })),
    ]);
    const failure = await call({ secretId: "s" }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SecretStoreError);
    expect((failure as Error).message).toBe("GCP Secret Manager credentials could not be had");
  });
});
