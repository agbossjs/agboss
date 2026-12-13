/**
 * #1550 AC3 — soft tail limits: a finished run above `p99 × factor` of its start's window (100 samples)
 * or above a static ceiling is logged, counted, announced and marked `soft-limit.p99-exceeded` so a payload
 * compaction keeps its whole trace — and it never fails, stops or slows the run. A window under 100 samples
 * raises no false alarm; the readiness probe stays healthy.
 */
import { beforeEach, describe, expect } from "vitest";
import { ExecutionStatus } from "../../src/index.js";
import { ExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { compactRecords } from "../../src/infrastructure/execution-history-compaction.js";
import { HealthStatus } from "../../src/health/health-check.js";
import { SOFT_LIMIT_ANOMALY_CODE } from "../../src/application/soft-limits.js";
import { testWith } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { logged, resetLogged } from "../helpers/log.js";
import {
  CeilingApplication,
  PacedApplication,
  PacedStart,
  pace,
  softSeen,
} from "./fixtures/soft-limits.application.js";

const test = testWith(PacedApplication);
const ceilingTest = testWith(CeilingApplication);

describe("#1550 AC3: soft limits over a rolling window", () => {
  beforeEach(() => {
    pace.next = seconds(1);
    softSeen.length = 0;
    resetLogged();
  });

  test("run 101 at twice the p99 finishes normally, is marked, and its trace survives a compaction", async ({
    app,
    clock,
  }) => {
    pace.clock = clock;
    for (let run = 0; run < 100; run += 1)
      expect((await execute(app, PacedStart, { text: `r${String(run)}` })).status).toBe(
        ExecutionStatus.Finished,
      );
    pace.next = seconds(2);
    const slow = await execute(app, PacedStart, { text: "slow" });

    expect(slow.status).toBe(ExecutionStatus.Finished);
    expect(slow.output).toEqual({ text: "slow" });
    const history = app.resolve(ExecutionHistoryRepository);
    const kept = await history.findAllByExecutionId(slow.executionId);
    expect(kept[0]?.anomalies.map((one) => one.code)).toEqual([SOFT_LIMIT_ANOMALY_CODE]);
    // its summary: the active time of this run, stamped with the instance's build and profile
    expect(kept[0]?.treeSummary).toMatchObject({
      activeDurationMs: 2000,
      wallDurationMs: 2000,
      pauseWaitMs: 0,
      profile: "test",
    });
    expect(kept[0]?.treeSummary?.snapshotHash).toMatch(/\w+/u);
    expect(softSeen).toHaveLength(1);
    expect(softSeen[0]).toMatchObject({
      executionId: slow.executionId,
      start: "paced-workflow-start",
      dimension: "duration",
      basis: "p99",
      observed: 2000,
      threshold: 1500,
    });
    expect(logged.filter((one) => one.code === "execution.soft-limit-exceeded")).toHaveLength(1);
    // every earlier run is unmarked: a window under 100 raises no alarm, and run 100 was in the window
    const all = await history.findAllByExecutionId(slow.executionId);
    expect(all).toHaveLength(1);
    const [stats] = await app.executionExpectations();
    expect(stats?.sampleCount).toBe(101);
    // nearest rank: the 100th of 101 is the last ordinary run; the slow one is the maximum
    expect(stats?.activeDurationMs.p99).toBe(1000);
    const readiness = await app.checkReadiness();
    expect(readiness.status).toBe(HealthStatus.Healthy);
    expect(readiness.components.find((one) => one.name === "execution-expectations")?.status).toBe(
      HealthStatus.Healthy,
    );
    // a compaction far in the future strips the unmarked, never the marked one
    const rows = new Map(
      (await history.findAllByExecutionId(slow.executionId)).map((one) => [one.executionId, one]),
    );
    expect(compactRecords(rows, new Date("2100-01-01T00:00:00Z"))).toBe(0);
  });

  test("with fewer than 100 samples the factor never fires", async ({ app, clock }) => {
    pace.clock = clock;
    for (let run = 0; run < 20; run += 1)
      await execute(app, PacedStart, { text: `r${String(run)}` });
    pace.next = seconds(60);
    const slow = await execute(app, PacedStart, { text: "slow" });
    const [kept] = await app
      .resolve(ExecutionHistoryRepository)
      .findAllByExecutionId(slow.executionId);

    expect(kept?.anomalies).toEqual([]);
    expect(softSeen).toEqual([]);
    const [stats] = await app.executionExpectations();
    expect(stats?.activeDurationMs.p99).toBeNull();
    expect(stats?.activeDurationMs.p95).toBe(1000);
  });
});

describe("#1550 AC3: a static ceiling with no history kept", () => {
  ceilingTest(
    "a run past maxExpectedDuration still finishes, and the window holds it",
    async ({ app, clock }) => {
      pace.clock = clock;
      pace.next = seconds(30);
      const result = await execute(app, PacedStart, { text: "slow" });

      expect(result.status).toBe(ExecutionStatus.Finished);
      const [stats] = await app.executionExpectations();
      expect(stats?.sampleCount).toBe(1);
      expect(stats?.activeDurationMs).toEqual({ p50: null, p95: null, p99: null });
    },
  );
});
