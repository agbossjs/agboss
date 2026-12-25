/** #1664 (r4): a pause nobody answers is counted as stalled once: at its reminder, or without one after the policy's threshold. */
import { beforeEach, describe, expect } from "vitest";
import { callTool, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { hours, minutes, seconds } from "../../src/units/index.js";
import { ChatStart, Clerk, Refund, RefundsApplication } from "../channels/approval.workflow.js";
import {
  ExtensionApplication,
  managerFlow,
  resetTold,
  span,
} from "../flow/fixtures/pause-extension.fixture.js";
import { execute } from "../helpers/flow.js";
import { until } from "../channels/fixtures/pause-scripts.js";

const stalledOf = async (app: TestApp): Promise<number> =>
  (await app.reflection.summarize({ tenantId: "default" })).totals.stalledPauseRuns;

beforeEach(resetTold);

describe("#1664: the stalled pauses of an application", () => {
  testWith(ExtensionApplication, { instances: 3 })(
    "counts a pause when its reminder is sent, once with three instances",
    async ({ apps, clock }) => {
      for (const app of apps) await app.ready();
      const [app] = apps;
      if (app === undefined) throw new Error("no instance");
      await execute(app, managerFlow.start, { orderId: "o-1" }, { threadId: "stalled-1" });

      await clock.advance(hours(21));
      expect(await stalledOf(app)).toBe(0);
      await clock.advance(span(hours(1), seconds(10)));
      await until(async () => (await stalledOf(app)) === 1);
      // past the policy's own threshold too, and past the deadline's end
      await clock.advance(hours(4));

      expect(await stalledOf(app)).toBe(1);
    },
  );

  testWith(RefundsApplication)(
    "counts a pause without a reminder a day after it was asked",
    async ({ app, clock, mockModel }) => {
      mockModel(Clerk).thenReturn(callTool(Refund, { orderId: "A-1" }));
      await app.ready();
      await execute(app, ChatStart, { text: "refund order A-1" });

      await clock.advance(span(hours(23), minutes(50)));
      expect(await stalledOf(app)).toBe(0);
      await clock.advance(minutes(15));
      await until(async () => (await stalledOf(app)) === 1);
      await clock.advance(hours(30));

      expect(await stalledOf(app)).toBe(1);
    },
  );
});
