/**
 * #1619: HashiCorp Vault as a secret store, with no SDK — KV v1 and v2, a static token, the Kubernetes service
 * account's JWT and an AWS IAM login, the client token cached, renewed before it ends and dropped when Vault refuses it.
 */
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { AwsAuth } from "../../src/cloud/auth-descriptors.js";
import { SecretStoreError } from "../../src/cloud/secret-request.js";
import { AwsSecretsManagerProvider } from "../../src/cloud/aws-secrets-manager.js";
import { VaultSecretProvider } from "../../src/cloud/vault-secrets.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { secret } from "../../src/environments/secret.js";
import { minutes, seconds, Ttl } from "../../src/units/index.js";
import { files, newClock, on, routed, type Asked, type Route } from "./cloud.fixture.js";

const ADDRESS = "https://vault.internal:8200";
const KEYS = { "aws.accessKeyId": "AKIDEXAMPLE", "aws.secretAccessKey": "SECRETEXAMPLE" };
const settled = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) await nextTurn();
};

type Options = Parameters<typeof VaultSecretProvider>[0];

function open(options: Options, resolved: Record<string, string>, routes: readonly Route[]) {
  const clock = newClock();
  const stub = routed(...routes);
  const provider = VaultSecretProvider(options).create(resolved, {
    clock,
    fetch: stub.fetch,
    environment: {},
    readFile: files({
      "/var/run/secrets/kubernetes.io/serviceaccount/token": "k8s-jwt\n",
      "/custom/jwt": "custom-jwt",
    }),
  });
  const call = (
    target: { secretId: string; version?: string },
    signal = new AbortController().signal,
  ) => provider.resolve(target, { fetch: stub.fetch, clock, signal });
  return { call, stub, clock, provider };
}

const tokenAuth = { kind: "token", token: secret("VAULT_TOKEN") } as const;
const tokenResolved = { address: ADDRESS, "vault.token": "root-token" };
const kv2 = (data: Record<string, unknown>, extra: Record<string, unknown> = {}): Response =>
  Response.json({ data: { data, metadata: { version: 3 } }, ...extra });
const read = (path: string, reply: (asked: Asked) => Response): Route =>
  on("GET", `${ADDRESS}/v1/${path}`, reply);

describe("#1619: VaultSecretProvider", () => {
  it("is a frozen descriptor that holds no value and names how it logs in", () => {
    const driver = VaultSecretProvider({ address: ADDRESS, auth: tokenAuth });
    expect(Object.isFrozen(driver)).toBe(true);
    expect(driver.kind).toBe("vault");
    expect(driver.describes).toBe(`vault ${ADDRESS} (token)`);
    expect(driver.refreshInterval).toBe(minutes(15));
    expect(driver.parameters).toEqual({ address: ADDRESS });
    expect(Object.keys(driver.secrets)).toEqual(["vault.token"]);
    expect(
      VaultSecretProvider({ address: ADDRESS, auth: { kind: "kubernetes", role: "app" } })
        .describes,
    ).toBe(`vault ${ADDRESS} (kubernetes)`);
    expect(
      VaultSecretProvider({ address: ADDRESS, auth: { kind: "aws-iam", role: "app" } }).describes,
    ).toBe(`vault ${ADDRESS} (aws-iam)`);
  });

  it("describes its address by the origin alone, and one that is no web address not at all", () => {
    const describedAt = (address: string): string =>
      VaultSecretProvider({ address, auth: tokenAuth }).describes;
    expect(describedAt("https://root:hvs.LEAK@vault.internal/v1?t=LEAK")).toBe(
      "vault https://vault.internal (token)",
    );
    expect(describedAt("http://root:LEAK@127.0.0.1:8200")).toBe(
      "vault http://127.0.0.1:8200 (token)",
    );
    // `root:` reads as a scheme: the whole text is one opaque URL that holds the token
    expect(describedAt("root:LEAK@vault.internal")).toBe("vault (invalid address) (token)");
    expect(describedAt("LEAK")).toBe("vault (invalid address) (token)");
  });

  it("takes a refresh interval, a namespace and Ttl.Forever", () => {
    const driver = VaultSecretProvider({
      address: ADDRESS,
      namespace: "team",
      auth: tokenAuth,
      refreshInterval: Ttl.Forever,
    });
    expect(driver.refreshInterval).toBe(Ttl.Forever);
    expect(driver.parameters).toEqual({ address: ADDRESS, namespace: "team" });
  });

  it("reads KV v2 by default: secret/data/<id> with the token, the data object as text, the version", async () => {
    const { call, stub, provider } = open({ address: ADDRESS, auth: tokenAuth }, tokenResolved, [
      read("secret/data/agboss/llm", () => kv2({ key: "v1" })),
    ]);

    const lease = await call({ secretId: "agboss/llm" });

    expect(lease).toEqual({ value: '{"key":"v1"}', version: "3", ttl: undefined });
    expect(stub.asked[0]?.headers["x-vault-token"]).toBe("root-token");
    expect(stub.asked[0]?.headers["x-vault-namespace"]).toBeUndefined();
    expect(stub.asked[0]?.redirect).toBe("error");
    expect(provider.defaultJsonKey).toBe("value");
  });

  it("asks a version of KV v2 by query", async () => {
    const { call, stub } = open({ address: ADDRESS, auth: tokenAuth }, tokenResolved, [
      read("secret/data/s", () => kv2({ a: "b" })),
    ]);
    await call({ secretId: "s", version: "2" });
    expect(stub.asked[0]?.url).toBe(`${ADDRESS}/v1/secret/data/s?version=2`);
  });

  it("reads KV v1 at <mount>/<id>, on a mount of its own", async () => {
    const { call, stub } = open(
      { address: ADDRESS, auth: tokenAuth, engine: { mount: "kv", kvVersion: 1 } },
      tokenResolved,
      [read("kv/legacy/db", () => Response.json({ data: { password: "p" }, lease_duration: 0 }))],
    );

    const lease = await call({ secretId: "legacy/db" });

    expect(lease.value).toBe('{"password":"p"}');
    expect(lease.version).toBeUndefined();
    expect(stub.asked[0]?.url).toBe(`${ADDRESS}/v1/kv/legacy/db`);
  });

  it("sends the namespace, and a lease duration becomes the ttl", async () => {
    const { call, stub } = open(
      { address: ADDRESS, namespace: "team-a", auth: tokenAuth },
      { ...tokenResolved, namespace: "team-a" },
      [read("secret/data/s", () => kv2({ a: "b" }, { lease_duration: 60 }))],
    );
    const lease = await call({ secretId: "s" });
    expect(stub.asked[0]?.headers["x-vault-namespace"]).toBe("team-a");
    expect(lease.ttl).toBe(seconds(60));
  });

  it("refuses an address that is not https (loopback excepted), before any request", () => {
    expect(() =>
      open(
        { address: "http://vault.example.com", auth: tokenAuth },
        { ...tokenResolved, address: "http://vault.example.com" },
        [],
      ),
    ).toThrow(ConfigError.Option);
  });

  it.each([400, 403, 404, 500, 503])(
    "a %i is a SecretStoreError with the status and not the body",
    async (status) => {
      const { call } = open({ address: ADDRESS, auth: tokenAuth }, tokenResolved, [
        read("secret/data/s", () => new Response('{"errors":["BODY-SECRET"]}', { status })),
      ]);
      const failure = await call({ secretId: "s" }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(SecretStoreError);
      expect((failure as SecretStoreError).status).toBe(status);
      expect((failure as Error).message).not.toContain("BODY-SECRET");
    },
  );

  it.each([
    ["no data", {}],
    ["data that is no object", { data: { data: "TEXT-OF-IT" } }],
    ["a list", { data: { data: ["TEXT-OF-IT"] } }],
  ])("an answer with %s fails without quoting it", async (_what, body) => {
    const { call } = open({ address: ADDRESS, auth: tokenAuth }, tokenResolved, [
      read("secret/data/s", () => Response.json(body)),
    ]);
    const failure = await call({ secretId: "s" }).catch((error: unknown) => error);
    expect((failure as Error).message).toBe("Vault answered no secret value");
  });
});

const login = (path: string, token: string, extra: Record<string, unknown> = {}): Route =>
  on("POST", `${ADDRESS}/v1/auth/${path}/login`, () =>
    Response.json({
      auth: { client_token: token, lease_duration: 3600, renewable: true, ...extra },
    }),
  );

describe("#1619: Vault's Kubernetes login", () => {
  const options: Options = { address: ADDRESS, auth: { kind: "kubernetes", role: "agboss" } };
  const resolved = { address: ADDRESS, "vault.role": "agboss" };

  it("logs in with the role and the service account's JWT, then reads with the client token", async () => {
    const { call, stub } = open(options, resolved, [
      login("kubernetes", "s.client"),
      read("secret/data/s", () => kv2({ a: "b" })),
    ]);

    await call({ secretId: "s" });

    const loginRequest = stub.asked[0];
    expect(loginRequest?.method).toBe("POST");
    expect(JSON.parse(loginRequest?.body ?? "")).toEqual({ role: "agboss", jwt: "k8s-jwt" });
    expect(stub.asked[1]?.headers["x-vault-token"]).toBe("s.client");
  });

  it("takes the mount and the JWT path it is given", async () => {
    const { call, stub } = open(
      {
        address: ADDRESS,
        auth: { kind: "kubernetes", role: "r", mount: "k8s-prod", jwtPath: "/custom/jwt" },
      },
      { address: ADDRESS, "vault.role": "r", "vault.jwtPath": "/custom/jwt" },
      [login("k8s-prod", "s.x"), read("secret/data/s", () => kv2({ a: "b" }))],
    );
    await call({ secretId: "s" });
    expect(stub.asked[0]?.url).toBe(`${ADDRESS}/v1/auth/k8s-prod/login`);
    expect(JSON.parse(stub.asked[0]?.body ?? "")).toEqual({ role: "r", jwt: "custom-jwt" });
  });

  it("logs in once for twenty readers at the same time, and keeps the client token for the next", async () => {
    const { call, stub } = open(options, resolved, [
      login("kubernetes", "s.client"),
      read("secret/data/s", () => kv2({ a: "b" })),
    ]);

    await Promise.all(Array.from({ length: 20 }, () => call({ secretId: "s" })));
    await call({ secretId: "s" });

    expect(stub.asked.filter((one) => one.url.endsWith("/login"))).toHaveLength(1);
  });

  it("renews the client token before its lease ends, with renew-self, and reads with the renewed one", async () => {
    let renewed = 0;
    const { call, stub, clock } = open(options, resolved, [
      login("kubernetes", "s.first"),
      on("POST", `${ADDRESS}/v1/auth/token/renew-self`, () => {
        renewed += 1;
        return Response.json({
          auth: { client_token: "s.first", lease_duration: 3600, renewable: true },
        });
      }),
      read("secret/data/s", () => kv2({ a: "b" })),
    ]);
    await call({ secretId: "s" });

    await clock.advance(minutes(56));
    await call({ secretId: "s" });
    await settled();

    expect(renewed).toBe(1);
    const renewal = stub.asked.find((one) => one.url.endsWith("renew-self"));
    expect(renewal?.method).toBe("POST");
    expect(renewal?.headers["x-vault-token"]).toBe("s.first");
    expect(stub.asked.filter((one) => one.url.endsWith("/login"))).toHaveLength(1);
  });

  it("logs in again when the renewal is refused", async () => {
    let logins = 0;
    const { call, clock } = open(options, resolved, [
      on("POST", `${ADDRESS}/v1/auth/kubernetes/login`, () => {
        logins += 1;
        return Response.json({
          auth: { client_token: `s.${String(logins)}`, lease_duration: 3600, renewable: true },
        });
      }),
      on("POST", `${ADDRESS}/v1/auth/token/renew-self`, () => new Response("no", { status: 403 })),
      read("secret/data/s", () => kv2({ a: "b" })),
    ]);
    await call({ secretId: "s" });

    await clock.advance(minutes(56));
    await call({ secretId: "s" });
    await settled();

    expect(logins).toBe(2);
  });

  it("logs in again when the lease is not renewable", async () => {
    let logins = 0;
    const { call, clock, stub } = open(options, resolved, [
      on("POST", `${ADDRESS}/v1/auth/kubernetes/login`, () => {
        logins += 1;
        return Response.json({
          auth: { client_token: `s.${String(logins)}`, lease_duration: 3600, renewable: false },
        });
      }),
      read("secret/data/s", () => kv2({ a: "b" })),
    ]);
    await call({ secretId: "s" });
    await clock.advance(minutes(56));
    await call({ secretId: "s" });
    await settled();

    expect(logins).toBe(2);
    expect(stub.asked.some((one) => one.url.endsWith("renew-self"))).toBe(false);
  });

  it("drops the client token Vault refused (403), so the next read logs in again", async () => {
    let logins = 0;
    let reads = 0;
    const { call } = open(options, resolved, [
      on("POST", `${ADDRESS}/v1/auth/kubernetes/login`, () => {
        logins += 1;
        return Response.json({
          auth: { client_token: `s.${String(logins)}`, lease_duration: 3600, renewable: true },
        });
      }),
      read("secret/data/s", () => {
        reads += 1;
        return reads === 1 ? new Response("denied", { status: 403 }) : kv2({ a: "b" });
      }),
    ]);

    await expect(call({ secretId: "s" })).rejects.toBeInstanceOf(SecretStoreError);
    await call({ secretId: "s" });

    expect(logins).toBe(2);
  });

  it("a failed login is a SecretStoreError with the status, and the JWT and the answer are never quoted", async () => {
    const { call } = open(options, resolved, [
      on(
        "POST",
        `${ADDRESS}/v1/auth/kubernetes/login`,
        () => new Response("BODY-SECRET k8s-jwt", { status: 403 }),
      ),
    ]);
    const failure = await call({ secretId: "s" }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SecretStoreError);
    expect((failure as SecretStoreError).status).toBe(403);
    expect((failure as Error).message).not.toMatch(/BODY-SECRET|k8s-jwt/);
  });

  it("a login that answers no client token fails without quoting the answer", async () => {
    const { call } = open(options, resolved, [
      on("POST", `${ADDRESS}/v1/auth/kubernetes/login`, () =>
        Response.json({ auth: { note: "NOTE-TEXT" } }),
      ),
    ]);
    const failure = await call({ secretId: "s" }).catch((error: unknown) => error);
    expect((failure as Error).message).toBe("Vault answered no client token");
  });

  it.each([-1, "soon", null])(
    "a login that answers the lease %j is a failure, not a token to use",
    async (lease) => {
      const { call } = open(options, resolved, [
        login("kubernetes", "s.x", { lease_duration: lease }),
      ]);
      const failure = await call({ secretId: "s" }).catch((error: unknown) => error);
      expect((failure as Error).message).toBe("Vault answered no client token");
    },
  );

  it("a lease of 0 is a token that never ends: one login, however long the process lives", async () => {
    let logins = 0;
    const { call, clock } = open(options, resolved, [
      on("POST", `${ADDRESS}/v1/auth/kubernetes/login`, () => {
        logins += 1;
        return Response.json({
          auth: { client_token: "s.forever", lease_duration: 0, renewable: false },
        });
      }),
      read("secret/data/s", () => kv2({ a: "b" })),
    ]);
    await call({ secretId: "s" });
    await clock.advance(minutes(60 * 24 * 10));
    await call({ secretId: "s" });
    await settled();
    expect(logins).toBe(1);
  });
});

describe("#1619: Vault's AWS IAM login", () => {
  const options: Options = {
    address: ADDRESS,
    auth: {
      kind: "aws-iam",
      role: "agboss",
      headerValue: "vault.internal",
      awsAuth: AwsAuth.credentials({ accessKeyId: secret("A"), secretAccessKey: secret("B") }),
    },
  };
  const resolved = {
    address: ADDRESS,
    "vault.role": "agboss",
    "vault.headerValue": "vault.internal",
    ...KEYS,
  };

  it("sends the role and a signed sts:GetCallerIdentity request as its proof of identity", async () => {
    const { call, stub } = open(options, resolved, [
      login("aws", "s.aws"),
      read("secret/data/s", () => kv2({ a: "b" })),
    ]);

    await call({ secretId: "s" });

    const body = JSON.parse(stub.asked[0]?.body ?? "") as Record<string, string>;
    const decoded = (key: string): string => Buffer.from(body[key] ?? "", "base64").toString();
    expect(body.role).toBe("agboss");
    expect(body.iam_http_request_method).toBe("POST");
    expect(decoded("iam_request_url")).toBe("https://sts.amazonaws.com/");
    expect(decoded("iam_request_body")).toBe("Action=GetCallerIdentity&Version=2011-06-15");
    const headers = JSON.parse(decoded("iam_request_headers")) as Record<string, string[]>;
    expect(headers["X-Vault-AWS-IAM-Server-ID"]).toEqual(["vault.internal"]);
    expect(headers["Content-Type"]).toEqual(["application/x-www-form-urlencoded; charset=utf-8"]);
    expect(headers.Authorization?.[0]).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/sts\/aws4_request, SignedHeaders=[a-z0-9;-]*x-vault-aws-iam-server-id[a-z0-9;-]*, Signature=[0-9a-f]{64}$/,
    );
    expect(headers["X-Amz-Date"]?.[0]).toMatch(/^\d{8}T\d{6}Z$/);
    expect(stub.asked[1]?.headers["x-vault-token"]).toBe("s.aws");
  });

  it("leaves the server id out when it is not set (a Vault on this machine), and logs in at the mount it is given", async () => {
    const LOCAL = "http://localhost:8200";
    const awsAuth = options.auth.kind === "aws-iam" ? options.auth.awsAuth : undefined;
    const { call, stub } = open(
      { address: LOCAL, auth: { kind: "aws-iam", role: "r", mount: "aws-prod", awsAuth } },
      { address: LOCAL, "vault.role": "r", ...KEYS },
      [
        on("POST", LOCAL + "/v1/auth/aws-prod/login", () =>
          Response.json({ auth: { client_token: "s.aws", lease_duration: 3600, renewable: true } }),
        ),
        on("GET", LOCAL + "/v1/secret/data/s", () => kv2({ a: "b" })),
      ],
    );
    await call({ secretId: "s" });
    const body = JSON.parse(stub.asked[0]?.body ?? "") as Record<string, string>;
    const headers = JSON.parse(
      Buffer.from(body.iam_request_headers ?? "", "base64").toString(),
    ) as Record<string, string[]>;
    expect(headers["X-Vault-AWS-IAM-Server-ID"]).toBeUndefined();
    expect(stub.asked[0]?.url).toBe(LOCAL + "/v1/auth/aws-prod/login");
  });

  it("describes the temporary keys' session token when the keys have one", async () => {
    const { call, stub } = open(options, { ...resolved, "aws.sessionToken": "SESSION" }, [
      login("aws", "s.aws"),
      read("secret/data/s", () => kv2({ a: "b" })),
    ]);
    await call({ secretId: "s" });
    const body = JSON.parse(stub.asked[0]?.body ?? "") as Record<string, string>;
    const headers = JSON.parse(
      Buffer.from(body.iam_request_headers ?? "", "base64").toString(),
    ) as Record<string, string[]>;
    expect(headers["X-Amz-Security-Token"]).toEqual(["SESSION"]);
  });
});

describe("#1619: Vault's static token", () => {
  it("is used as given and never logs in", async () => {
    const { call, stub } = open({ address: ADDRESS, auth: tokenAuth }, tokenResolved, [
      read("secret/data/s", () => kv2({ a: "b" })),
    ]);
    await call({ secretId: "s" });
    await call({ secretId: "s" });
    expect(stub.asked.every((one) => one.method === "GET")).toBe(true);
  });

  it("is a missing setting when its secret did not resolve", () => {
    expect(() => open({ address: ADDRESS, auth: tokenAuth }, { address: ADDRESS }, [])).toThrow(
      ConfigError.Option,
    );
  });
});

describe("#1619: which Vault versions never change", () => {
  it("KV v2 pins a numeric version; KV v1 pins nothing", () => {
    const v2 = VaultSecretProvider({ address: ADDRESS, auth: tokenAuth });
    expect(v2.isImmutableVersion?.("7")).toBe(true);
    expect(v2.isImmutableVersion?.("latest")).toBe(false);
    expect(v2.isImmutableVersion?.("7a")).toBe(false);
    expect(v2.supportsVersionId).not.toBe(true);
    const v1 = VaultSecretProvider({ address: ADDRESS, auth: tokenAuth, engine: { kvVersion: 1 } });
    expect(v1.isImmutableVersion?.("7")).toBe(false);
  });

  it.each(["a/../b", "..", ".", "a//b", "/a", "a/"])(
    "refuses the secret id %j: a segment that is empty, . or ..",
    async (secretId) => {
      const { call, stub } = open({ address: ADDRESS, auth: tokenAuth }, tokenResolved, [
        read("secret/data/x", () => kv2({ a: "b" })),
      ]);
      await expect(call({ secretId })).rejects.toBeInstanceOf(SecretStoreError);
      expect(stub.asked).toHaveLength(0);
    },
  );

  it("refuses an AWS IAM login with no server id to a Vault that is not on this machine, and accepts it on loopback", () => {
    const aws = { kind: "aws-iam", role: "r" } as const;
    expect(() =>
      open({ address: ADDRESS, auth: aws }, { address: ADDRESS, "vault.role": "r", ...KEYS }, []),
    ).toThrow(ConfigError.Option);
    expect(() =>
      open(
        { address: "http://localhost:8200", auth: aws },
        { address: "http://localhost:8200", "vault.role": "r", ...KEYS },
        [],
      ),
    ).not.toThrow();
  });
});

describe("#1619: closing the application stops a store's requests", () => {
  const hanging: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new Error("aborted"));
      });
    });

  it("a Vault login in flight ends when the context's signal aborts, not at its timeout", async () => {
    const stop = new AbortController();
    const clock = newClock();
    const provider = VaultSecretProvider({
      address: ADDRESS,
      auth: { kind: "kubernetes", role: "agboss" },
    }).create(
      { address: ADDRESS, "vault.role": "agboss" },
      {
        clock,
        fetch: hanging,
        environment: {},
        signal: stop.signal,
        readFile: files({ "/var/run/secrets/kubernetes.io/serviceaccount/token": "jwt" }),
      },
    );
    const pending = provider
      .resolve({ secretId: "s" }, { fetch: hanging, clock, signal: new AbortController().signal })
      .catch((error: unknown) => error);

    stop.abort();

    expect(await pending).toBeInstanceOf(Error);
  });

  it("an AWS credential fetch in flight does not hold a request after the caller's signal aborts", async () => {
    const stop = new AbortController();
    const clock = newClock();
    const pod = "http://169.254.170.23/v1/credentials";
    const provider = AwsSecretsManagerProvider({ region: "eu-west-1" }).create(
      { region: "eu-west-1" },
      {
        clock,
        fetch: hanging,
        environment: { AWS_CONTAINER_CREDENTIALS_FULL_URI: pod },
        signal: stop.signal,
      },
    );
    const pending = provider
      .resolve({ secretId: "s" }, { fetch: hanging, clock, signal: stop.signal })
      .catch((error: unknown) => error);

    stop.abort();

    expect(await pending).toBeInstanceOf(Error);
  });
});
