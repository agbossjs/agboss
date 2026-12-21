/**
 * #1618 AC2: Microsoft Entra ID bearer tokens with no `@azure/identity` — a service principal's secret,
 * AKS Workload Identity, a managed identity (App Service / Container Apps, and the instance metadata service) —
 * renewed single-flight five minutes early, and never fetched from an address that is no identity endpoint.
 */
import { ModelProviderFailureError } from "../../src/models/transport/failure-error.js";
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_ENTRA_SCOPE,
  EntraTokenSource,
  type EntraTokenSourceOptions,
} from "../../src/cloud/azure-entra-auth.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { milliseconds } from "../models/time.js";
import { files, newClock, on, routed, type Route } from "./cloud.fixture.js";

/** Lets an exchange started behind a caller finish: a few turns of the event loop. */
const settled = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) await nextTurn();
};

const TENANT = "11111111-2222-3333-4444-555555555555";
const CLIENT = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const TOKEN_URL = `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`;

const token = (value: string, expiresIn = 3600): Response =>
  Response.json({ access_token: value, token_type: "Bearer", expires_in: expiresIn });

function sourceOf(routes: readonly Route[], options: Partial<EntraTokenSourceOptions> = {}) {
  const clock = newClock();
  const stub = routed(...routes);
  const source = new EntraTokenSource({
    entra: {},
    environment: {},
    fetch: stub.fetch,
    clock,
    readFile: files({ "/var/run/secrets/azure/tokens/azure-identity-token": "federated-jwt\n" }),
    ...options,
  });
  return { source, clock, stub };
}

describe("#1618 AC2: a service principal", () => {
  it("exchanges its secret at the tenant's endpoint with the Cognitive Services scope", async () => {
    let n = 0;
    const { source, stub } = sourceOf(
      [on("POST", TOKEN_URL, () => token(`t${String((n += 1))}`))],
      {
        entra: { clientId: CLIENT, tenantId: TENANT, clientSecret: "the-secret" },
      },
    );

    expect(await source.token()).toBe("t1");

    expect(stub.asked[0]?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(stub.asked[0]?.body))).toEqual({
      grant_type: "client_credentials",
      client_id: CLIENT,
      client_secret: "the-secret",
      scope: DEFAULT_ENTRA_SCOPE,
    });
    expect(DEFAULT_ENTRA_SCOPE).toBe("https://cognitiveservices.azure.com/.default");
  });

  it("takes the client and tenant from AZURE_CLIENT_ID and AZURE_TENANT_ID, and its own scope and authority", async () => {
    const { source, stub } = sourceOf(
      [on("POST", `https://login.microsoftonline.us/${TENANT}/`, () => token("gov"))],
      {
        entra: {
          clientSecret: "s",
          scope: "https://ai.azure.us/.default",
          authorityHost: "https://login.microsoftonline.us",
        },
        environment: { AZURE_CLIENT_ID: CLIENT, AZURE_TENANT_ID: TENANT },
      },
    );

    expect(await source.token()).toBe("gov");
    expect(new URLSearchParams(stub.asked[0]?.body).get("scope")).toBe(
      "https://ai.azure.us/.default",
    );
  });

  it.each([
    ["no tenant", { clientId: CLIENT, clientSecret: "s" }, /tenantId/],
    [
      "a tenant that is no identifier",
      { clientId: CLIENT, tenantId: "a/../b", clientSecret: "s" },
      /tenantId/,
    ],
    ["no client", { tenantId: TENANT, clientSecret: "s" }, /clientId/],
    [
      "an http authority",
      { clientId: CLIENT, tenantId: TENANT, clientSecret: "s", authorityHost: "http://login.test" },
      /https/,
    ],
  ])("refuses %s before any request", async (_name, entra, message) => {
    const { source, stub } = sourceOf([], { entra });

    await expect(source.token()).rejects.toThrow(message);
    expect(stub.asked).toHaveLength(0);
  });

  it("names the OAuth2 error of a refused exchange and never the secret", async () => {
    const { source } = sourceOf(
      [
        on("POST", TOKEN_URL, () =>
          Response.json(
            {
              error: "invalid_client",
              error_description: "AADSTS7000215: Invalid client secret.\nTrace ID: x",
            },
            { status: 401 },
          ),
        ),
      ],
      { entra: { clientId: CLIENT, tenantId: TENANT, clientSecret: "the-secret" } },
    );

    const failure = (await source.token().catch((error: unknown) => error)) as Error;

    expect(failure).toBeInstanceOf(ConfigError.ModelProvider);
    expect(failure.message).toBe(
      "Entra ID: the token endpoint answered 401 (invalid_client: AADSTS7000215: Invalid client secret.)",
    );
  });

  it.each([
    ["no token", {}],
    ["an empty token", { access_token: "", expires_in: 60 }],
    ["no lifetime", { access_token: "x" }],
    ["a lifetime of zero", { access_token: "x", expires_in: 0 }],
  ])("refuses an answer with %s", async (_name, body) => {
    const { source } = sourceOf([on("POST", TOKEN_URL, () => Response.json(body))], {
      entra: { clientId: CLIENT, tenantId: TENANT, clientSecret: "s" },
    });

    await expect(source.token()).rejects.toBeInstanceOf(ConfigError.ModelProvider);
  });
});

describe("#1618 AC2: AKS Workload Identity", () => {
  const environment = {
    AZURE_FEDERATED_TOKEN_FILE: "/var/run/secrets/azure/tokens/azure-identity-token",
    AZURE_CLIENT_ID: CLIENT,
    AZURE_TENANT_ID: TENANT,
  };

  it("sends the projected token as a jwt-bearer client assertion, read afresh at each exchange", async () => {
    let jwt = "federated-jwt";
    let n = 0;
    const { source, stub, clock } = sourceOf(
      [on("POST", TOKEN_URL, () => token(`wi${String((n += 1))}`))],
      {
        environment: { ...environment, AZURE_AUTHORITY_HOST: "https://login.microsoftonline.com/" },
        readFile: () => Promise.resolve(jwt),
      },
    );

    expect(await source.token()).toBe("wi1");
    jwt = "rotated-jwt";
    await clock.advance(milliseconds(3600_000));
    expect(await source.token()).toBe("wi2");

    expect(Object.fromEntries(new URLSearchParams(stub.asked[0]?.body))).toEqual({
      grant_type: "client_credentials",
      client_id: CLIENT,
      scope: DEFAULT_ENTRA_SCOPE,
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: "federated-jwt",
    });
    expect(new URLSearchParams(stub.asked[1]?.body).get("client_assertion")).toBe("rotated-jwt");
  });

  it("a client secret, when one is given, wins over the federated token", async () => {
    const { source, stub } = sourceOf([on("POST", TOKEN_URL, () => token("sp"))], {
      environment,
      entra: { clientSecret: "s" },
    });

    await source.token();

    expect(new URLSearchParams(stub.asked[0]?.body).get("client_secret")).toBe("s");
    expect(new URLSearchParams(stub.asked[0]?.body).has("client_assertion")).toBe(false);
  });
});

describe("#1618 AC2: a managed identity", () => {
  it("App Service / Container Apps: the identity endpoint with its header, the resource of the scope", async () => {
    const { source, stub } = sourceOf(
      [
        on("GET", "http://127.0.0.1:41823/msi/token", () =>
          Response.json({ access_token: "msi", expires_in: "3600" }),
        ),
      ],
      {
        environment: {
          IDENTITY_ENDPOINT: "http://127.0.0.1:41823/msi/token",
          IDENTITY_HEADER: "hdr-1",
        },
      },
    );

    expect(await source.token()).toBe("msi");

    const url = new URL(stub.asked[0]?.url ?? "");
    expect(url.searchParams.get("api-version")).toBe("2019-08-01");
    expect(url.searchParams.get("resource")).toBe("https://cognitiveservices.azure.com");
    expect(stub.asked[0]?.headers["x-identity-header"]).toBe("hdr-1");
  });

  it("the instance metadata service otherwise: Metadata: true, a user-assigned client id when one is named", async () => {
    const { source, stub } = sourceOf(
      [
        on("GET", "http://169.254.169.254/metadata/identity/oauth2/token", () =>
          Response.json({ access_token: "imds", expires_in: "86399" }),
        ),
      ],
      { entra: { clientId: CLIENT } },
    );

    expect(await source.token()).toBe("imds");

    const url = new URL(stub.asked[0]?.url ?? "");
    expect(url.searchParams.get("api-version")).toBe("2018-02-01");
    expect(url.searchParams.get("client_id")).toBe(CLIENT);
    expect(stub.asked[0]?.headers.metadata).toBe("true");
  });

  it("reads the lifetime from expires_on when expires_in is not there", async () => {
    const clock = newClock();
    const onSeconds = String(Math.floor(clock.now().getTime() / 1000) + 3600);
    const { source, stub } = sourceOf(
      [
        on("GET", "http://169.254.169.254/", () =>
          Response.json({ access_token: "exp-on", expires_on: onSeconds }),
        ),
      ],
      { clock },
    );
    await source.token();

    await clock.advance(milliseconds(55 * 60_000 - 1));
    await source.token();
    expect(stub.asked).toHaveLength(1);
    await clock.advance(milliseconds(1));
    await source.token();
    expect(stub.asked).toHaveLength(2);
  });

  it.each([
    "https://evil.example.com/msi/token",
    "http://169.254.169.254.evil.com/msi",
    "http://10.0.0.5/msi/token",
    "ftp://127.0.0.1/",
  ])("never sends the identity header to %s", async (endpoint) => {
    const { source, stub } = sourceOf([], {
      environment: { IDENTITY_ENDPOINT: endpoint, IDENTITY_HEADER: "hdr-1" },
    });

    await expect(source.token()).rejects.toBeInstanceOf(ConfigError.ModelProvider);
    expect(stub.asked).toHaveLength(0);
  });

  it("accepts a link-local identity endpoint (App Service's own)", async () => {
    const { source } = sourceOf([() => Response.json({ access_token: "ll", expires_in: 3600 })], {
      environment: {
        IDENTITY_ENDPOINT: "http://169.254.129.4:8081/msi/token",
        IDENTITY_HEADER: "h",
      },
    });

    expect(await source.token()).toBe("ll");
  });
});

describe("#1618 AC2: renewal", () => {
  const principal = { clientId: CLIENT, tenantId: TENANT, clientSecret: "s" };

  it("concurrent callers share one exchange, and a token is kept until five minutes before its end", async () => {
    let n = 0;
    const { source, stub, clock } = sourceOf(
      [on("POST", TOKEN_URL, () => token(`t${String((n += 1))}`))],
      {
        entra: principal,
      },
    );

    const all = await Promise.all(Array.from({ length: 10 }, () => source.token()));
    expect(new Set(all)).toEqual(new Set(["t1"]));
    await clock.advance(milliseconds(55 * 60_000 - 1));
    expect(await source.token()).toBe("t1");
    expect(stub.asked).toHaveLength(1);
    await clock.advance(milliseconds(1));
    // renewed behind the token in hand, which still holds
    expect(await source.token()).toBe("t1");
    await settled();
    expect(await source.token()).toBe("t2");
    expect(stub.asked).toHaveLength(2);
  });

  it("rejected(token) while another request is in flight: one new exchange serves every caller", async () => {
    let n = 0;
    const { source, stub } = sourceOf(
      [on("POST", TOKEN_URL, () => token(`t${String((n += 1))}`))],
      {
        entra: principal,
      },
    );
    const stale = await source.token();

    source.rejected(stale);
    const next = await Promise.all([source.token(), source.token(), source.token()]);

    expect(next).toEqual(["t2", "t2", "t2"]);
    expect(stub.asked).toHaveLength(2);
  });

  it("rejected(a token that is not the held one) changes nothing", async () => {
    const { source, stub } = sourceOf([on("POST", TOKEN_URL, () => token("t1"))], {
      entra: principal,
    });
    await source.token();

    source.rejected("another");
    await source.token();

    expect(stub.asked).toHaveLength(1);
  });

  it("keeps a token while it holds when a renewal fails, and fails once it has ended", async () => {
    let healthy = true;
    const { source, clock } = sourceOf(
      [
        on("POST", TOKEN_URL, () =>
          healthy
            ? token("t1")
            : Response.json({ error: "temporarily_unavailable" }, { status: 503 }),
        ),
      ],
      { entra: principal },
    );
    await source.token();
    healthy = false;

    await clock.advance(milliseconds(3600_000 - 1));
    expect(await source.token()).toBe("t1");
    await clock.advance(milliseconds(1));
    // the token endpoint's 503 is its outage: the call fails over
    await expect(source.token()).rejects.toBeInstanceOf(ModelProviderFailureError);
  });
});
