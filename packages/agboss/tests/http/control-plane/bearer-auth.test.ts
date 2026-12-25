/**
 * #1626 (AC1, AC2): the static bearer authenticator — a request that names no or a wrong token is
 * refused whatever else it says, the right one is its principal, every configured token is compared.
 */
import { describe, expect, it } from "vitest";
import { resolvedSecret, secret } from "../../../src/environments/secret.js";
import {
  ControlPlaneAuthKind,
  ControlPlaneAuthResult,
} from "../../../src/http/control-plane/auth-result.js";
import { StaticBearerControlPlaneAuthenticator } from "../../../src/http/control-plane/bearer-auth.js";
import { ConfigError } from "../../../src/index.js";
import { bearer, requestWith } from "./jwt-fixture.js";

const env = {
  OPS_TOKEN: "ops-token-value-0123456789-0123456789-0123456789",
  ERASE_TOKEN: "erase-token-value-0123456789-0123456789-0123456789",
  EMPTY: "",
};

const authenticator = (): StaticBearerControlPlaneAuthenticator =>
  new StaticBearerControlPlaneAuthenticator({
    env,
    tokens: [
      {
        token: secret("OPS_TOKEN"),
        actor: { id: "sre-alice", orgId: "ops" },
        roles: ["operator"],
        grants: ["override-assignee"],
        allowedTenants: ["acme"],
      },
      {
        token: secret("ERASE_TOKEN"),
        actor: { id: "dpo-bob" },
        roles: ["eraser"],
        allowedTenants: "all",
      },
    ],
  });

describe("#1626: StaticBearerControlPlaneAuthenticator", () => {
  it("authenticates each token as its own principal", () => {
    const first = authenticator().authenticate(
      bearer("ops-token-value-0123456789-0123456789-0123456789"),
    );
    const second = authenticator().authenticate(
      bearer("erase-token-value-0123456789-0123456789-0123456789"),
    );
    expect(first).toMatchObject({
      kind: ControlPlaneAuthKind.Authenticated,
      principal: {
        actor: { id: "sre-alice", orgId: "ops" },
        roles: new Set(["operator"]),
        grants: new Set(["override-assignee"]),
        allowedTenants: new Set(["acme"]),
      },
    });
    expect(second).toMatchObject({
      kind: ControlPlaneAuthKind.Authenticated,
      principal: { actor: { id: "dpo-bob" }, roles: new Set(["eraser"]), allowedTenants: "all" },
    });
    expect(second).not.toHaveProperty("principal.grants");
  });

  it("answers a request with no credentials 401 with a challenge and nothing else", () => {
    expect(authenticator().authenticate(requestWith())).toEqual({
      kind: ControlPlaneAuthKind.Unauthenticated,
      reason: "authentication is required",
      challenge: 'Bearer realm="agboss-control-plane"',
    });
  });

  it.each([
    ["a wrong token", ["Authorization", "Bearer nope"]],
    [
      "a token with a suffix",
      ["Authorization", "Bearer ops-token-value-0123456789-0123456789-01234567891"],
    ],
    [
      "a token with a prefix",
      ["Authorization", "Bearer 1ops-token-value-0123456789-0123456789-0123456789"],
    ],
    ["another scheme", ["Authorization", "Basic b3BzLXRva2VuLXZhbHVl"]],
    ["no scheme", ["Authorization", "ops-token-value-0123456789-0123456789-0123456789"]],
    ["two spaces", ["Authorization", "Bearer  ops-token-value-0123456789-0123456789-0123456789"]],
    [
      "trailing text",
      ["Authorization", "Bearer ops-token-value-0123456789-0123456789-0123456789 extra"],
    ],
    ["an empty token", ["Authorization", "Bearer "]],
    [
      "a repeated header",
      [
        "Authorization",
        "Bearer ops-token-value-0123456789-0123456789-0123456789",
        "authorization",
        "Bearer ops-token-value-0123456789-0123456789-0123456789",
      ],
    ],
    ["a token with a control character", ["Authorization", "Bearer ops\u0001"]],
  ])("refuses %s as an invalid token, the same way", (_name, headers) => {
    expect(authenticator().authenticate(requestWith(...headers))).toEqual({
      kind: ControlPlaneAuthKind.Unauthenticated,
      reason: "the credentials are not valid",
      challenge: 'Bearer realm="agboss-control-plane", error="invalid_token"',
    });
  });

  it("accepts the scheme in any case", () => {
    const answer = authenticator().authenticate(
      requestWith("authorization", "bEaReR ops-token-value-0123456789-0123456789-0123456789"),
    );
    expect(answer.kind).toBe(ControlPlaneAuthKind.Authenticated);
  });

  it("finds the token wherever it is among many, and none that is not", () => {
    const names = ["T_ONE", "T_TWO", "T_THREE"];
    const many = new StaticBearerControlPlaneAuthenticator({
      env: {
        T_ONE: "one-value-0123456789-0123456789-0123456789",
        T_TWO: "two-value-0123456789-0123456789-0123456789",
        T_THREE: "three-value-0123456789-0123456789-0123456789",
      },
      tokens: names.map((name, index) => ({
        token: secret(name),
        actor: { id: `actor-${String(index)}` },
        roles: ["viewer"],
        allowedTenants: "all",
      })),
    });
    const actors = [
      "one-value-0123456789-0123456789-0123456789",
      "two-value-0123456789-0123456789-0123456789",
      "three-value-0123456789-0123456789-0123456789",
    ].map(
      (token) =>
        (many.authenticate(bearer(token)) as { principal: { actor: { id: string } } }).principal
          .actor.id,
    );
    expect(actors).toEqual(["actor-0", "actor-1", "actor-2"]);
    expect(many.authenticate(bearer("four-value-0123456789-0123456789-0123456789")).kind).toBe(
      ControlPlaneAuthKind.Unauthenticated,
    );
  });

  it("refuses a token shorter than 32 bytes, naming nothing of it", () => {
    const short = (value: string) => () =>
      new StaticBearerControlPlaneAuthenticator({
        env: { SHORT: value },
        tokens: [
          { token: secret("SHORT"), actor: { id: "a" }, roles: ["viewer"], allowedTenants: "all" },
        ],
      });
    expect(short("x".repeat(31))).toThrow("tokens[0].token is shorter than 32 bytes");
    expect(short("x".repeat(31))).toThrow(ConfigError.Option);
    expect(short("x".repeat(32))).not.toThrow();
    expect(short("é".repeat(16))).not.toThrow();
    expect(short("é".repeat(15) + "e")).toThrow("shorter");
    expect(() => short("x".repeat(31))()).not.toThrow(/xxxx/u);
  });

  it("fails the start without a token, with an unset or empty variable, with two equal tokens", () => {
    const actor = { id: "a" };
    const base = { actor, roles: ["viewer"] as const, allowedTenants: "all" } as const;
    expect(() => new StaticBearerControlPlaneAuthenticator({ env, tokens: [] })).toThrow(
      "no token is configured",
    );
    expect(
      () =>
        new StaticBearerControlPlaneAuthenticator({
          env,
          tokens: [{ ...base, token: secret("UNSET") }],
        }),
    ).toThrow("tokens[0].token has no value: the variable UNSET is not set");
    expect(
      () =>
        new StaticBearerControlPlaneAuthenticator({
          env,
          tokens: [{ ...base, token: secret("EMPTY") }],
        }),
    ).toThrow("the variable EMPTY is not set");
    expect(
      () =>
        new StaticBearerControlPlaneAuthenticator({
          env,
          tokens: [
            { ...base, token: secret("OPS_TOKEN") },
            { ...base, token: secret("OPS_TOKEN") },
          ],
        }),
    ).toThrow("two tokens have the same value");
    for (const make of [
      () => new StaticBearerControlPlaneAuthenticator({ env, tokens: [] }),
      () =>
        new StaticBearerControlPlaneAuthenticator({
          env,
          tokens: [{ ...base, token: secret("UNSET") }],
        }),
    ])
      expect(make).toThrow(ConfigError.Option);
    expect(() => new StaticBearerControlPlaneAuthenticator({ env, tokens: [] })).toThrow(
      "[control.bearer-invalid]",
    );
    expect(
      () =>
        new StaticBearerControlPlaneAuthenticator({
          env,
          tokens: [{ ...base, token: secret("UNSET") }],
        }),
    ).toThrow("[control.setting-missing]");
    // a secret already resolved by the application's environment is used as it is: its variable is not read again
    const resolved = new StaticBearerControlPlaneAuthenticator({
      env: {},
      tokens: [
        {
          ...base,
          token: resolvedSecret(
            "NOT_IN_ENV",
            "resolved-token-value-0123456789-0123456789-0123456789",
          ) as never,
        },
      ],
    });
    expect(
      resolved.authenticate(bearer("resolved-token-value-0123456789-0123456789-0123456789")).kind,
    ).toBe(ControlPlaneAuthKind.Authenticated);
  });

  it("fails the start for a principal that cannot be admitted, naming no token", () => {
    const token = secret("OPS_TOKEN");
    const make = (entry: object): unknown =>
      new StaticBearerControlPlaneAuthenticator({
        env,
        tokens: [{ token, actor: { id: "a" }, roles: ["viewer"], allowedTenants: "all", ...entry }],
      });
    expect(() => make({ roles: [] })).toThrow(ConfigError.Option);
    expect(() => make({ actor: { id: "" } })).toThrow("[control.principal-invalid]");
    expect(() => make({ allowedTenants: [] })).toThrow(
      'tokens[0].allowedTenants must be "all" or a list of tenant ids',
    );
    expect(() => make({ allowedTenants: [" x"] })).toThrow("allowedTenants");
    expect(() => make({ allowedTenants: ["acme", " x"] })).toThrow("allowedTenants");
    expect(() => make({ allowedTenants: ["acme", "beta"] })).not.toThrow();
    try {
      make({ roles: [] });
    } catch (error) {
      expect(String(error)).not.toContain("ops-token-value-0123456789-0123456789-0123456789");
    }
    expect(ControlPlaneAuthResult.forbidden("x").kind).toBe(ControlPlaneAuthKind.Forbidden);
  });
});
