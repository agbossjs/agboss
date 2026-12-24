/**
 * #1616 AC1: `@Application({ queueFairness })` — the balancing defaults to `TenantRoundRobin` with a `tenantContext` and to `Fifo`
 * without; a profile sets it field by field; `[limits.max-concurrent-per-tenant-invalid]` refuses a cap that is no whole number
 * from 1, a balancing that is none of the four, and an instance cap above `executionLimits.maxConcurrentSteps`.
 */
import { describe, expect, it } from "vitest";
import { applicationOf } from "../../../src/application/assemble.js";
import type { ApplicationOptions } from "../../../src/application/application.js";
import { limitViolations } from "../../../src/application/limit-rules.js";
import {
  queueFairnessOf,
  queueFairnessViolations,
} from "../../../src/application/queue-fairness.js";
import { ProfileError } from "../../../src/config/profile-error.js";
import { TenantContext } from "../../../src/flow/context/tenant-context.js";
import { QueueBalancingStrategy } from "../../../src/models/index.js";
import { FairApplication } from "../../config/fixtures/fairness-app/fairness.application.js";

const options = (rest: Partial<ApplicationOptions>): ApplicationOptions => ({
  name: "fair-application",
  version: "1.0.0",
  workflows: [],
  ...rest,
});

class PlanTenant extends TenantContext {}

const CODE = "limits.max-concurrent-per-tenant-invalid";

describe("#1616 AC1: the defaults", () => {
  it("round-robin between tenants when the application declares a tenantContext, arrival order when not", () => {
    expect(queueFairnessOf(options({ tenantContext: PlanTenant })).balancing).toBe(
      QueueBalancingStrategy.TenantRoundRobin,
    );
    expect(queueFairnessOf(options({})).balancing).toBe(QueueBalancingStrategy.Fifo);
  });

  it("keeps what is declared, and leaves a cap out when none is declared", () => {
    expect(queueFairnessOf(options({}))).toEqual({ balancing: QueueBalancingStrategy.Fifo });
    expect(
      queueFairnessOf(
        options({
          tenantContext: PlanTenant,
          queueFairness: {
            balancing: QueueBalancingStrategy.TenantWeighted,
            maxConcurrentPerTenant: 3,
            maxConcurrentPerTenantOnInstance: 2,
          },
        }),
      ),
    ).toEqual({
      balancing: QueueBalancingStrategy.TenantWeighted,
      maxConcurrentPerTenant: 3,
      maxConcurrentPerTenantOnInstance: 2,
    });
  });
});

describe("#1616 AC1: [limits.max-concurrent-per-tenant-invalid]", () => {
  it("finds nothing in a declaration within its range, nor without one", () => {
    expect(queueFairnessViolations(options({}))).toEqual([]);
    expect(
      limitViolations(
        options({
          executionLimits: { maxConcurrentSteps: 4 },
          queueFairness: { maxConcurrentPerTenant: 1, maxConcurrentPerTenantOnInstance: 4 },
        }),
      ),
    ).toEqual([]);
    // the instance cap is checked against a step cap only when there is one
    expect(
      queueFairnessViolations(options({ queueFairness: { maxConcurrentPerTenantOnInstance: 99 } })),
    ).toEqual([]);
  });

  it("names a cluster cap that is no whole number from 1, with its value", () => {
    for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const [found, ...rest] = queueFairnessViolations(
        options({ queueFairness: { maxConcurrentPerTenant: value } }),
      );
      expect(rest).toEqual([]);
      expect(found?.code).toBe(CODE);
      expect(found?.message).toContain(
        `maxConcurrentPerTenant is ${String(value)}, not a whole number from 1`,
      );
      expect(found?.nodes).toEqual(["fair-application"]);
    }
  });

  it("names an instance cap that is no whole number from 1", () => {
    const [found, ...rest] = queueFairnessViolations(
      options({ queueFairness: { maxConcurrentPerTenantOnInstance: 0 } }),
    );
    expect(rest).toEqual([]);
    expect(found?.message).toContain(
      "maxConcurrentPerTenantOnInstance is 0, not a whole number from 1",
    );
  });

  it("refuses an instance cap above the step cap, and accepts one equal to it", () => {
    const [found, ...rest] = queueFairnessViolations(
      options({
        executionLimits: { maxConcurrentSteps: 3 },
        queueFairness: { maxConcurrentPerTenantOnInstance: 4 },
      }),
    );
    expect(rest).toEqual([]);
    expect(found?.message).toContain(
      "maxConcurrentPerTenantOnInstance is 4, above executionLimits.maxConcurrentSteps 3",
    );
    expect(
      queueFairnessViolations(
        options({
          executionLimits: { maxConcurrentSteps: 4 },
          queueFairness: { maxConcurrentPerTenantOnInstance: 4 },
        }),
      ),
    ).toEqual([]);
  });

  it("names every problem, and a balancing that is none of the strategies", () => {
    const found = queueFairnessViolations(
      options({
        queueFairness: {
          balancing: "random" as never,
          maxConcurrentPerTenant: 0,
          maxConcurrentPerTenantOnInstance: -2,
        },
      }),
    );
    expect(found).toHaveLength(3);
    expect(found[0]?.message).toContain("balancing is random, not a QueueBalancingStrategy");
  });

  it("is part of the application's limits", () => {
    expect(
      limitViolations(options({ queueFairness: { maxConcurrentPerTenant: 0 } })).map(
        ({ code }) => code,
      ),
    ).toEqual([CODE]);
  });
});

describe("#1616 AC1: profiles", () => {
  it("an application with no profile that says anything keeps what it declared", async () => {
    const app = await applicationOf(FairApplication);
    expect(app.queueFairness).toEqual({
      balancing: QueueBalancingStrategy.Fifo,
      maxConcurrentPerTenantOnInstance: 2,
    });
  });

  it("a profile sets fields over the declared ones, one field at a time", async () => {
    const app = await applicationOf(FairApplication, { profile: "weighted" });
    expect(app.queueFairness).toEqual({
      balancing: QueueBalancingStrategy.TenantWeighted,
      maxConcurrentPerTenant: 3,
      maxConcurrentPerTenantOnInstance: 2,
    });
  });

  it("a later profile wins per field and leaves the others of the earlier ones", async () => {
    const app = await applicationOf(FairApplication, { profile: ["weighted", "later"] });
    expect(app.queueFairness).toEqual({
      balancing: QueueBalancingStrategy.TenantWeighted,
      maxConcurrentPerTenant: 5,
      maxConcurrentPerTenantOnInstance: 2,
    });
  });

  it("a profile's undefined cap says nothing: the declared cap and an earlier profile's stay", async () => {
    const app = await applicationOf(FairApplication, { profile: ["weighted", "unset"] });
    expect(app.queueFairness).toEqual({
      balancing: QueueBalancingStrategy.TenantLeastInFlight,
      maxConcurrentPerTenant: 3,
      maxConcurrentPerTenantOnInstance: 2,
    });
  });

  it("a .config.yaml holds the same constants", async () => {
    const app = await applicationOf(FairApplication, { profile: "constants" });
    expect(app.queueFairness).toEqual({
      balancing: QueueBalancingStrategy.TenantLeastInFlight,
      maxConcurrentPerTenant: 2,
      maxConcurrentPerTenantOnInstance: 2,
    });
  });

  it("a cap no worker can run with is refused at the assembly by its rule, whichever profile gave it", async () => {
    await expect(applicationOf(FairApplication, { profile: "zero" })).rejects.toThrow(
      /maxConcurrentPerTenant is 0, not a whole number from 1/,
    );
  });

  it("an empty queueFairness is refused as a profile (give at least one setting)", async () => {
    await expect(applicationOf(FairApplication, { profile: "empty" })).rejects.toBeInstanceOf(
      ProfileError,
    );
  });
});
