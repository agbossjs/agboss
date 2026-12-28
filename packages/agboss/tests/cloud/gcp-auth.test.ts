/**
 * #1618: Google tokens with no SDK for `GcpAuth` — a service-account key (a signed assertion for the scopes
 * asked, as `VertexGeminiDriver`'s) and the identity the metadata server gives GKE and Compute Engine.
 */
import { ModelProviderFailureError } from "../../src/models/transport/failure-error.js";
import { verify } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { GcpTokenSource, type GcpTokenSourceOptions } from "../../src/cloud/gcp-auth.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { milliseconds } from "../models/time.js";
import { PUBLIC_KEY, TOKEN_URL, serviceAccountJson } from "../models/gemini/gemini.fixture.js";
import { newClock, on, routed, type Route } from "./cloud.fixture.js";

/** Lets an exchange started behind a caller finish: a few turns of the event loop. */
const settled = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) await nextTurn();
};

const ok = (value: string, expiresIn = 3600): Response =>
  Response.json({ access_token: value, expires_in: expiresIn, token_type: "Bearer" });

function sourceOf(routes: readonly Route[], auth: GcpTokenSourceOptions["auth"]) {
  const clock = newClock();
  const stub = routed(...routes);
  return { source: new GcpTokenSource({ auth, fetch: stub.fetch, clock }), clock, stub };
}

/** The claims of the assertion a request sent, its signature checked against the test key. */
function claimsOf(body: string): Record<string, unknown> {
  const assertion = new URLSearchParams(body).get("assertion") ?? "";
  const [header, claims, signature] = assertion.split(".");
  expect(
    verify(
      "RSA-SHA256",
      Buffer.from(`${header ?? ""}.${claims ?? ""}`),
      PUBLIC_KEY,
      Buffer.from(signature ?? "", "base64url"),
    ),
  ).toBe(true);
  return JSON.parse(Buffer.from(claims ?? "", "base64url").toString()) as Record<string, unknown>;
}

describe("#1618: GcpAuth.serviceAccount", () => {
  it("signs an assertion for the scopes it is given, space-separated, and exchanges it at the token URL", async () => {
    const { source, stub } = sourceOf([on("POST", TOKEN_URL, () => ok("sa-token"))], {
      kind: "service-account",
      credentials: serviceAccountJson(),
      tokenUrl: TOKEN_URL,
      scopes: [
        "https://www.googleapis.com/auth/devstorage.read_only",
        "https://www.googleapis.com/auth/pubsub",
      ],
    });

    expect(await source.token()).toBe("sa-token");

    expect(claimsOf(stub.asked[0]?.body ?? "")).toMatchObject({
      scope:
        "https://www.googleapis.com/auth/devstorage.read_only https://www.googleapis.com/auth/pubsub",
      aud: TOKEN_URL,
    });
  });

  it("defaults to the cloud-platform scope and the key's own token_uri", async () => {
    const { source, stub } = sourceOf(
      [on("POST", "https://oauth2.googleapis.com/token", () => ok("x"))],
      {
        kind: "service-account",
        credentials: serviceAccountJson(),
      },
    );

    await source.token();

    expect(claimsOf(stub.asked[0]?.body ?? "").scope).toBe(
      "https://www.googleapis.com/auth/cloud-platform",
    );
  });

  it("fails where it is made on a malformed key, naming the field, and on an http token URL", () => {
    expect(
      () => new GcpTokenSource({ auth: { kind: "service-account", credentials: "{nope" }, fetch }),
    ).toThrow(ConfigError.ModelProvider);
    expect(
      () =>
        new GcpTokenSource({
          auth: {
            kind: "service-account",
            credentials: serviceAccountJson(),
            tokenUrl: "http://token.test",
          },
          fetch,
        }),
    ).toThrow(/https/);
  });

  it("drops a token the API refused: the next ask exchanges again", async () => {
    let n = 0;
    const { source, stub } = sourceOf([on("POST", TOKEN_URL, () => ok(`t${String((n += 1))}`))], {
      kind: "service-account",
      credentials: serviceAccountJson(),
      tokenUrl: TOKEN_URL,
    });
    const stale = await source.token();

    source.rejected(stale);

    expect(await source.token()).toBe("t2");
    expect(stub.asked).toHaveLength(2);
  });
});

describe("#1618: GcpAuth.workloadIdentity", () => {
  const BASE = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts";

  it("reads the default account's token from the metadata server with Metadata-Flavor: Google", async () => {
    const { source, stub } = sourceOf([on("GET", `${BASE}/default/token`, () => ok("wi-token"))], {
      kind: "workload-identity",
    });

    expect(await source.token()).toBe("wi-token");

    expect(stub.asked[0]?.headers["metadata-flavor"]).toBe("Google");
    expect(new URL(stub.asked[0]?.url ?? "").searchParams.get("scopes")).toBe(
      "https://www.googleapis.com/auth/cloud-platform",
    );
  });

  it("asks for a named account and its scopes", async () => {
    const { source, stub } = sourceOf(
      [on("GET", `${BASE}/svc@proj.iam.gserviceaccount.com/token`, () => ok("named"))],
      {
        kind: "workload-identity",
        serviceAccountEmail: "svc@proj.iam.gserviceaccount.com",
        scopes: ["a", "b"],
      },
    );

    expect(await source.token()).toBe("named");
    expect(new URL(stub.asked[0]?.url ?? "").searchParams.get("scopes")).toBe("a,b");
  });

  it("refuses an account name that would change the URL, sending nothing", async () => {
    const { source, stub } = sourceOf([], {
      kind: "workload-identity",
      serviceAccountEmail: "x/../../y?z",
    });

    await expect(source.token()).rejects.toThrow(/serviceAccountEmail/);
    expect(stub.asked).toHaveLength(0);
  });

  it("renews five minutes early, single-flight, and says what the server answered when it refuses", async () => {
    let n = 0;
    let down = false;
    const { source, stub, clock } = sourceOf(
      [
        on("GET", BASE, () =>
          down ? new Response("no", { status: 503 }) : ok(`m${String((n += 1))}`),
        ),
      ],
      { kind: "workload-identity" },
    );

    expect(new Set(await Promise.all([source.token(), source.token()]))).toEqual(new Set(["m1"]));
    await clock.advance(milliseconds(55 * 60_000));
    // renewed behind the token in hand, which still holds
    expect(await source.token()).toBe("m1");
    await settled();
    expect(await source.token()).toBe("m2");
    expect(stub.asked).toHaveLength(2);
    down = true;
    await clock.advance(milliseconds(3600_000));
    const outage = (await source.token().catch((error: unknown) => error)) as Error;
    expect(outage).toBeInstanceOf(ModelProviderFailureError);
    expect((outage.cause as Error).message).toBe("Google's metadata server answered 503");
  });

  it.each([{}, { access_token: "x" }, { access_token: "x", expires_in: -1 }])(
    "refuses a metadata answer that is no usable token: %j",
    async (body) => {
      const { source } = sourceOf([on("GET", BASE, () => Response.json(body))], {
        kind: "workload-identity",
      });

      await expect(source.token()).rejects.toThrow(/no usable token/);
    },
  );
  it.each(["invalid_grant", "invalid_client"])(
    "calls keyRefused when the token endpoint refuses the key with %s",
    async (error) => {
      let refused = 0;
      const clock = newClock();
      const stub = routed(
        on("POST", "https://oauth2.googleapis.com/token", () =>
          Response.json({ error, error_description: "key disabled" }, { status: 400 }),
        ),
      );
      const source = new GcpTokenSource({
        auth: { kind: "service-account", credentials: serviceAccountJson() },
        fetch: stub.fetch,
        clock,
        keyRefused: () => {
          refused += 1;
        },
      });

      await expect(source.token()).rejects.toThrow(error);
      expect(refused).toBe(1);
    },
  );
});
