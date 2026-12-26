/**
 * #1664 AC3: a `@Schedule`-triggered reflection `@Workflow` injecting `ReflectionService` fires on its cadence at `$0`
 * model cost and reports hotspots accumulated in the rollups.
 */
import { describe, expect } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { Application, Reflection, Schedule } from "../../src/index.js";
import { ExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { callTool, testWith } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, minutes, ms, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { asFixture } from "../helpers/as-fixture.js";
import { execute } from "../helpers/flow.js";
import { pass } from "../schedules/fixtures/firing.application.js";
import {
  DigestWorkflow,
  DigestWorkflowStart,
  LookupTool,
  SupportAgent,
  SupportWorkflow,
  SupportWorkflowStart,
} from "./fixtures/reflection.applications.js";

@Schedule({
  name: "digest-schedule",
  description: "Runs the reflection digest every five minutes",
  every: minutes(5),
  start: DigestWorkflowStart,
  input: asFixture<never>({ text: "default" }),
})
class DigestSchedule {}

@Application({
  name: "scheduled-reflecting-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [SupportWorkflow, DigestWorkflow],
  schedules: [DigestSchedule],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: days(7) },
  reflection: Reflection.periodic({ rollupTtl: days(7), anomalyTtl: days(7) }),
})
class ScheduledReflectingApplication {}

const A_SWEEP = ms(SWEEP_EVERY + seconds(10));

describe("#1664 AC3: @Schedule-triggered reflection workflow", () => {
  testWith(ScheduledReflectingApplication, {
    storage: "listed",
    instances: [{ role: ExecutionRole.Worker }],
  })(
    "fires on its schedule at $0 model cost and reports hotspots",
    async ({ app, apps, clock, mockModel }) => {
      const spin = callTool(LookupTool, { query: "x" });
      const agent = mockModel(SupportAgent).thenReturn(spin, spin, spin);
      await expect(execute(app, SupportWorkflowStart, { text: "find x" })).rejects.toThrow();
      const callsBefore = agent.requests.length;

      await Promise.all(apps.map((one) => one.ready()));
      await pass(clock, minutes(5) + A_SWEEP);

      const history = (apps[0] ?? app).resolve(ExecutionHistoryRepository);
      const records = await history.query({
        tenantId: "default",
        workflow: "digest-workflow",
        from: new Date(0),
        to: new Date("9999-01-01"),
        limit: 10,
      });
      expect(records.items.length).toBeGreaterThanOrEqual(1);
      const digest = records.items[0];
      expect(digest?.output).toEqual({ text: "tool-spin-hotspot at support-agent" });
      expect(digest?.spend.totalUsd ?? 0).toBe(0);
      expect(agent.requests).toHaveLength(callsBefore);
    },
  );
});
