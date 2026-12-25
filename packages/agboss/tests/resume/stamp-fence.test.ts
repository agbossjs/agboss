import { describe, expect, it } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { refusedUnlessHeld, type LeaseRowSeen } from "../../src/infrastructure/stamp-fence.js";

/** #1614: which lease row lets a build's stamp through; the stores' own cases (`executionRecordLeaseContract`) prove it over real leases. */
const TREE = { tenantId: "desk one", rootExecutionId: "run:1" };
const NOW = 1_000;
const row = (seen: Partial<LeaseRowSeen> = {}): LeaseRowSeen => ({
  token: 3,
  isReleased: false,
  expiresAt: NOW + 1,
  ...seen,
});
const checked = (token: number, seen: LeaseRowSeen | undefined) => () => {
  refusedUnlessHeld(TREE, token, seen, NOW);
};

describe("#1614 the lease row a stamp is checked against", () => {
  it("lets through only the row's own token, held and not expired", () => {
    expect(checked(3, row())).not.toThrow();
  });

  it.each([
    ["a token below the row's: taken over", 2, row(), 3],
    ["a token above the row's: a row that lags", 4, row(), 3],
    ["a lease at its expiry", 3, row({ expiresAt: NOW }), 3],
    ["a released lease", 3, row({ isReleased: true }), 3],
    ["no row at all", 3, undefined, undefined],
  ])("refuses %s, naming the scope and both tokens", (_what, token, seen, observedToken) => {
    expect(checked(token, seen)).toThrow(ExecutionError.Fenced);
    expect(checked(token, seen)).toThrow(
      expect.objectContaining({ scopeKey: "desk%20one:run%3A1", token, observedToken }),
    );
  });
});
