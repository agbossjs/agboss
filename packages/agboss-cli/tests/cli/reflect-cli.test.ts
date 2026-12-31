/**
 * #1664: `agboss reflect summary | hotspots | anomalies | sample` — what each hands to the operator surface and says of the answer,
 * and the whole way once: a run of `agboss run`, cancelled while it waits, read back by the four commands.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HistoryError,
  JudgeRefusal,
  ReflectionJudgeRefusedError,
  ReflectionScoreKeyError,
  ValidationError,
} from "@agboss/core";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { REFLECT_COMMAND } from "../../src/cli/reflect-commands.js";
import { handle } from "../../src/reflect.js";
import type * as LocalSurface from "../../src/operator/local-surface.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import { operator, pausedRun, projectFolder, removeFoldersAfterEach } from "./operator-fixtures.js";

removeFoldersAfterEach();

const held = vi.hoisted((): { surface?: unknown; opened: unknown[] } => ({ opened: [] }));
vi.mock("../../src/operator/local-surface.js", async (importActual) => {
  const actual = await importActual<typeof LocalSurface>();
  return {
    openLocalOperatorSurface: (
      ...[context, options]: Parameters<typeof actual.openLocalOperatorSurface>
    ) => {
      if (held.surface === undefined) return actual.openLocalOperatorSurface(context, options);
      held.opened.push(options);
      return Promise.resolve(held.surface);
    },
  };
});

afterEach(() => {
  held.surface = undefined;
  held.opened.length = 0;
  vi.useRealTimers();
});

const NOW = new Date("2026-12-24T12:00:00.000Z");
const WEEK_AGO = Date.parse("2026-12-17T12:00:00.000Z");

/** Calls the command on a surface whose read `name` answers `answer`; what the read was given, what was said. */
async function reflect(
  positionals: readonly string[],
  values: OptionValues,
  [name, answer]: readonly [string, unknown],
) {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  const close = vi.fn(() => Promise.resolve());
  const read = vi.fn(() =>
    answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer),
  );
  held.surface = { reflection: { [name]: read }, close };
  const said: string[] = [];
  const context = asFixture<CommandContext>({
    values,
    positionals,
    io: { env: {} },
    say: (line: string) => said.push(line),
  });
  const outcome = await handle(context).then(
    (done) => done,
    (error: unknown) => ({ error }),
  );
  return { outcome, said, read, close };
}

const totals = (more: object = {}) => ({
  totalRuns: 30,
  failedRuns: 2,
  totalSpendMicros: 1_250_000,
  ...{ judgeCalls: 0, judgeSpendMicros: 0, judgeTokens: 0 },
  ...{ estimatedJudgeCalls: 0, estimatedJudgeSpendMicros: 0, estimatedJudgeTokens: 0 },
  ...more,
});

describe("agboss reflect: what the surface is given, and what is said", () => {
  it("summary reads the default tenant's last 7 days, registers no build and closes", async () => {
    const summary = {
      workflows: [{ workflow: "support", totals: totals(), durationMs: { p50: 100, p95: 900 } }],
    };

    const { outcome, said, read, close } = await reflect(["summary"], {}, ["summarize", summary]);

    expect(read).toHaveBeenCalledExactlyOnceWith({
      tenantId: "default",
      sinceMs: WEEK_AGO,
      workflow: undefined,
      buildId: undefined,
      experimentId: undefined,
    });
    expect(outcome).toEqual({ result: summary });
    expect(said).toEqual(["support: 30 runs, 2 failed, $1.2500, p95 900 ms"]);
    expect(held.opened).toEqual([{ registersBuild: false }]);
    expect(close).toHaveBeenCalledOnce();
  });

  it("summary tells what the judges cost on a line of its own, an estimate as one", async () => {
    const durationMs = { p50: 100, p95: 900 };
    const known = { judgeCalls: 3, judgeSpendMicros: 30_000 };
    const estimated = { estimatedJudgeCalls: 1, estimatedJudgeSpendMicros: 10_000 };
    const summary = {
      workflows: [
        { workflow: "digest", totals: totals(known), durationMs },
        { workflow: "support", totals: totals({ ...known, ...estimated }), durationMs },
      ],
    };

    const { said } = await reflect(["summary"], {}, ["summarize", summary]);

    expect(said).toEqual([
      "digest: 30 runs, 2 failed, $1.2500, p95 900 ms",
      "  its judges, apart from that: 3 calls, $0.0300",
      "support: 30 runs, 2 failed, $1.2500, p95 900 ms",
      "  its judges, apart from that: 3 calls, $0.0300; 1 of unknown cost, estimated $0.0100",
    ]);
  });

  it("summary says that nothing ran", async () => {
    const { said } = await reflect(["summary"], {}, ["summarize", { workflows: [] }]);

    expect(said).toEqual(["no run ended in the window"]);
  });

  it("hotspots hands over every option, names the runs, the judge to calibrate and the workflows with too few runs", async () => {
    const report = {
      hotspots: [
        {
          ...{ severity: "high", kind: "tool-spin-hotspot", workflow: "support", node: "clerk" },
          ...{ judgeFirstBlocked: true, sampleExecutionIds: ["run-1", "run-2"] },
        },
        {
          ...{ severity: "medium", kind: "cost-pareto-hotspot", workflow: "support" },
          ...{ judgeFirstBlocked: false, sampleExecutionIds: [] },
        },
      ],
      workflows: [
        { workflow: "support", status: "assessed", observedRuns: 30, requiredRuns: 20 },
        { workflow: "digest", status: "insufficient-data", observedRuns: 3, requiredRuns: 20 },
      ],
    };

    const { read, said, outcome } = await reflect(
      ["hotspots"],
      { tenant: "acme", since: "12h", workflow: "support", build: "b-1", experiment: "e-1" },
      ["detectHotspots", report],
    );

    expect(read).toHaveBeenCalledExactlyOnceWith({
      tenantId: "acme",
      sinceMs: Date.parse("2026-12-24T00:00:00.000Z"),
      workflow: "support",
      buildId: "b-1",
      experimentId: "e-1",
    });
    expect(outcome).toEqual({ result: report });
    expect(said).toEqual([
      "high  tool-spin-hotspot  support at clerk  (calibrate the judge first)  runs run-1, run-2",
      "medium  cost-pareto-hotspot  support",
      "digest: insufficient data, 3 of 20 runs",
    ]);
  });

  it("anomalies hands over its kind and its limit, and shows a line for each", async () => {
    const samples = [
      {
        ...{ recordedAt: NOW, bucketKind: "tool-spin", workflow: "support", executionId: "run-1" },
        ...{ primaryNode: "clerk", errorCode: "limit.tool-spin" },
      },
      { recordedAt: NOW, bucketKind: "tool-spin", workflow: "support", executionId: "run-2" },
    ];

    const { read, said } = await reflect(["anomalies"], { bucket: "tool-spin", limit: "2" }, [
      "listAnomalies",
      samples,
    ]);

    expect(read).toHaveBeenCalledExactlyOnceWith({
      tenantId: "default",
      sinceMs: WEEK_AGO,
      workflow: undefined,
      bucketKind: "tool-spin",
      limit: 2,
    });
    expect(said).toEqual([
      "2026-12-24T12:00:00.000Z  tool-spin  support  clerk  limit.tool-spin  run-1",
      "2026-12-24T12:00:00.000Z  tool-spin  support  -  -  run-2",
    ]);
  });

  it("no hotspot and no sample are said", async () => {
    const none = { hotspots: [], workflows: [] };

    expect((await reflect(["hotspots"], {}, ["detectHotspots", none])).said).toEqual([
      "no hotspot in the window",
    ]);
    expect((await reflect(["anomalies"], {}, ["listAnomalies", []])).said).toEqual([
      "no sample in the window",
    ]);
  });

  it("sample shows the one asked for, and one that is not kept is records.not-found", async () => {
    const sample = { executionId: "run-1", structure: { status: "failed" } };

    const found = await reflect(["sample", "run-1"], { tenant: "acme" }, ["getSample", sample]);
    const shown = await reflect(["sample", "run-1"], { tenant: "acme", "show-text": true }, [
      "getSample",
      sample,
    ]);
    const gone = await reflect(["sample", "run-9"], {}, ["getSample", undefined]);

    expect(found.read).toHaveBeenCalledExactlyOnceWith({ tenantId: "acme", executionId: "run-1" });
    expect(shown.read).toHaveBeenCalledExactlyOnceWith({
      tenantId: "acme",
      executionId: "run-1",
      showText: true,
    });
    // a line each: an operator's line shows a line feed as \u{a}, and the whole JSON on one line is not JSON
    expect(found.said).toEqual(JSON.stringify(sample, undefined, 2).split("\n"));
    expect(gone.outcome).toMatchObject({ error: { code: "records.not-found", kind: "language" } });
    expect(gone.close).toHaveBeenCalledOnce();
  });

  it("a refusal of the application is a usage error, and the surface is closed", async () => {
    const refused = new ValidationError.TenantRequired({ operation: "reflection" });

    const { outcome, close } = await reflect(["summary"], {}, ["summarize", refused]);

    expect(outcome).toMatchObject({ error: { code: "run.tenant-required" } });
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([
    [["nothing"], {}],
    [["sample"], {}],
    [["sample", "run-1", "run-2"], {}],
    [["anomalies"], { limit: "0" }],
    [["summary"], { since: "soon" }],
  ] as const)("refuses %j %j before the application starts", async (positionals, values) => {
    const { outcome } = await reflect(positionals, values, ["summarize", {}]);

    expect(outcome).toMatchObject({ error: { kind: "usage" } });
    expect(held.opened).toEqual([]);
  });

  it("every verb is read-only and free, but score, which calls models and writes verdicts", () => {
    const { score, ...reads } = REFLECT_COMMAND.subcommands ?? {};
    expect(score).toMatchObject({ mutates: "writes-store", cost: "llm" });
    for (const leaf of Object.values(reads))
      expect(leaf).toMatchObject({ mutates: "read-only", cost: "free", interactive: "headless" });
  });
});

describe("agboss reflect score (#1664)", () => {
  const report = {
    ...{ passed: 2, failed: 1, noVerdict: 0, alreadyClaimed: 4, discarded: 0 },
    ...{ spentUsd: 0.03, spentTokens: 900, stoppedBy: "spend" },
  };

  it("hands over the limits and the sample, and says what was scored and what stopped it", async () => {
    const { read, said, outcome } = await reflect(
      ["score"],
      {
        ...{ workflow: "support", "max-spend": "0.03", "max-tokens": "900", sample: "0.5" },
        ...{ since: "2026-12-01T00:00:00Z", "idempotency-key": "nightly-24" },
      },
      ["scoreSample", report],
    );

    expect(read).toHaveBeenCalledExactlyOnceWith({
      ...{ tenantId: "default", sinceMs: Date.UTC(2026, 11, 1), workflow: "support" },
      idempotencyKey: "nightly-24",
      ...{ maxSpendUsd: 0.03, maxTokens: 900, sampleRate: 0.5 },
    });
    expect(said).toEqual([
      "2 passed, 1 failed, 0 without a verdict, 4 scored before, 0 discarded; $0.0300, 900 tokens",
      "stopped by: spend",
    ]);
    expect(outcome).toEqual({ result: report });
  });

  it.each([
    [{ workflow: "support" }],
    [{ workflow: "support", "max-tokens": "900" }],
    [{ workflow: "support", "max-spend": "1", "idempotency-key": "" }],
    [{ "max-spend": "1" }],
    [{ workflow: "support", "max-spend": "0" }],
    [{ workflow: "support", "max-tokens": "0" }],
    [{ workflow: "support", "max-spend": "1", sample: "0" }],
    [{ workflow: "support", "max-spend": "1", sample: "1.5" }],
    [{ workflow: "support", "max-spend": "1", sample: "half" }],
  ])("refuses %j before the application starts", async (values) => {
    const { outcome } = await reflect(["score"], values, ["scoreSample", report]);

    expect(outcome).toMatchObject({ error: { kind: "usage" } });
    expect(held.opened).toEqual([]);
  });

  it("names no start when none is given: the same request again is the same request", async () => {
    const values = { workflow: "support", "max-spend": "1", "idempotency-key": "nightly-24" };
    const { read } = await reflect(["score"], values, ["scoreSample", report]);

    expect(read).toHaveBeenCalledWith(expect.objectContaining({ sinceMs: undefined }));
  });

  it("a key in use is a conflict, exit 4", async () => {
    const asked = { workflow: "support", "max-spend": "1", "idempotency-key": "nightly-24" };
    const inUse = new ReflectionScoreKeyError({ isRunning: true });

    expect((await reflect(["score"], asked, ["scoreSample", inUse])).outcome).toMatchObject({
      error: { kind: "conflict", code: "reflection.score-key-in-use" },
    });
  });

  it("a judge that is not certified is exit 8, a history that is not kept a usage error", async () => {
    const asked = { workflow: "support", "max-spend": "1" };
    const refused = new ReflectionJudgeRefusedError({
      ...{ workflow: "support", judge: "tone-judge", refusal: JudgeRefusal.OtherModel },
    });

    expect((await reflect(["score"], asked, ["scoreSample", refused])).outcome).toMatchObject({
      error: { kind: "eval-blocked", code: "reflection.judge-refused" },
    });
    const unkept = new HistoryError.NotConfigured({});
    expect((await reflect(["score"], asked, ["scoreSample", unkept])).outcome).toMatchObject({
      error: { kind: "usage", code: "history.not-configured" },
    });
  });
});

describe("agboss reflect on an application (#1664)", () => {
  it("reads back a run another call of the CLI left, once that call has ended", async () => {
    const cwd = projectFolder("agboss-1664-");
    await pausedRun(cwd, "owner", ["--owner", "user-42", "--thread", "t-42"]);
    const cancel = await operator(cwd, [
      "threads",
      "cancel",
      "t-42",
      "--owner",
      "user-42",
      "--yes",
    ]);
    expect(cancel.code, cancel.call.stderr).toBe(0);

    const summary = await operator(cwd, ["reflect", "summary"]);
    const hotspots = await operator(cwd, ["reflect", "hotspots"]);
    const anomalies = await operator(cwd, ["reflect", "anomalies"]);

    expect(summary.code, summary.call.stderr).toBe(0);
    expect(summary.body.result).toMatchObject({
      totals: { totalRuns: 1, cancelledRuns: 1, heldRuns: 1 },
      workflows: [{ workflow: "limit-pause-workflow" }],
    });
    expect(hotspots.body.result).toMatchObject({
      hotspots: [],
      workflows: [{ status: "insufficient-data", observedRuns: 1 }],
    });
    expect(anomalies.body.result).toMatchObject([{ bucketKind: "incident-or-abandoned-pause" }]);
    const [{ executionId }] = asFixture<[{ executionId: string }]>(anomalies.body.result);
    const sample = await operator(cwd, ["reflect", "sample", executionId]);
    const gone = await operator(cwd, ["reflect", "sample", "exec-gone"]);
    expect(sample.body.result).toMatchObject({ executionId, structure: { status: "cancelled" } });
    expect(sample.call.stderr).not.toContain("\\u{a}");
    expect(sample.call.stderr).toContain(JSON.stringify(sample.body.result, undefined, 2));
    // the thread's owner is a person: no read shows who it is
    expect(JSON.stringify([anomalies.body, sample.body])).not.toContain("user-42");
    expect(gone.code).toBe(3);
    expect(gone.body.error).toMatchObject({ code: "records.not-found" });
  });
});
