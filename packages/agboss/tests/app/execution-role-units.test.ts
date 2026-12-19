/**
 * #1614 AC1: what each execution role does — the three questions the instance asks of its role, one answer per role.
 */
import { describe, expect, it } from "vitest";
import {
  beatsLiveness,
  DEFAULT_EXECUTION_ROLE,
  ExecutionRole,
  runsBackground,
  runsForeground,
} from "../../src/app/execution-role.js";
import { assertMayUnpause } from "../../src/app/role-refusal.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";

const ROLES = Object.values(ExecutionRole);

describe("#1614 AC1: the questions an instance asks of its role", () => {
  it("AC1: the default role is every duty", () => {
    expect(DEFAULT_EXECUTION_ROLE).toBe(ExecutionRole.All);
  });

  it("AC1: only All and Worker run the background loops", () => {
    expect(ROLES.map((role) => [role, runsBackground(role)])).toEqual([
      [ExecutionRole.All, true],
      [ExecutionRole.Ingress, false],
      [ExecutionRole.Api, false],
      [ExecutionRole.Worker, true],
    ]);
  });

  it("AC1: every role but Ingress runs an execution in its process and beats a liveness row", () => {
    expect(ROLES.map((role) => [role, runsForeground(role), beatsLiveness(role)])).toEqual([
      [ExecutionRole.All, true, true],
      [ExecutionRole.Ingress, false, false],
      [ExecutionRole.Api, true, true],
      [ExecutionRole.Worker, true, true],
    ]);
  });

  it("AC1: app.unpause is refused on Ingress with the role and the operation, allowed on the others and by default", () => {
    expect(() => {
      assertMayUnpause(ExecutionRole.Ingress);
    }).toThrow(ExecutionError.RoleForbidden);
    try {
      assertMayUnpause(ExecutionRole.Ingress);
    } catch (error) {
      expect(error).toMatchObject({ role: ExecutionRole.Ingress, operation: "unpause" });
    }
    for (const role of [undefined, ExecutionRole.All, ExecutionRole.Api, ExecutionRole.Worker])
      expect(() => {
        assertMayUnpause(role);
      }).not.toThrow();
  });
});
