/**
 * #1850 — a root's own charge is run again after its instance was lost, and the provider refuses it. Only a lost run that had
 * recorded its charge is known by that refusal; one that had not reached it may have done something else, so the tree is held.
 */
import { afterEach, beforeEach, describe, expect } from "vitest";
import { Application } from "../../src/application/application.js";
import { HoldReason } from "../../src/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { TestConcurrency, testWith, type TestLeases } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { ThreadStatus } from "../../src/turns/status-transition.js";
import { hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import {
  ChargingWorkflow,
  ChargingWorkflowStart,
  direct,
  resetDirect,
} from "./fixtures/called-effects.workflow.js";
import { instance, settle } from "./fixtures/fence-takeover.js";
import { gateway, letChargesGo, resetGateway } from "./fixtures/payment-gateway.js";

@Application({
  name: "called-effects-application",
  version: "1.0.0",
  workflows: [ChargingWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(1) },
})
class CalledEffectsApplication {}

const test = testWith(CalledEffectsApplication, {
  instances: 2,
  concurrency: TestConcurrency.Real,
});
const THREAD = "t-called-effects";

interface World {
  readonly apps: readonly TestApp[];
  readonly clock: VirtualClock;
  readonly leases: TestLeases;
}

beforeEach(() => {
  resetGateway();
  resetDirect();
});

afterEach(() => {
  letChargesGo();
  for (const letGo of direct.stopped) letGo();
});

/** The first instance is lost once `isThere`; the provider refuses the charge of the second, and the tree comes to rest. */
async function lostThenRefused(
  { apps, clock, leases }: World,
  isThere: () => boolean,
): Promise<TestApp> {
  const [first, second] = [instance(apps, 0), instance(apps, 1)];
  await Promise.all([first.ready(), second.ready()]);
  const item = { name: "item-1", delay: 0, outcome: "ok" };
  execute(first, ChargingWorkflowStart, item, { threadId: THREAD }).catch(() => undefined);
  await until(isThere, "the step under way");
  leases.freeze(first);
  gateway.failNext = 1;
  await until(async () => {
    await clock.advance(seconds(5));
    await settle();
    const last = (await second.getStatusHistory(THREAD)).at(-1)?.toStatus;
    return last === ThreadStatus.Held || last === ThreadStatus.Failed;
  }, "the tree held or failed");
  expect(gateway.failNext).toBe(0);
  return second;
}

describe("#1850: a charge refused in the second run", () => {
  test("the lost run had not reached its charge: held, what else it did is not known", async ({
    apps,
    clock,
    leases,
  }) => {
    direct.stops = 1;
    const isStopped = () => direct.stopped.length === 1;
    const second = await lostThenRefused({ apps, clock, leases }, isStopped);

    const { items } = await second.listHeld({ threadId: THREAD });
    expect(items).toMatchObject([
      {
        reason: HoldReason.EffectOutcomeUnknown,
        unknownEffects: [{ name: "charge-item-action", step: "charge-item-action:1" }],
      },
    ]);
    expect(gateway.charges.size).toBe(0);
  });

  test("the lost run had recorded its charge, which the provider never got: no hold, it failed", async ({
    apps,
    clock,
    leases,
  }) => {
    gateway.gates.before = 1;
    const isCharging = () => gateway.gates.frozen.length === 1;
    const second = await lostThenRefused({ apps, clock, leases }, isCharging);

    expect((await second.listHeld({ threadId: THREAD })).items).toEqual([]);
    expect((await second.getStatusHistory(THREAD)).at(-1)?.toStatus).toBe(ThreadStatus.Failed);
    expect(gateway.lookups).toHaveLength(1);
    expect(gateway.charges.size).toBe(0);
  });
});
