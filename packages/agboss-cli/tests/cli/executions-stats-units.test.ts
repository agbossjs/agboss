/**
 * #1550: `agboss executions stats` on a fake history, in process: which options reach the read (the build — the
 * source's own by default —, the window, the latest n, the profile only when named, the tenant), what a run that
 * still runs is, that the stores are closed whatever happens, and where the file goes. The shard `cli-expectations`
 * mutates `executions-stats.ts`.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionHistoryStatus } from "@agboss/core";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";

const state = vi.hoisted(() => ({
  kept: true,
  records: [] as unknown[],
  closed: 0,
  asked: [] as unknown[],
  opened: [] as unknown[],
  remote: false,
  remoteQueries: [] as unknown[],
  remoteResult: {
    instanceId: "i-remote",
    startedAt: "2026-01-01T00:00:00.000Z",
    window: { from: "2026-01-02T00:00:00.000Z", to: "2026-01-03T00:00:00.000Z" },
    stats: [] as unknown[],
  },
}));

vi.mock("../../src/operator/remote-options.js", () => ({
  isRemote: () => state.remote,
}));
vi.mock("../../src/operator/open-surface.js", () => ({
  remoteClientOf: () => Promise.resolve({ target: { base: "https://control.example.com/api" } }),
}));
vi.mock("../../src/operator/remote-records.js", () => ({
  statsOf: (_client: unknown, query: unknown) => {
    state.remoteQueries.push(query);
    return Promise.resolve(state.remoteResult);
  },
}));

vi.mock("../../src/cli/cli-application.js", () => ({
  loadCliApplication: () => Promise.resolve({ application: Object }),
}));
vi.mock("@agboss/core/internal", async (original) => ({
  ...(await original<typeof import("@agboss/core/internal")>()),
  openExecutionHistory: (_application: unknown, options: unknown) => {
    state.opened.push(options);
    return Promise.resolve({
      application: "fake-application",
      isKept: state.kept,
      history: {},
      snapshotHash: "mine",
      profile: "prod",
      close: () => {
        state.closed += 1;
        return Promise.resolve();
      },
    });
  },
  historyRecordsOf: async function* (_history: unknown, query: unknown) {
    state.asked.push(query);
    for (const record of state.records) yield record;
  },
}));

const { executionStats } = await import("../../src/executions-stats.js");

const DAY = 86_400_000;
const record = (
  n: number,
  over: Record<string, unknown> = {},
  summary: Record<string, unknown> = {},
) => ({
  executionId: `e${String(n)}`,
  tenantId: "acme",
  workflow: { name: "w" },
  start: { name: "s" },
  status: ExecutionHistoryStatus.Finished,
  startedAt: new Date(Date.now() - n * 1000).toISOString(),
  endedAt: new Date(Date.now() - n * 1000).toISOString(),
  spend: { totalUsd: 0, outputTokens: 0, totalTokens: 0 },
  pauses: [],
  treeSummary: {
    totalUsd: 0,
    outputTokens: 1,
    totalTokens: 1,
    activeDurationMs: n,
    wallDurationMs: n,
    pauseWaitMs: 0,
    snapshotHash: "mine",
    profile: "prod",
    ...summary,
  },
  ...over,
});

const cwd = mkdtempSync(join(tmpdir(), "agboss-exec-stats-"));
const said: string[] = [];
const contextOf = (values: Record<string, string | boolean | undefined> = {}) =>
  asFixture<CommandContext>({
    command: "executions",
    values,
    positionals: ["stats"],
    json: false,
    io: { cwd, env: {}, stdout: process.stdout, stderr: process.stderr },
    say: (line: string) => said.push(line),
    warn: () => undefined,
  });
const statsOf = async (
  values: Record<string, string | boolean | undefined> = {},
  tenant?: string,
) => {
  const { result } = await executionStats(contextOf(values), tenant);
  return (
    result as { stats: { sampleCount: number; nonFinishedCount: number; profile?: string }[] }
  ).stats;
};

beforeEach(() => {
  state.kept = true;
  state.records = [];
  state.closed = 0;
  state.asked = [];
  state.opened = [];
  state.remote = false;
  state.remoteQueries = [];
  state.remoteResult = {
    instanceId: "i-remote",
    startedAt: "2026-01-01T00:00:00.000Z",
    window: { from: "2026-01-02T00:00:00.000Z", to: "2026-01-03T00:00:00.000Z" },
    stats: [],
  };
  said.length = 0;
});

describe("#1550: which of the history's runs are read", () => {
  it("by default the source's own build, of every age up to a week; another build is left out", async () => {
    state.records = [
      record(1),
      record(2),
      record(3, {}, { snapshotHash: "theirs" }),
      record(4, { endedAt: new Date(Date.now() - 8 * DAY).toISOString() }),
    ];

    const stats = await statsOf();

    expect(stats.map((one) => one.sampleCount)).toEqual([2]);
  });

  it("--build all takes every build, --build <id> one; an execution that still runs is no sample", async () => {
    state.records = [
      record(1),
      record(2, {}, { snapshotHash: "theirs", buildId: "b-2" }),
      record(3, {
        status: ExecutionHistoryStatus.Running,
        endedAt: undefined,
        treeSummary: undefined,
      }),
    ];

    expect((await statsOf({ build: "all" })).map((one) => one.sampleCount)).toEqual([2]);
    expect((await statsOf({ build: "b-2" })).map((one) => one.sampleCount)).toEqual([1]);
  });

  it("--window and --max-samples narrow the read; each unit of a window is read", async () => {
    state.records = [
      record(1),
      record(2),
      record(3),
      record(4, { endedAt: new Date(Date.now() - 2 * DAY).toISOString() }),
    ];

    expect((await statsOf({ window: "1d" }))[0]?.sampleCount).toBe(3);
    expect((await statsOf({ window: "3d" }))[0]?.sampleCount).toBe(4);
    expect((await statsOf({ window: "72h" }))[0]?.sampleCount).toBe(4);
    expect((await statsOf({ window: "4320m" }))[0]?.sampleCount).toBe(4);
    expect((await statsOf({ window: "259200s" }))[0]?.sampleCount).toBe(4);
    expect((await statsOf({ window: "259200000ms" }))[0]?.sampleCount).toBe(4);
    expect((await statsOf({ "max-samples": "2" }))[0]?.sampleCount).toBe(2);
    expect((await statsOf({ "max-samples": "1" }))[0]?.sampleCount).toBe(1);
  });

  it("the profile is read only when one is named, and is then the application's; the tenant is passed on", async () => {
    state.records = [record(1), record(2, {}, { profile: "dev" })];

    expect((await statsOf({ build: "all" })).map((one) => one.profile)).toEqual(["dev", "prod"]);
    expect((await statsOf({ build: "all", profile: "prod" })).map((one) => one.profile)).toEqual([
      "prod",
    ]);
    expect(state.opened).toEqual([
      { profile: undefined, processEnv: {} },
      { profile: "prod", processEnv: {} },
    ]);
    await statsOf({}, "acme");
    expect(state.asked.at(-1)).toMatchObject({ tenantId: "acme" });
    expect(state.asked.at(-1)).toEqual({
      tenantId: "acme",
      from: new Date(0),
      to: new Date(8.64e15),
    });
  });
});

describe("#1550: what it gives and what it leaves open", () => {
  it("writes the file under its folder, says where, and closes the stores", async () => {
    state.records = [record(1)];

    const outcome = await executionStats(contextOf({ output: "sub/out.json" }), undefined);

    expect(outcome).toEqual({
      result: { starts: 1, file: "sub/out.json" },
      created: ["sub/out.json"],
    });
    expect(said).toEqual(["stats: 1 starts → sub/out.json"]);
    expect(JSON.parse(readFileSync(join(cwd, "sub/out.json"), "utf8"))).toMatchObject({
      kind: "agboss.expectation-stats",
      application: "fake-application",
      source: "execution-history",
      snapshotHash: "mine",
    });
    expect(state.closed).toBe(1);
  });

  it("without --output the snapshot is the result, and the stores are closed", async () => {
    const { result } = await executionStats(contextOf(), undefined);

    expect(result).toMatchObject({ kind: "agboss.expectation-stats", stats: [] });
    expect(said).toEqual([]);
    expect(state.closed).toBe(1);
  });

  it("an application that keeps no records is refused, and the stores are closed all the same", async () => {
    state.kept = false;

    const failed = await executionStats(contextOf(), undefined).catch((error: unknown) => error);

    expect(failed).toBeInstanceOf(CliError);
    expect(failed).toMatchObject({
      kind: "language",
      code: "records.not-kept",
      message:
        "fake-application keeps no execution records: set @Application({ retention: { executionRecords } }) to keep them",
    });
    expect(state.closed).toBe(1);
  });

  it("a bad option is a usage error with the command's help, and the stores are closed", async () => {
    const failed = await executionStats(contextOf({ window: "soon" }), undefined).catch(
      (error: unknown) => error,
    );

    expect(failed).toMatchObject({
      kind: "usage",
      code: "usage.option-value",
      message:
        'option --window needs a duration like 7d, 36h or 90m, got "soon" — see agboss help executions stats',
    });
    expect(state.closed).toBe(1);
  });
});

describe("#1626: --remote stats", () => {
  it("queries all tenants with defaults, warns that it is one instance, and returns instance scope", async () => {
    state.remote = true;

    const { result } = await executionStats(contextOf(), undefined);

    expect(state.remoteQueries).toEqual([
      { allTenants: true, window: undefined, maxSamples: undefined, build: undefined },
    ]);
    expect(state.opened).toEqual([]);
    expect(said).toEqual([
      "one instance only, not the whole cluster: i-remote (running since 2026-01-01T00:00:00.000Z), executions that ended on it from 2026-01-02T00:00:00.000Z to 2026-01-03T00:00:00.000Z",
    ]);
    expect(result).toMatchObject({
      kind: "agboss.expectation-stats",
      application: "control.example.com",
      source: "execution-history",
      scope: "instance",
      instance: {
        instanceId: "i-remote",
        startedAt: "2026-01-01T00:00:00.000Z",
        window: { from: "2026-01-02T00:00:00.000Z", to: "2026-01-03T00:00:00.000Z" },
      },
      stats: [],
    });
  });

  it("passes tenant, window, max-samples, and build, and writes instance scope to --output", async () => {
    state.remote = true;

    const outcome = await executionStats(
      contextOf({
        window: "2d",
        "max-samples": "5",
        build: "b-1",
        output: "remote/out.json",
      }),
      "acme",
    );

    expect(state.remoteQueries).toEqual([
      { tenantId: "acme", window: "2d", maxSamples: 5, build: "b-1" },
    ]);
    const expectedInstance = {
      instanceId: "i-remote",
      startedAt: "2026-01-01T00:00:00.000Z",
      window: { from: "2026-01-02T00:00:00.000Z", to: "2026-01-03T00:00:00.000Z" },
    };
    expect(outcome).toEqual({
      result: { starts: 0, file: "remote/out.json", scope: "instance", instance: expectedInstance },
      created: ["remote/out.json"],
    });
    expect(JSON.parse(readFileSync(join(cwd, "remote/out.json"), "utf8"))).toMatchObject({
      kind: "agboss.expectation-stats",
      application: "control.example.com",
      source: "execution-history",
      scope: "instance",
      instance: expectedInstance,
      stats: [],
    });
  });
});
