/**
 * #1616 AC1: `@Application({ queueFairness })` — the balancing defaults to `TenantRoundRobin` with a `tenantContext` and to `Fifo`
 * without; a profile sets it field by field; `[limits.max-concurrent-per-tenant-invalid]` refuses a cap that is no whole number
 * from 1, a balancing that is none of the four, and an instance cap above `executionLimits.maxConcurrentSteps`.
 */
import { describe, expect, it } from "vitest";
import { applicationOf } from "../../../src/application/assemble.js";
import type { ApplicationOptions } from "../../../src/application/application.js";
import { applicationRuleViolations } from "../../../src/application/application-rules.js";
import { limitViolations } from "../../../src/application/limit-rules.js";
import {
  fairQueueViolations,
  queueFairnessOf,
  queueFairnessViolations,
} from "../../../src/application/queue-fairness.js";
import { InjectionToken, provide, type Provider } from "../../../src/components/injection.js";
import { ProfileError } from "../../../src/config/profile-error.js";
import { TenantContext } from "../../../src/flow/context/tenant-context.js";
import { InMemoryChildExecutionQueueRepository } from "../../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryRootExecutionQueueRepository } from "../../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { RootExecutionQueueRepository } from "../../../src/infrastructure/root-execution-queue.repository.js";
import { SqliteChildExecutionQueueRepository } from "../../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { hours, seconds, type Milliseconds } from "../../../src/units/index.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { applicationOn } from "../../infrastructure/contracts/store-kinds.js";
import { QueueBalancingStrategy } from "../../../src/models/index.js";
import { storeClockOf } from "../../helpers/store-clock.js";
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
    expect(
      queueFairnessViolations(
        options({
          executionLimits: { maxConcurrentSteps: -1 },
          queueFairness: { maxConcurrentPerTenantOnInstance: 2 },
        }),
      ),
    ).toEqual([]);
    expect(
      queueFairnessViolations(
        options({
          executionLimits: { maxConcurrentSteps: -1 },
          queueFairness: { maxConcurrentPerTenantOnInstance: 0 },
        }),
      ).map((v) => v.message),
    ).toStrictEqual([
      expect.stringContaining("maxConcurrentPerTenantOnInstance is 0, not a whole number from 1"),
    ]);
    expect(
      queueFairnessViolations(options({ queueFairness: { maxConcurrentPerTenantOnInstance: 2 } })),
    ).toEqual([]);
    const [hinted] = queueFairnessViolations(
      options({ queueFairness: { maxConcurrentPerTenant: 0 } }),
    );
    expect(hinted?.message).toContain(
      "@Application({ queueFairness: { maxConcurrentPerTenant: 2 } })",
    );
  });

  it("names a lookAgainAfter no timer can wait, and accepts a duration up to 24 hours", () => {
    const messageOf = (lookAgainAfter: unknown): string | undefined =>
      queueFairnessViolations(
        options({ queueFairness: { lookAgainAfter: lookAgainAfter as Milliseconds } }),
      )[0]?.message;
    expect(messageOf(0)).toContain("lookAgainAfter is 0 ms, not a duration above 0");
    expect(messageOf(-1)).toContain("lookAgainAfter is -1 ms, not a duration above 0");
    expect(messageOf("5s")).toContain("lookAgainAfter is ");
    expect(messageOf(hours(24) + 1)).toContain("above its largest of 1 day");
    for (const fine of [1, seconds(5), hours(24)]) expect(messageOf(fine)).toBeUndefined();
  });

  it("keeps a declared lookAgainAfter", () => {
    expect(queueFairnessOf(options({ queueFairness: { lookAgainAfter: seconds(2) } }))).toEqual({
      balancing: QueueBalancingStrategy.Fifo,
      lookAgainAfter: seconds(2),
    });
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
      lookAgainAfter: 2_000,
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

/** A root queue written before the fair claim: it takes the parameter and ignores it. */
class PlainRoots extends InMemoryRootExecutionQueueRepository {
  static override readonly claimsFairly = false as never;
}

/** A child queue that says it claims fairly and has no way to mark a waiting parent: a cap would deadlock its trees. */
class HalfFairChildren extends InMemoryChildExecutionQueueRepository {
  static readonly isHalfFair = true;
}
Object.defineProperty(HalfFairChildren.prototype, "markWaitingForChildren", { value: undefined });

describe("#1616 M2: [application.fair-queue-required]", () => {
  const { Fifo, TenantWeighted } = QueueBalancingStrategy;
  const violationsOf = (rest: Partial<ApplicationOptions>, ...providers: Provider[]) =>
    fairQueueViolations(options(rest), providers);

  it("the core's queues keep any share; a store that claims in arrival order is fine when no share is asked", () => {
    const asked = { queueFairness: { balancing: TenantWeighted, maxConcurrentPerTenant: 2 } };
    expect(
      violationsOf(
        asked,
        InMemoryRootExecutionQueueRepository,
        InMemoryChildExecutionQueueRepository,
        SqliteRootExecutionQueueRepository,
        SqliteChildExecutionQueueRepository,
        VirtualClock,
      ),
    ).toEqual([]);
    expect(violationsOf({}, PlainRoots)).toEqual([]);
    expect(
      violationsOf(
        { tenantContext: PlanTenant, queueFairness: { balancing: Fifo } },
        PlainRoots,
        HalfFairChildren,
      ),
    ).toEqual([]);
  });

  it.each([
    [{ queueFairness: { maxConcurrentPerTenant: 2 } }, "asks for maxConcurrentPerTenant:"],
    [
      { queueFairness: { maxConcurrentPerTenantOnInstance: 2 } },
      "asks for maxConcurrentPerTenantOnInstance:",
    ],
    [{ queueFairness: { balancing: TenantWeighted } }, 'asks for balancing: "tenant-weighted":'],
    [
      { tenantContext: PlanTenant },
      'asks for balancing: "tenant-round-robin" (the default with a tenantContext):',
    ],
  ])("a store that does not claim fairly is refused for %o", (rest, asks) => {
    const [found, ...others] = violationsOf(rest, PlainRoots);
    expect(others).toEqual([]);
    expect(found?.code).toBe("application.fair-queue-required");
    expect(found?.nodes).toEqual(["fair-application"]);
    expect(found?.message).toContain("PlainRoots does not claim fairly between tenants");
    expect(found?.message).toContain(asks);
    expect(found?.message).toContain("balancing: QueueBalancingStrategy.Fifo");
  });

  it("joins multiple asks with ' and ', reads useClass providers, and ignores null/primitive useValue", () => {
    const rest = { queueFairness: { balancing: TenantWeighted, maxConcurrentPerTenant: 2 } };
    const rootToken = new InjectionToken<RootExecutionQueueRepository>("root-queue");
    const [found] = violationsOf(rest, provide(rootToken, PlainRoots));
    expect(found?.message).toContain('balancing: "tenant-weighted" and maxConcurrentPerTenant');
    expect(
      violationsOf(
        rest,
        provide(new InjectionToken<null>("null-token"), null),
        provide(new InjectionToken<undefined>("undef-token"), undefined),
        provide(new InjectionToken<string>("str-token"), "not-an-object"),
      ),
    ).toEqual([]);
  });

  it("one that says it does and lacks what a cap needs is refused; so is a store given as a value", () => {
    const rest = { queueFairness: { maxConcurrentPerTenant: 1 } };
    const value = new PlainRoots(
      storeClockOf(new VirtualClock()),
      applicationOn("fair", "w-1"),
      new InMemoryDatabase(),
    );
    expect(violationsOf(rest, HalfFairChildren)).toHaveLength(1);
    expect(violationsOf(rest, provide(RootExecutionQueueRepository, value))).toHaveLength(1);
  });

  it("the assembly refuses the application by its rule", () => {
    const fair = options({ queueFairness: { maxConcurrentPerTenant: 2 }, providers: [PlainRoots] });
    expect(applicationRuleViolations(FairApplication, fair).map((found) => found.code)).toContain(
      "application.fair-queue-required",
    );
  });
});
