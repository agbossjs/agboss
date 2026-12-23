/**
 * #1626 (ADR-0047): the capability lattice. `eraser` reads and erases and never operates; `admin`
 * holds every capability; roles add up.
 */
import { describe, expect, it } from "vitest";
import {
  CONTROL_PLANE_ROLES,
  effectiveCapabilitiesOf,
  holdsCapability,
  isControlPlaneRole,
  reachesAllTenants,
  reachesTenant,
} from "../../../src/http/control-plane/rbac.js";
import type {
  ControlPlanePrincipal,
  ControlPlaneRole,
} from "../../../src/http/control-plane/types.js";

const capabilities = (...roles: ControlPlaneRole[]): string[] =>
  [...effectiveCapabilitiesOf(new Set(roles))].sort();

const principal = (...roles: ControlPlaneRole[]): ControlPlanePrincipal => ({
  actor: { id: "a" },
  roles: new Set(roles),
  allowedTenants: "all",
});

describe("#1626: effectiveCapabilitiesOf", () => {
  it("gives each role exactly its capabilities", () => {
    expect(capabilities("viewer")).toEqual(["read"]);
    expect(capabilities("operator")).toEqual(["operate", "pause:capability", "read"]);
    expect(capabilities("eraser")).toEqual(["erase", "read"]);
    expect(capabilities("admin")).toEqual([
      "admin",
      "erase",
      "operate",
      "pause:capability",
      "read",
    ]);
  });

  it("an eraser does not operate, and an operator does not erase", () => {
    expect(holdsCapability(principal("eraser"), "operate")).toBe(false);
    expect(holdsCapability(principal("eraser"), "pause:capability")).toBe(false);
    expect(holdsCapability(principal("operator"), "erase")).toBe(false);
    expect(holdsCapability(principal("viewer"), "pause:capability")).toBe(false);
    expect(holdsCapability(principal("operator"), "admin")).toBe(false);
  });

  it("roles add up, and no role is no capability", () => {
    expect(capabilities("eraser", "operator")).toEqual([
      "erase",
      "operate",
      "pause:capability",
      "read",
    ]);
    expect(capabilities()).toEqual([]);
    expect(holdsCapability(principal("admin"), "erase")).toBe(true);
  });

  it("names the four roles and nothing else", () => {
    expect([...CONTROL_PLANE_ROLES].sort()).toEqual(["admin", "eraser", "operator", "viewer"]);
    expect(isControlPlaneRole("admin")).toBe(true);
    expect(isControlPlaneRole("root")).toBe(false);
    expect(isControlPlaneRole("toString")).toBe(false);
    expect(isControlPlaneRole(["admin"])).toBe(false);
    expect(isControlPlaneRole({ toString: () => "admin" })).toBe(false);
    expect(isControlPlaneRole(undefined)).toBe(false);
  });
});

describe("#1626: tenants", () => {
  it("'all' reaches every tenant and all of them; a set only its members", () => {
    expect(reachesTenant("all", "acme")).toBe(true);
    expect(reachesAllTenants("all")).toBe(true);
    expect(reachesTenant(new Set(["acme"]), "acme")).toBe(true);
    expect(reachesTenant(new Set(["acme"]), "other")).toBe(false);
    expect(reachesAllTenants(new Set(["acme"]))).toBe(false);
  });
});
