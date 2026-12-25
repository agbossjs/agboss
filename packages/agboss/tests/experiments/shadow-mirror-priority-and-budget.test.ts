/**
 * #1665 AC3: three shadow mirrors beside live customer traffic, on the real provider client — the shadows are shed first when the
 * provider answers 429 or is 85 % busy, no live call is limited or slowed for them, and what they spend never touches the tenant's
 * tight budget.
 */
import { afterEach, describe, expect, it } from "vitest";
import { counterOf } from "../../src/budgets/budget-check.js";
import { BudgetPeriod, BudgetScope } from "../../src/budgets/budget.js";
import { applicationOf } from "../../src/application/assemble.js";
import { buildApplication, type BuiltApplication } from "../../src/application/create-app.js";
import { experimentsOfApp } from "../../src/application/remembered-experiments.js";
import { shadowScopeOf } from "../../src/experiments/shadow-run.js";
import { ExperimentMode } from "../../src/experiments/types.js";
import { CostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { RateLimitRepository } from "../../src/infrastructure/rate-limit.repository.js";
import { ReflectionRollupRepository } from "../../src/infrastructure/reflection-rollup.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import type { ProviderFetch } from "../../src/models/resilient-fetch.js";
import { SHADOW_BUDGET } from "../../src/run/open-budgets.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { SequentialIdGenerator } from "../../src/testing/id-generator.js";
import { minutes } from "../../src/units/index.js";
import { collect, instanceMeter } from "../metrics/support/metric-reader.js";
import { completion } from "../models/stub.js";
import { MirroredApplication, MirroredStart } from "./fixtures/shadow-app/shadow.application.js";

const TENANT = "acme";
const VARIANTS = ["one", "two", "three"] as const;
const SHADOW_MODELS = VARIANTS.map((name) => `mirrored/shadow-${name}`);
const MODELS = ["mirrored/live", ...SHADOW_MODELS];
const DROPPED = "agboss.instance.experiments.shadow_dropped";

const built: BuiltApplication[] = [];

afterEach(async () => {
  await Promise.all(built.splice(0).map(({ app }) => app.close()));
});

/** A provider that answers the live model, and the shadows' as `shadowStatus` says; it lists the models it was asked for. */
function provider() {
  const asked: string[] = [];
  const state = { shadowStatus: 200 };
  const fetch: ProviderFetch = (_input, init) => {
    const { model } = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
      readonly model?: string;
    };
    if (model === undefined)
      return Promise.resolve(Response.json({ data: MODELS.map((id) => ({ id })) }));
    asked.push(model);
    const status = SHADOW_MODELS.includes(model) ? state.shadowStatus : 200;
    return Promise.resolve(
      Response.json(status === 200 ? completion("done").body : {}, { status }),
    );
  };
  return { asked, state, fetch };
}

async function mirrored() {
  const clock = new VirtualClock();
  const { asked, state, fetch } = provider();
  const meter = instanceMeter();
  const database = new InMemoryDatabase();
  let asks = 0;
  const instance = await buildApplication(
    await applicationOf(MirroredApplication, {}),
    { processEnv: {}, providerFetch: fetch, meterProvider: meter.provider },
    {
      ...{ instanceId: "instance-1", database, clock },
      idGenerator: new SequentialIdGenerator(),
    },
  );
  built.push(instance);
  const { app } = instance;
  const experiments = experimentsOfApp(app);
  const container = instance.workflows[0]?.deps.container;
  if (experiments === undefined || container === undefined) throw new Error("it is built");
  const { experimentId } = await experiments.service.create({
    name: "shadows",
    workflow: "mirrored-workflow",
    tenantScope: TENANT,
    mode: ExperimentMode.ShadowMirror,
    control: { profile: "dev" },
    variants: VARIANTS.map((name) => ({ variantId: name, profile: name, weightBps: 10_000 })),
    guardrails: {},
    criteria: {},
  });
  const rootQueue = container.get(RootExecutionQueueRepository);
  const rateLimits = container.get(RateLimitRepository);
  const costLedger = container.get(CostLedgerRepository);
  const spentOf = async (record: Parameters<typeof counterOf>[0]): Promise<number> =>
    (await costLedger.findUsageByCounter(counterOf(record, clock.now()))).spent;
  return {
    ...{ asked, state, rateLimits },
    /** Asks a live question and waits until it and its mirrors are over. */
    ask: async (): Promise<string | undefined> => {
      const { executionId } = await app.enqueue(MirroredStart, { text: "hi" } as never, {
        tenant: { tenantId: TENANT },
      });
      asks += 1;
      await expect
        .poll(() => {
          const rows = [...database.rootQueue.values()];
          const over = rows.filter((row) => row.endedAt !== undefined);
          return [rows.length, over.length];
        })
        // the live root and its three mirrors, all over
        .toEqual([asks * 4, asks * 4]);
      return (await rootQueue.findByTenantIdAndExecutionId(TENANT, executionId))?.status;
    },
    /** The shadows nobody compares, as the status shows them, and the runs and failures counted for the variants. */
    counted: async () => {
      const { notCompared } = await app.experiments.status(experimentId);
      const buckets = await container
        .get(ReflectionRollupRepository)
        .queryBuckets({ experimentId, scope: "shadow-only" });
      const runs = buckets.reduce((sum, one) => sum + one.totalRuns + one.failedRuns, 0);
      return { notCompared, runs };
    },
    tenantSpent: () =>
      spentOf({
        budget: { name: "mirrored-tenant-budget" },
        ...{ scope: BudgetScope.Tenant, period: BudgetPeriod.Day, key: TENANT },
      }),
    shadowSpent: (variantId: string) =>
      spentOf({
        budget: { name: SHADOW_BUDGET },
        scope: BudgetScope.Execution,
        key: shadowScopeOf({ experimentId, variantId }),
      }),
    dropped: async () =>
      Object.fromEntries(
        ((await collect(meter)).get(DROPPED)?.points ?? []).map(({ attributes, value }) => [
          String(attributes.reason),
          value,
        ]),
      ),
  };
}

const shadowsIn = (asked: readonly string[]) =>
  asked.filter((model) => SHADOW_MODELS.includes(model)).sort();

describe("#1665 AC3: shadow mirrors beside live traffic", () => {
  it("each mirror runs its own profile and spends in its own scope: the tenant's $0.10 pays for live calls only", async () => {
    const { ask, asked, tenantSpent, shadowSpent } = await mirrored();

    // five live calls are the whole budget; with the fifteen shadow calls charged, the second would be refused
    for (let live = 0; live < 5; live += 1) expect(await ask()).toBe("answered");

    expect(shadowsIn(asked)).toHaveLength(15);
    expect(await tenantSpent()).toBeCloseTo(0.1);
    for (const variant of VARIANTS) expect(await shadowSpent(variant)).toBeCloseTo(0.1);
  });

  it("a 429 of the shadows sheds each at once — one request, no retry — and limits no live call", async () => {
    const { ask, asked, state, tenantSpent, dropped, counted } = await mirrored();
    state.shadowStatus = 429;

    expect(await ask()).toBe("answered");
    expect(shadowsIn(asked)).toEqual([...SHADOW_MODELS].sort());
    expect(await dropped()).toEqual({ rate_limit: 3 });
    // counted apart, by their reason: a busy provider is no failure of a variant
    await expect.poll(counted).toEqual({
      notCompared: [...VARIANTS]
        .sort()
        .map((variantId) => ({ variantId, reason: "rate_limit", shadows: 1 })),
      runs: 0,
    });

    // the clock stands still: a queue paused, or a breaker opened, by the shadows' 429 would hold this one
    expect(await ask()).toBe("answered");
    expect(asked.filter((model) => model === "mirrored/live")).toHaveLength(2);
    expect(await tenantSpent()).toBeCloseTo(0.04);
  });

  it("at 85 % of the provider's concurrency no shadow call is sent, and the live one is", async () => {
    const { ask, asked, rateLimits, shadowSpent, dropped } = await mirrored();
    for (let busy = 0; busy < 17; busy += 1)
      await rateLimits.acquire("mirrored-model-provider:slots", 20, minutes(5));

    expect(await ask()).toBe("answered");

    expect(asked).toEqual(["mirrored/live"]);
    expect(await dropped()).toEqual({ rate_limit: 3 });
    for (const variant of VARIANTS) expect(await shadowSpent(variant)).toBe(0);
  });
});
