/**
 * #1550 AC2 — `agboss executions stats`, `agboss check --stats` and `agboss describe --stats`: the expected
 * p50 / p95 / p99 of a start beside its worst case. 120 kept runs (ten of them with an hour's human pause
 * wait) are exported to a PII-free file — no tenant id, no execution id, no value —, and the check and the
 * describe print its figures right under `Worst case of one <start> call`; a stats file of another build is
 * said so (`[stats.mixed-builds]`); `agboss check` without `--stats` reads no store and prints no figure.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ComponentKind, ExecutionHistoryStatus, type ExecutionHistoryRecord } from "@agboss/core";
import {
  computeStartExpectations,
  expectationSnapshotOf,
  openExecutionHistory,
  type ExpectationSample,
} from "@agboss/core/internal";
import { SqliteHistoryApplication } from "../../../agboss/tests/infrastructure/sqlite/fixtures/history.application.js";
import { CostReport } from "../../../agboss/src/finops/usage.js";
import { agboss, envelope, fixture } from "./agboss.js";

const APPLICATION = new URL(
  "../../../agboss/tests/infrastructure/sqlite/fixtures/history.application.ts",
  import.meta.url,
).pathname;
const CWD = mkdtempSync(join(tmpdir(), "agboss-stats-"));
const ENV = { AGBOSS_SQLITE_TEST_PATH: join(CWD, "app.db") };
const STATS = ["executions", "stats", "--application", APPLICATION] as const;
const START = "desk-workflow-start";

/** Run `index`: active `index + 1` s, ten of them with an hour of human wait on top. */
const recordOf = (index: number): ExecutionHistoryRecord => {
  const waited = index < 10;
  const active = (index + 1) * 1000;
  const wall = active + (waited ? 3_600_000 : 0);
  const startedAt = new Date(Date.parse("2026-11-01T09:00:00.000Z") + index * 60_000);
  return {
    path: [START],
    scope: [],
    outdatedValues: [],
    spend: CostReport.fromUsage([]),
    children: [],
    pauses: [],
    compensations: [],
    toolCalls: [],
    retrievals: [],
    steps: [],
    feedback: [],
    anomalies: [],
    executionId: `secret-execution-${String(index)}`,
    rootExecutionId: `secret-execution-${String(index)}`,
    threadId: `thread-${String(index)}`,
    tenantId: index % 2 === 0 ? "acme-secret-tenant" : "globex-secret-tenant",
    application: { name: "sqlite-history-application", version: "1.0.0", instanceId: "i-1" },
    workflow: {
      name: "eval-desk-workflow",
      version: "1.0.0",
      startedVersion: "1.0.0",
      configHash: "c",
    },
    status: ExecutionHistoryStatus.Finished,
    startedAt: startedAt.toISOString(),
    endedAt: new Date(startedAt.getTime() + wall).toISOString(),
    start: {
      name: START,
      kind: ComponentKind.WorkflowStart,
      promptHash: undefined,
      schemaHash: undefined,
    },
    input: { text: "Refund order 7 for secret-customer@example.com" },
    contexts: { tenant: {}, execution: {} },
    treeSummary: {
      totalUsd: 0.01,
      outputTokens: 100 + index,
      totalTokens: 300,
      activeDurationMs: active,
      wallDurationMs: wall,
      pauseWaitMs: wall - active,
      profile: "dev",
      snapshotHash: "another-build",
    },
  };
};

beforeAll(async () => {
  const opened = await openExecutionHistory(SqliteHistoryApplication, { processEnv: ENV });
  for (let index = 0; index < 120; index += 1) await opened.history.save(recordOf(index));
  // an execution still running is a header only: it is no sample
  await opened.history.save({
    ...recordOf(500),
    status: ExecutionHistoryStatus.Running,
    endedAt: undefined,
    treeSummary: undefined,
  });
  await opened.close();
});
afterAll(() => {
  rmSync(CWD, { recursive: true, force: true });
});

const read = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(CWD, file), "utf8")) as Record<string, unknown>;

describe("#1550 AC2: agboss executions stats", () => {
  it("names a tenant or all tenants, and writes a file with no tenant, execution id or value", async () => {
    const none = await agboss([...STATS, "--output", "x.json"], CWD, ENV);
    const call = await agboss(
      [...STATS, "--all-tenants", "--build", "all", "--window", "3650d", "--output", "stats.json"],
      CWD,
      ENV,
    );

    expect(none.code).toBe(2);
    expect(call.code).toBe(0);
    const text = readFileSync(join(CWD, "stats.json"), "utf8");
    for (const secret of ["secret-tenant", "secret-execution", "secret-customer", "thread-"])
      expect(text).not.toContain(secret);
    const file = read("stats.json") as {
      kind: string;
      stats: {
        sampleCount: number;
        mixedBuilds: boolean;
        activeDurationMs: Record<string, number>;
        wallDurationMs: Record<string, number>;
        spendUsd: Record<string, number>;
      }[];
    };
    expect(file.kind).toBe("agboss.expectation-stats");
    const [one] = file.stats;
    expect(one?.sampleCount).toBe(120);
    // the active time is the compute time: the hour of human wait is in the wall time only
    expect(one?.activeDurationMs).toEqual({ p50: 60_000, p95: 114_000, p99: 119_000 });
    expect(one?.wallDurationMs.p50).toBeLessThan(3_600_000);
    expect(one?.wallDurationMs.p99).toBeGreaterThan(3_600_000);
    expect(one?.spendUsd.p50).toBeCloseTo(0.01);
  });

  it("the current build is this source's: a file of another build is empty without --build all", async () => {
    const call = await agboss(
      [...STATS, "--all-tenants", "--window", "3650d", "--output", "current.json"],
      CWD,
      ENV,
    );

    expect(call.code).toBe(0);
    expect(read("current.json").stats).toEqual([]);
  });

  it("bad options are usage errors", async () => {
    const window = await agboss([...STATS, "--all-tenants", "--window", "soon"], CWD, ENV);
    const samples = await agboss([...STATS, "--all-tenants", "--max-samples", "0"], CWD, ENV);

    expect([window.code, samples.code]).toEqual([2, 2]);
  });
});

const REPORT = fixture("cli/report.workflow.ts");
const REPORT_START = "batch-report-workflow-start";

/** `count` finished runs of the report fixture's batch start: run n is n + 1 s, 100 tokens and 1 cent. */
const samplesOf = (count: number, snapshotHash: string): ExpectationSample[] =>
  Array.from({ length: count }, (_, index) => ({
    workflow: "batch-report-workflow",
    start: REPORT_START,
    status: ExecutionHistoryStatus.Finished,
    endedAtMs: 1_000 + index,
    summary: {
      totalUsd: 0.01,
      outputTokens: 100,
      totalTokens: 300,
      activeDurationMs: (index + 1) * 1000,
      wallDurationMs: (index + 1) * 1000,
      pauseWaitMs: 0,
      snapshotHash,
    },
  }));

const statsFileOf = (count: number, snapshotHash: string): string =>
  JSON.stringify(
    expectationSnapshotOf({
      application: "report-application",
      generatedAt: new Date(2_000),
      source: "execution-history",
      stats: computeStartExpectations(
        samplesOf(count, snapshotHash),
        { build: "all", windowMs: 1e12 },
        {
          source: "execution-history",
          nowMs: 5_000,
        },
      ),
    }),
  );

describe("#1550 AC2: the options of agboss executions stats", () => {
  const sampleCountOf = async (...options: string[]): Promise<number | undefined> => {
    const call = await agboss([...STATS, "--build", "all", "--json", ...options], CWD, ENV);
    expect(call.code, call.stderr).toBe(0);
    const { result } = envelope(call) as { result: { stats: { sampleCount: number }[] } };
    return result.stats[0]?.sampleCount;
  };

  it("every unit of a window reads, and a window that ended before the runs holds none", async () => {
    for (const window of ["87600h", "5256000m", "315360000s", "315360000000ms", "3650d"])
      expect(await sampleCountOf("--all-tenants", "--window", window), window).toBe(120);
    expect(await sampleCountOf("--all-tenants", "--window", "1d")).toBeUndefined();
  });

  it("the latest n finished runs, one tenant's, and the profile the application ran under", async () => {
    expect(await sampleCountOf("--all-tenants", "--window", "3650d", "--max-samples", "10")).toBe(
      10,
    );
    expect(await sampleCountOf("--tenant", "acme-secret-tenant", "--window", "3650d")).toBe(60);
    expect(await sampleCountOf("--all-tenants", "--window", "3650d", "--profile", "dev")).toBe(120);
  });

  it("without --output the stats are the result, and a whole number of samples is needed", async () => {
    const call = await agboss(
      [...STATS, "--all-tenants", "--build", "all", "--window", "3650d", "--json"],
      CWD,
      ENV,
    );
    const bad = await agboss([...STATS, "--all-tenants", "--max-samples", "1.5"], CWD, ENV);

    expect(envelope(call).result).toMatchObject({
      kind: "agboss.expectation-stats",
      application: "sqlite-history-application",
    });
    expect(bad.code).toBe(2);
    expect(bad.stderr + bad.stdout).toContain("--max-samples");
  });

  it("says where it wrote, and an application that keeps no records is records.not-kept", async () => {
    const written = await agboss(
      [...STATS, "--all-tenants", "--output", "sub/dir/out.json"],
      CWD,
      ENV,
    );
    const notKept = await agboss(
      [
        "executions",
        "stats",
        "--application",
        new URL("../../../agboss/tests/flow/fixtures/evals.fixture.ts", import.meta.url).pathname,
        "--all-tenants",
        "--json",
      ],
      CWD,
      ENV,
    );

    expect(written.stdout).toContain("stats: 0 starts → sub/dir/out.json");
    expect(read("sub/dir/out.json").kind).toBe("agboss.expectation-stats");
    expect(envelope(notKept).error).toMatchObject({ code: "records.not-kept" });
  });
});

describe("#1550 AC2: what executions stats refuses and says", () => {
  const messageOf = async (...options: string[]) => {
    const call = await agboss([...STATS, "--all-tenants", "--json", ...options], CWD, ENV);
    return { code: call.code, error: envelope(call).error as { code: string; message: string } };
  };

  it.each(["0d", "7dx", "x7d", "7", "d", "7 d", "1.5d"])(
    "a window of %s is refused, as written",
    async (window) => {
      const { code, error } = await messageOf("--window", window);

      expect(code).toBe(2);
      expect(error).toMatchObject({
        code: "usage.option-value",
        message: `option --window needs a duration like 7d, 36h or 90m, got "${window}" — see agboss help executions stats`,
      });
    },
  );

  it.each(["0", "1.5", "many"])(
    "%s samples are refused, as written; one is the least",
    async (count) => {
      const { code, error } = await messageOf("--max-samples", count);

      expect(code).toBe(2);
      expect(error).toMatchObject({
        code: "usage.option-value",
        message: `option --max-samples needs a whole number from 1, got "${count}" — see agboss help executions stats`,
      });
      const one = await agboss(
        [
          ...STATS,
          "--all-tenants",
          "--build",
          "all",
          "--window",
          "3650d",
          "--max-samples",
          "1",
          "--json",
        ],
        CWD,
        ENV,
      );
      expect(one.code).toBe(0);
    },
  );

  it("an execution still running is no sample; the file is told apart by its source and its snapshot", async () => {
    const call = await agboss(
      [...STATS, "--all-tenants", "--build", "all", "--window", "3650d", "--json"],
      CWD,
      ENV,
    );
    const { result } = envelope(call) as {
      result: {
        source: string;
        snapshotHash: string;
        stats: { source: string; sampleCount: number; nonFinishedCount: number }[];
      };
    };

    expect(result.source).toBe("execution-history");
    expect(result.snapshotHash).toMatch(/\w+/u);
    expect(result.stats[0]).toMatchObject({
      source: "execution-history",
      sampleCount: 120,
      nonFinishedCount: 0,
    });
  });

  it("with --output the result is where it wrote and how many starts; the default build is the source's own", async () => {
    const call = await agboss(
      [...STATS, "--all-tenants", "--output", "o.json", "--json"],
      CWD,
      ENV,
    );

    expect(envelope(call)).toMatchObject({
      result: { starts: 0, file: "o.json" },
      created: ["o.json"],
    });
  });

  it("an application that keeps no records is records.not-kept (exit 3), saying how to keep them", async () => {
    const notKept = await agboss(
      [
        "executions",
        "stats",
        "--application",
        new URL("../../../agboss/tests/flow/fixtures/evals.fixture.ts", import.meta.url).pathname,
        "--all-tenants",
        "--json",
      ],
      CWD,
      ENV,
    );
    const { error } = envelope(notKept) as { error: { code: string; message: string } };

    expect(notKept.code).toBe(3);
    expect(error.code).toBe("records.not-kept");
    expect(error.message).toBe(
      "evals-application keeps no execution records: set @Application({ retention: { executionRecords } }) to keep them",
    );
  });
});

describe("#1550 AC2: check --stats and describe --stats beside the worst case", () => {
  it("check prints the expected rows right under the worst case, with the share of it, and the JSON carries them", async () => {
    writeFileSync(join(CWD, "full.json"), statsFileOf(120, "x"));
    const call = await agboss(["check", "--application", REPORT, "--stats", "full.json"], CWD);

    expect(call.code).toBe(0);
    const lines = call.stdout.split("\n");
    const worst = lines.findIndex((line) => line === `Worst case of one ${REPORT_START} call`);
    const nesting = lines.findIndex((line, at) => at > worst && line.startsWith("  nesting depth"));
    expect(lines[nesting + 1]).toBe("Expected (execution-history, n=120, another build)");
    expect(lines[nesting + 2]).toBe(
      "  active time    p50 60 s · p95 114 s (<1% of worst case) · p99 119 s (<1% of worst case)",
    );
    expect(lines[nesting + 4]).toBe("  spend USD      p50 $0.0100 · p95 $0.0100 · p99 $0.0100");
    const json = envelope(
      await agboss(["check", "--application", REPORT, "--stats", "full.json", "--json"], CWD),
    );
    const starts = (json.result as { report: { starts: { start: string; expected?: unknown }[] } })
      .report.starts;
    expect(starts.find((one) => one.start === REPORT_START)?.expected).toMatchObject({
      sampleCount: 120,
    });
    expect(JSON.stringify(json)).not.toContain("expectedLines");
  });

  it("without --stats the report has no figure and no note", async () => {
    const call = await agboss(["check", "--application", REPORT], CWD, {});

    expect(call.code).toBe(0);
    expect(call.stdout).not.toContain("Expected (");
    expect(call.stdout).not.toContain("[stats.mixed-builds]");
  });

  it("a small file: an unknown percentile says how many samples it needs; a file of another build says so", async () => {
    writeFileSync(join(CWD, "small.json"), statsFileOf(12, "another-build"));
    const call = await agboss(["check", "--application", REPORT, "--stats", "small.json"], CWD);

    expect(call.stdout).toContain("p95 unknown (n=12, need ≥20)");
    expect(call.stdout).toContain("p99 unknown (n=12, need ≥100)");
    expect(call.stdout).toContain("[stats.mixed-builds]");
  });

  it("describe puts the same rows under each worst case; an executions export is read too", async () => {
    const lines = Array.from({ length: 10 }, (_, index) => recordOf(index)).map((one) =>
      JSON.stringify({
        kind: "agboss.execution-record",
        schema: 1,
        ...one,
        workflow: { ...one.workflow, name: "batch-report-workflow" },
        start: { ...one.start, name: REPORT_START },
      }),
    );
    writeFileSync(join(CWD, "export.jsonl"), `${lines.join("\n")}\n`);
    const call = await agboss(
      ["describe", "--application", REPORT, "--stats", "export.jsonl"],
      CWD,
    );

    expect(call.code).toBe(0);
    expect(call.stdout).toMatch(
      /Worst case of one batch-report-workflow-start call[\s\S]*?\n\s+Expected \(execution-history, n=10/u,
    );
  });

  it("a file that is no stats file is stats.unreadable (exit 2)", async () => {
    writeFileSync(join(CWD, "bad.json"), "{}");
    const bad = await agboss(["check", "--application", REPORT, "--stats", "bad.json"], CWD);
    const missing = await agboss(
      ["check", "--application", REPORT, "--stats", "nope.json", "--json"],
      CWD,
    );

    expect(bad.code).toBe(2);
    expect(bad.stderr + bad.stdout).toContain("is not a stats file");
    expect(envelope(missing).error).toMatchObject({ code: "stats.unreadable", exitCode: 2 });
  });
});
