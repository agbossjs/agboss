/**
 * #1664 AC1: a run's history record goes with its short `historyTtl`; what the application recorded of the run for reflection
 * stays until its own TTL — read through `app.reflection` — and the retention sweep removes it then. On the in-memory and the
 * SQLite store.
 */
import { describe, expect } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { ExecutionHistoryRepository, LimitError } from "../../src/index.js";
import {
  callTool,
  replyWith,
  testWith,
  type WorkflowFixtures,
  type TestApp,
} from "../../src/testing/index.js";
import { days, minutes } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import {
  LookupTool,
  ShortReflectingApplication,
  SqliteReflectingApplication,
  SupportAgent,
  SupportWorkflowStart,
} from "./fixtures/reflection.applications.js";

const TENANT = { tenantId: "default" } as const;
const lookup = callTool(LookupTool, { query: "x" });

/** One run that answers (its feedback negative) and three that spin on one tool call; the ids of all. */
async function fourRuns(
  app: TestApp,
  mockModel: WorkflowFixtures["mockModel"],
): Promise<readonly string[]> {
  mockModel(SupportAgent).thenReturn(
    replyWith("Done."),
    ...[1, 2, 3].flatMap(() => [lookup, lookup, lookup]),
  );
  const answered = await execute(app, SupportWorkflowStart, { text: "hi" });
  expect(
    await app.recordFeedback({ executionId: answered.executionId, score: -1, kind: "thumbs" }),
  ).toBe(true);
  for (let run = 0; run < 3; run += 1)
    await expect(execute(app, SupportWorkflowStart, { text: "find x" })).rejects.toBeInstanceOf(
      LimitError.ToolSpin,
    );
  const kept = await app.resolve(ExecutionHistoryRepository).query({
    from: new Date(0),
    to: new Date("2100-01-01T00:00:00.000Z"),
    limit: 10,
  });
  return kept.items.map((one) => one.executionId);
}

const outlives = (App: Class, ring: number) => {
  testWith(App, { storage: "listed" })(
    "the counters and the bounded samples outlive the history, and go at their own TTL",
    async ({ app, mockModel, clock }) => {
      const runs = await fourRuns(app, mockModel);
      expect(runs).toHaveLength(4);

      await clock.advance(minutes(10));

      const history = app.resolve(ExecutionHistoryRepository);
      for (const run of runs)
        expect(await history.findByTenantIdAndExecutionId("default", run)).toBeUndefined();
      const summary = await app.reflection.summarize(TENANT);
      expect(summary.totals).toMatchObject({
        totalRuns: 4,
        succeededRuns: 1,
        failedRuns: 3,
        toolSpinRuns: 3,
        feedbackNegative: 1,
      });
      expect(summary.errorCodeCounts).toEqual({ "limit.tool-spin": 3 });
      const [support] = summary.workflows;
      expect(support).toMatchObject({ workflow: "support-workflow" });
      expect(support?.nodes["support-agent"]).toMatchObject({ visits: 4, toolSpins: 3 });
      const spins = await app.reflection.listAnomalies({
        ...TENANT,
        bucketKind: "tool-spin",
        limit: 10,
      });
      expect(spins).toHaveLength(ring);
      expect(spins[0]).toMatchObject({
        primaryNode: "support-agent",
        errorCode: "limit.tool-spin",
      });
      const { hotspots } = await app.reflection.detectHotspots(TENANT, { minRuns: 4 });
      const [hotspot] = hotspots;
      expect(hotspot).toMatchObject({ kind: "tool-spin-hotspot", node: "support-agent" });
      const [newest] = spins;
      if (newest === undefined) throw new Error("no sample was kept");
      const sample = await app.reflection.getSample({
        ...TENANT,
        executionId: newest.executionId,
      });
      expect(sample?.structure).toMatchObject({ errorCodes: ["limit.tool-spin"] });

      await clock.advance(days(3));

      expect((await app.reflection.summarize(TENANT)).totals.totalRuns).toBe(0);
    },
  );
};

describe("#1664 AC1: the rollups outlive a short historyTtl (in memory)", () => {
  outlives(ShortReflectingApplication, 2);
});

describe("#1664 AC1: the rollups outlive a short historyTtl (SQLite)", () => {
  outlives(SqliteReflectingApplication, 3);
});
