/**
 * #1850 — the hold policy's look takes a tree's lease to tell its notice, and gives it back. When the tree was lifted since the
 * look listed it, and its holder was lost while it paid, that take is the first one after the loss, and the only one that is told
 * of it. The holder after it must still learn that a payment was under way.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { Application } from "../../src/application/application.js";
import { ApplicationContext, HoldReason } from "../../src/index.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { TestConcurrency, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { instance, settle } from "./fixtures/fence-takeover.js";
import {
  PayingWorkflow,
  PayingWorkflowStart,
  remoteEffects,
  resetRemoteEffects,
} from "./fixtures/remote-effects.workflow.js";

const THREAD = "t-hold-look";
const ITEM = { name: "item-1", delay: 0, outcome: "ok" };

function applicationOf(name: string, storage: { readonly storage?: Class }): Class {
  @Application({
    name,
    version: "1.0.0",
    workflows: [PayingWorkflow],
    budgets: TEST_BUDGETS,
    ...storage,
  })
  class HoldLookApplication {}
  return HoldLookApplication;
}

const APPLICATIONS = {
  memory: applicationOf("hold-look-memory-application", {}),
  sqlite: applicationOf("hold-look-sqlite-application", { storage: sqliteTestStorage() }),
};

sqliteFilePerTest();
beforeEach(resetRemoteEffects);
afterEach(() => {
  vi.restoreAllMocks();
});

const idOf = (app: TestApp): string => app.get(ApplicationContext).instanceId;

/** `app` takes no lease until the test lets it. */
function heldBack(app: TestApp): { readonly letGo: () => void } {
  const leases = app.resolve(ExecutionLeaseRepository);
  const original = leases.acquire.bind(leases);
  let isFree = false;
  vi.spyOn(leases, "acquire").mockImplementation((...at) =>
    isFree ? original(...at) : Promise.resolve(undefined),
  );
  return {
    letGo: () => {
      isFree = true;
    },
  };
}

/** Every live holder renews and every sweep looks on the way, until `isDone`. */
async function pass(clock: VirtualClock, isDone: () => boolean, what: string): Promise<void> {
  await until(async () => {
    await clock.advance(seconds(5));
    await settle();
    return isDone();
  }, what);
}

/** The look of `app` lists the tree as it was before its lift; `taken` once it had the lease and gave it back. */
function staleLookOf(app: TestApp, rootExecutionId: string, letGo: () => void) {
  const leases = app.resolve(ExecutionLeaseRepository);
  const hold = {
    ...{ reason: HoldReason.EffectOutcomeUnknown, holdEpoch: 1, heldAt: 0, liftAt: null },
    ...{ heldByBuildId: "an earlier build", heldByRank: 1 },
  };
  const listed = vi.spyOn(leases, "listFrameworkHolds").mockImplementation(() => {
    letGo();
    return Promise.resolve({
      items: [{ tenantId: "default", rootExecutionId, hold: hold as never }],
    });
  });
  return listed;
}

for (const [store, application] of Object.entries(APPLICATIONS)) {
  const test = testWith(application, {
    instances: 3,
    concurrency: TestConcurrency.Real,
    ...(store === "sqlite" ? { storage: "listed" as const } : {}),
  });

  describe(`#1850: the hold look takes a lost holder's lease first (${store})`, () => {
    test("the next holder still names the payment", async ({ apps, clock, leases }) => {
      const [first, looking, next] = [instance(apps, 0), instance(apps, 1), instance(apps, 2)];
      await Promise.all([first.ready(), looking.ready(), next.ready()]);
      const taken = vi.spyOn(first.resolve(ExecutionLeaseRepository), "acquire");
      execute(first, PayingWorkflowStart, ITEM, { threadId: THREAD }).catch(() => undefined);
      await until(() => remoteEffects.payments.length === 1, "the payment under way");
      const [payment] = remoteEffects.payments;
      expect(payment?.instanceId).toBe(idOf(first));
      const rootExecutionId = taken.mock.calls[0]?.[1] ?? "";

      const others = [heldBack(looking), heldBack(next)] as const;
      leases.freeze(first);
      // its lease runs out, and nobody takes it before the look does
      for (let step = 0; step < 8; step += 1) await clock.advance(seconds(10));
      const released = vi.spyOn(looking.resolve(ExecutionLeaseRepository), "release");
      const listed = staleLookOf(looking, rootExecutionId, others[0].letGo);
      await pass(clock, () => released.mock.calls.length > 0, "the look to give the lease back");
      expect(remoteEffects.payments).toHaveLength(1);
      listed.mockRestore();

      others[1].letGo();
      await pass(clock, () => remoteEffects.payments.length === 2, "the payment run again");
      remoteEffects.payments[1]?.refuse();
      let held: readonly string[] = [];
      await until(async () => {
        await clock.advance(seconds(5));
        const { items } = await next.listHeld({ threadId: THREAD });
        held = items.flatMap(({ unknownEffects = [] }) => unknownEffects.map((one) => one.name));
        return held.length > 0;
      }, "the tree to be held for the first payment");
      expect(held).toEqual(["pay-action"]);

      payment?.refuse();
      leases.thaw(first);
    });
  });
}
