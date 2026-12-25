/**
 * #1626: an authenticator's answer is built only by `ControlPlaneAuthResult` — branded, frozen, a
 * principal that holds no role or no tenant is not admitted (fail closed).
 */
import { describe, expect, it } from "vitest";
import {
  ControlPlaneAuthKind,
  ControlPlaneAuthResult,
  isControlPlaneAuthResult,
} from "../../../src/http/control-plane/auth-result.js";
import { ConfigError } from "../../../src/index.js";

const principal = {
  actor: { id: "sre-alice", orgId: "ops" },
  roles: new Set(["admin"] as const),
  allowedTenants: "all",
} as const;

describe("#1626: ControlPlaneAuthResult", () => {
  it("authenticated carries a frozen copy of the principal", () => {
    const roles = new Set(["viewer"] as const);
    const tenants = new Set(["acme"]);
    const result = ControlPlaneAuthResult.authenticated({
      actor: { id: "a" },
      roles,
      allowedTenants: tenants,
    });
    tenants.add("other");
    expect(result.kind).toBe(ControlPlaneAuthKind.Authenticated);
    expect(result.principal.allowedTenants).toEqual(new Set(["acme"]));
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.principal)).toBe(true);
    expect(Object.isFrozen(result.principal.actor)).toBe(true);
    expect(result.principal.roles).not.toBe(roles);
    expect(ControlPlaneAuthResult.authenticated(principal).principal.allowedTenants).toBe("all");
    expect(ControlPlaneAuthResult.authenticated(principal).principal).not.toHaveProperty("grants");
    const grants = new Set(["override-assignee"] as const);
    const granted = ControlPlaneAuthResult.authenticated({ ...principal, grants });
    grants.clear();
    expect(granted.principal.grants).toEqual(new Set(["override-assignee"]));
  });

  it("unauthenticated and forbidden carry the reason, and a challenge when given", () => {
    const challenge = 'Bearer realm="x"';
    expect(ControlPlaneAuthResult.unauthenticated("no", { challenge })).toEqual({
      kind: ControlPlaneAuthKind.Unauthenticated,
      reason: "no",
      challenge,
    });
    expect(ControlPlaneAuthResult.unauthenticated("no")).not.toHaveProperty("challenge");
    expect(ControlPlaneAuthResult.forbidden("never")).toEqual({
      kind: ControlPlaneAuthKind.Forbidden,
      reason: "never",
    });
    expect(Object.isFrozen(ControlPlaneAuthResult.forbidden("x"))).toBe(true);
    expect(Object.isFrozen(ControlPlaneAuthResult.unauthenticated("x"))).toBe(true);
  });

  it("only what the builders made is an answer", () => {
    expect(isControlPlaneAuthResult(ControlPlaneAuthResult.forbidden("x"))).toBe(true);
    expect(isControlPlaneAuthResult(ControlPlaneAuthResult.authenticated(principal))).toBe(true);
    expect(isControlPlaneAuthResult({ kind: ControlPlaneAuthKind.Authenticated, principal })).toBe(
      false,
    );
    expect(isControlPlaneAuthResult(undefined)).toBe(false);
    expect(isControlPlaneAuthResult(null)).toBe(false);
    expect(isControlPlaneAuthResult("authenticated")).toBe(false);
  });

  it.each([
    ["an actor that is no key", { ...principal, actor: { id: " bad " } }, "actor's id"],
    ["an empty actor id", { ...principal, actor: { id: "" } }, "actor's id"],
    ["an orgId that is no key", { ...principal, actor: { id: "a", orgId: "x\u0000" } }, "orgId"],
    ["no role", { ...principal, roles: new Set<never>() }, "no role"],
    ["an unknown role", { ...principal, roles: new Set(["root"] as never) }, "unknown role"],
    [
      "a grant of a role's capability",
      { ...principal, grants: new Set(["erase"]) },
      "unknown grant",
    ],
    ["no tenant", { ...principal, allowedTenants: new Set<string>() }, "allowedTenants"],
  ])("refuses %s, naming nothing of its value", (_name, bad, text) => {
    const attempt = (): unknown => ControlPlaneAuthResult.authenticated(bad as never);
    expect(attempt).toThrow(ConfigError.Option);
    expect(attempt).toThrow(text);
    expect(attempt).toThrow("[control.principal-invalid]");
  });
});
