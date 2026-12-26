/**
 * #1850 — an end is written once, by the pass that ends the tree: that write brings the reason an operator gave for a cancel or
 * a stop to the thread's history, whichever instance was asked.
 */
import { beforeEach, describe, expect } from "vitest";
import { ExecutionStatus, InterruptMode } from "../../src/index.js";
import { TestConcurrency, testWith } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { ChildParksApplication, parks } from "./fixtures/child-parks.workflow.js";
import { instance, settle } from "./fixtures/fence-takeover.js";
import { remoteEffects, resetRemoteEffects } from "./fixtures/remote-effects.workflow.js";

const test = testWith(ChildParksApplication, { instances: 2, concurrency: TestConcurrency.Real });
const THREAD = "t-end-reason";
const REASON = "the guest called";
const ITEM = { name: "item-1", delay: 0, outcome: "ok" };

beforeEach(resetRemoteEffects);

describe("#1850: the reason of an operator's end, in the thread's history", () => {
  for (const [where, { start }] of [
    ["the root pays", parks.alone],
    ["a queued child pays", parks.any],
  ] as const)
    for (const how of ["cancel", "stop"] as const)
      for (const asked of [0, 1])
        test(`${where}: ${how} asked on instance ${String(asked + 1)}`, async ({ apps, clock }) => {
          const [app, operator] = [instance(apps, 0), instance(apps, asked)];
          await app.ready();
          await operator.ready();
          execute(app, start, ITEM, { threadId: THREAD }).catch(() => undefined);
          await until(() => remoteEffects.payments.length === 1, "the payment begins");
          remoteEffects.payments[0]?.signal.addEventListener("abort", () => {
            remoteEffects.payments[0]?.refuse();
          });

          const ending =
            how === "stop"
              ? operator.stop(THREAD, { reason: REASON, mode: InterruptMode.Immediate })
              : operator.cancel(THREAD, { reason: REASON });
          ending.catch(() => undefined);

          const last = async () => (await app.getStatusHistory(THREAD)).at(-1);
          const ends: readonly string[] = [ExecutionStatus.Cancelled, ExecutionStatus.Stopped];
          await until(async () => {
            await clock.advance(seconds(5));
            await settle();
            return ends.includes((await last())?.toStatus ?? "");
          }, "the tree to be over");
          expect(await last()).toMatchObject({ reason: REASON });
        });
});
