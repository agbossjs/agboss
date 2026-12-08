/**
 * Unit tests for `agboss eval calibrate` (#871 AC3, decisions 69, 96 & 107) — 3 modes
 * (`--report`, `--traces`, `--judge <J> --live`), directory labels, symlink refusal, fail-closed
 * missing-judged/verdict-only checks, budget caps, and full mutation coverage of `calibrate-cli.ts`,
 * `calibrate-files.ts`, and `calibrate-live.ts`.
 */
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { usd } from "@agboss/core/units";
import {
  CheckStatus,
  EvalCheckKind,
  JudgeFixtureKind,
  type EvalLabel,
  type JudgeFixture,
} from "@agboss/core/eval";
import {
  CalibrateBudgetExceeded,
  DISAGREEMENT_KIND,
  pseudonymOf,
  SpendMeter,
  TRACE_SCORE_KIND,
} from "@agboss/core/internal";
import type { CommandContext } from "../../src/cli/context.js";
import type { CliError } from "../../src/cli/errors.js";

const mocks = vi.hoisted(() => ({
  loadCliApplication: vi.fn(),
  loadEvalSuites: vi.fn(),
  checkEvalSuite: vi.fn(),
  checkedJudgeOf: vi.fn(),
  buildOf: vi.fn(),
  readRunArtifact: vi.fn(),
  runLiveReportCalibration: vi.fn(),
  runLiveFixturesCalibration: vi.fn(),
  runLiveTracesCalibration: vi.fn(),
}));

vi.mock("../../src/cli/cli-application.js", () => ({
  loadCliApplication: mocks.loadCliApplication,
}));

vi.mock("../../src/eval/run-artifact.js", () => ({
  readRunArtifact: mocks.readRunArtifact,
}));

vi.mock("../../src/eval/run-shared.js", () => ({
  buildOf: mocks.buildOf,
}));

vi.mock("@agboss/core/internal", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@agboss/core/internal")>();
  return {
    ...actual,
    loadEvalSuites: mocks.loadEvalSuites,
    checkEvalSuite: mocks.checkEvalSuite,
    checkedJudgeOf: mocks.checkedJudgeOf,
    runLiveReportCalibration: mocks.runLiveReportCalibration,
    runLiveFixturesCalibration: mocks.runLiveFixturesCalibration,
    runLiveTracesCalibration: mocks.runLiveTracesCalibration,
  };
});

import { evalCalibrateCommand } from "../../src/eval/calibrate-cli.js";

const said: string[] = [];

const contextOf = (
  values: Record<string, string | boolean | undefined>,
  cwd: string,
): CommandContext => ({
  command: "eval calibrate",
  positionals: [],
  values,
  json: false,
  io: {
    stdout: { write: () => true },
    stderr: { write: () => true },
    cwd,
    env: {},
    registerTypeScript: false,
  },
  say: (line: string) => said.push(line),
  warn: () => undefined,
});

const refusal = (run: Promise<unknown>) =>
  run.then(
    () => undefined,
    (caught: unknown) => caught as CliError,
  );

const JUDGE = "polite-judge";
class FakeJudge {
  readonly judgeName = JUDGE;
}
class FakeProvider {
  readonly providerName = "fake-provider";
}

const sampleCalibration = (suite = "refunds-eval-suite") => ({
  suite,
  labels: 2,
  matched: 2,
  unmatched: 0,
  judges: [
    {
      judge: JUDGE,
      n: 2,
      labelers: ["alice"],
      agreements: [{ raters: [JUDGE, "alice"] as const, n: 2, observed: 1, kappa: 1 }],
      confusion: [
        {
          labeler: "alice",
          judgePassedLabelerPassed: 1,
          judgePassedLabelerFailed: 0,
          judgeFailedLabelerPassed: 0,
          judgeFailedLabelerFailed: 1,
        },
      ],
      disagreements: [],
      metrics: [],
      tpr: 1,
      tnr: 1,
    },
  ],
});

const runResultOf = (run: number, withJudged: boolean) => ({
  run,
  threadId: `t${String(run)}`,
  executionId: `e${String(run)}`,
  passed: true,
  checks: [{ check: JUDGE, kind: EvalCheckKind.Judge, status: CheckStatus.Passed }],
  ...(withJudged
    ? {
        judged: {
          task: 'start s: {"text":"hi"}',
          finish: "f",
          output: { text: "ok" },
          toolCalls: [],
          retrievals: [],
          history: [],
        },
      }
    : {}),
  executionUsd: usd(0),
  judgeUsd: usd(0),
  totalUsd: usd(0),
});

const sampleReport = (withJudged = true, suite = "refunds-eval-suite", runCount = 1) => ({
  kind: "agboss.eval-run",
  schemaVersion: 6,
  suite,
  application: { name: "app", version: "1.0.0" },
  workflow: { name: "wf", version: "1.0.0" },
  configHash: "cfg",
  start: "start",
  runs: runCount,
  mode: "stability",
  cascade: "run-all",
  startedAt: new Date("2026-12-01T00:00:00.000Z"),
  endedAt: new Date("2026-12-01T00:00:01.000Z"),
  cases: [
    {
      name: "c1",
      caseHash: "h1",
      planned: runCount,
      executed: runCount,
      passed: runCount,
      failed: 0,
      skipped: 0,
      passAtK: true,
      passHatK: true,
      runResults: Array.from({ length: runCount }, (_, i) => runResultOf(i + 1, withJudged)),
    },
  ],
  summary: { cases: 1, passed: 1, failed: 0 },
  spend: { executionUsd: usd(0), judgeUsd: usd(0), totalUsd: usd(0) },
});

const exportedTraceLine = () =>
  JSON.stringify({
    executionId: "e1",
    tenantId: "acme",
    threadId: "t1",
    status: "finished",
    workflow: { name: "wf", version: "1.0.0" },
    start: { name: "s", kind: "workflow-start" },
    finish: { name: "f", kind: "workflow-finish" },
    input: { text: "hi" },
    output: { text: "ok" },
    contexts: { tenant: { tenantId: "acme", weight: 1 }, execution: {} },
    toolCalls: [],
    steps: [],
    children: [],
  });

const traceScoreLine = (suite: string, executionId: string) =>
  JSON.stringify({
    kind: TRACE_SCORE_KIND,
    schemaVersion: 1,
    suite,
    tenantId: "acme",
    executionId,
    workflow: "wf",
    startedAt: "2026-12-01T00:00:00.000Z",
    status: "finished",
    passed: true,
    checks: [{ check: JUDGE, kind: EvalCheckKind.Judge, status: CheckStatus.Passed }],
    spentUsd: 0,
    spentTokens: 0,
  });

describe("eval calibrate (3 modes, files, live, refusals)", () => {
  const close = vi.fn();
  const application = { name: "App" };
  const built = { app: { close } };
  let root: string;
  let suiteMeta: {
    readonly name: string;
    readonly judges: readonly (typeof FakeJudge)[];
    readonly cases: readonly { readonly judges?: readonly (typeof FakeJudge)[] }[];
    readonly modelProvider?: typeof FakeProvider;
  };

  beforeEach(() => {
    said.length = 0;
    for (const mock of [...Object.values(mocks), close]) mock.mockReset();
    root = mkdtempSync(join(tmpdir(), "agboss-calibrate-cli-"));
    mkdirSync(join(root, "eval", "labels"), { recursive: true });
    suiteMeta = {
      name: "refunds-eval-suite",
      judges: [FakeJudge],
      cases: [{ judges: undefined }],
      modelProvider: FakeProvider,
    };
    mocks.loadCliApplication.mockResolvedValue({ application });
    mocks.loadEvalSuites.mockResolvedValue([
      { name: "refunds-eval-suite", file: join(root, "s.eval-suite.ts"), suite: "S" },
    ]);
    mocks.checkEvalSuite.mockImplementation(() => suiteMeta);
    mocks.checkedJudgeOf.mockReturnValue({ cls: FakeJudge, meta: { name: JUDGE } });
    mocks.buildOf.mockResolvedValue(built);
    mocks.readRunArtifact.mockReturnValue(sampleReport(true));
    const liveOut = {
      calibration: sampleCalibration(),
      evaluated: 2,
      spent: { spentUsd: usd(0.02), spentTokens: 120 },
    };
    mocks.runLiveReportCalibration.mockResolvedValue(liveOut);
    mocks.runLiveFixturesCalibration.mockResolvedValue({
      ...liveOut,
      calibration: sampleCalibration(JUDGE),
    });
    mocks.runLiveTracesCalibration.mockResolvedValue({
      ...liveOut,
      calibration: sampleCalibration("production-traces"),
    });
  });

  it("refuses missing source, multiple sources, and --live without --judge", async () => {
    const none = await refusal(evalCalibrateCommand(contextOf({}, root)));
    expect([none?.kind, none?.code]).toEqual(["usage", "usage.option-missing"]);
    expect(none?.message).toBe(
      "name a source: --report <run.json>, --traces <score-traces.jsonl>, or --fixtures <path> (with --live) — see agboss help eval calibrate",
    );

    const both = await refusal(
      evalCalibrateCommand(contextOf({ report: "a.json", traces: "b.jsonl" }, root)),
    );
    expect([both?.kind, both?.code]).toEqual(["usage", "usage.option-value"]);
    expect(both?.message).toBe(
      "give only one of --report, --traces, or --fixtures — see agboss help eval calibrate",
    );

    const liveNoJudge = await refusal(
      evalCalibrateCommand(contextOf({ report: "a.json", live: true }, root)),
    );
    expect([liveNoJudge?.kind, liveNoJudge?.code]).toEqual(["usage", "usage.option-missing"]);
    expect(liveNoJudge?.message).toBe(
      "option --live requires --judge <Judge> — see agboss help eval calibrate",
    );
  });

  it("refuses --fixtures without --live, --fixtures with --labels, and invalid budgets", async () => {
    const fixOffline = await refusal(
      evalCalibrateCommand(contextOf({ fixtures: "f.jsonl" }, root)),
    );
    expect([fixOffline?.kind, fixOffline?.code]).toEqual(["usage", "usage.option-value"]);
    expect(fixOffline?.message).toBe(
      "option --fixtures requires --live --judge <Judge> — see agboss help eval calibrate",
    );

    const fixLabels = await refusal(
      evalCalibrateCommand(
        contextOf({ fixtures: "f.jsonl", labels: "l.jsonl", live: true, judge: JUDGE }, root),
      ),
    );
    expect([fixLabels?.kind, fixLabels?.code]).toEqual(["usage", "usage.option-value"]);
    expect(fixLabels?.message).toBe(
      "option --fixtures already carries expected verdicts: omit --labels — see agboss help eval calibrate",
    );

    const badSpend = await refusal(
      evalCalibrateCommand(
        contextOf({ report: "a.json", live: true, judge: JUDGE, "max-spend": "-1" }, root),
      ),
    );
    expect([badSpend?.kind, badSpend?.code]).toEqual(["usage", "usage.option-value"]);
    expect(mocks.loadCliApplication).not.toHaveBeenCalled();
  });

  it("reads a directory of .jsonl label files, refuses symlinks and mismatched runIds", async () => {
    const labelsDir = join(root, "labels-dir");
    mkdirSync(labelsDir);
    const l1: EvalLabel = {
      runId: "c1#1",
      executionId: "e1",
      judge: JUDGE,
      labeler: "alice",
      passed: true,
      failureTags: [],
    };
    const l2: EvalLabel = {
      runId: "c1#1",
      executionId: "e1",
      judge: JUDGE,
      labeler: "bob",
      passed: false,
      failureTags: ["tone"],
    };
    writeFileSync(join(labelsDir, "a.jsonl"), `${JSON.stringify(l1)}\n`);
    writeFileSync(join(labelsDir, "b.jsonl"), `${JSON.stringify(l2)}\n`);
    writeFileSync(join(labelsDir, "readme.txt"), "ignored non-jsonl");

    const out = await evalCalibrateCommand(
      contextOf({ report: "r.json", labels: labelsDir }, root),
    );
    expect(out.result).toMatchObject({
      reportFile: "r.json",
      labelsFile: labelsDir,
      matched: 2,
      unmatched: 0,
    });
    expect(said.join("\n")).toContain("rates: TPR=1.00  TNR=0.00");

    // Mismatched runId vs executionId triggers calibrateJudges invalid branch
    const badRunId = join(root, "mismatch.jsonl");
    writeFileSync(badRunId, `${JSON.stringify({ ...l1, runId: "other#99" })}\n`);
    const mismatch = await refusal(
      evalCalibrateCommand(contextOf({ report: "r.json", labels: badRunId }, root)),
    );
    expect([mismatch?.kind, mismatch?.code]).toEqual(["usage", "eval.labels-invalid"]);
    expect(mismatch?.message).toContain("is not a labels file:");

    // Symlink attack refused
    const target = join(root, "real.jsonl");
    writeFileSync(target, `${JSON.stringify(l1)}\n`);
    const link = join(root, "link.jsonl");
    symlinkSync(target, link);
    const sym = await refusal(
      evalCalibrateCommand(contextOf({ report: "r.json", labels: link }, root)),
    );
    expect([sym?.kind, sym?.code]).toEqual(["usage", "eval.labels-invalid"]);
    expect(sym?.message).toContain("symbolic link");

    // Symlink inside directory refused
    symlinkSync(target, join(labelsDir, "c.jsonl"));
    const dirSym = await refusal(
      evalCalibrateCommand(contextOf({ report: "r.json", labels: labelsDir }, root)),
    );
    expect([dirSym?.kind, dirSym?.code]).toEqual(["usage", "eval.labels-invalid"]);
    expect(dirSym?.message).toContain("symbolic link");
  });

  it("calibrates --traces offline with explicit and default labels and refuses bad/missing traces", async () => {
    const tracesFile = join(root, "scores.jsonl");
    writeFileSync(tracesFile, `${traceScoreLine("refunds-eval-suite", "exec-1")}\n`);
    const disagreement = JSON.stringify({
      kind: DISAGREEMENT_KIND,
      schemaVersion: 1,
      runId: pseudonymOf("acme", "exec-1"),
      workflow: "wf",
      node: "agent",
      judge: JUDGE,
      judgePassed: true,
      humans: ["negative-feedback"],
    });
    const labelsFile = join(root, "disagreements.jsonl");
    writeFileSync(labelsFile, `${disagreement}\n`);
    writeFileSync(join(root, "eval", "labels", "refunds-eval-suite.jsonl"), `${disagreement}\n`);

    // Explicit --labels
    const out = await evalCalibrateCommand(
      contextOf({ traces: tracesFile, labels: labelsFile }, root),
    );
    expect(out.result).toMatchObject({
      tracesFile,
      labelsFile,
      suite: "refunds-eval-suite",
      matched: 1,
      unmatched: 0,
    });
    expect(said.join("\n")).toContain(`refunds-eval-suite against ${labelsFile}:`);
    expect(mocks.loadCliApplication).not.toHaveBeenCalled();

    // Default eval/labels/<onlySuite>.jsonl when --labels omitted on single-suite traces
    said.length = 0;
    const defOut = await evalCalibrateCommand(contextOf({ traces: tracesFile }, root));
    expect(defOut.result).toMatchObject({
      tracesFile,
      labelsFile: "eval/labels/refunds-eval-suite.jsonl",
      matched: 1,
    });
    expect(said.join("\n")).toContain(
      "refunds-eval-suite against eval/labels/refunds-eval-suite.jsonl:",
    );

    // Missing traces file
    const missing = await refusal(
      evalCalibrateCommand(contextOf({ traces: "missing.jsonl", labels: labelsFile }, root)),
    );
    expect([missing?.kind, missing?.code]).toEqual(["usage", "eval.traces-not-found"]);
    expect(missing?.message).toBe("no traces file at missing.jsonl");

    // Invalid traces file
    const badFile = join(root, "bad-traces.jsonl");
    writeFileSync(badFile, "{not-json\n");
    const invalid = await refusal(
      evalCalibrateCommand(contextOf({ traces: badFile, labels: labelsFile }, root)),
    );
    expect([invalid?.kind, invalid?.code]).toEqual(["usage", "eval.traces-invalid"]);
    expect(invalid?.message).toContain(`${badFile} is not a trace-scores file: line 1:`);

    // Missing --labels when traces span multiple suites
    const multiFile = join(root, "multi.jsonl");
    writeFileSync(multiFile, `${traceScoreLine("s1", "e1")}\n${traceScoreLine("s2", "e2")}\n`);
    const noLabels = await refusal(evalCalibrateCommand(contextOf({ traces: multiFile }, root)));
    expect([noLabels?.kind, noLabels?.code]).toEqual(["usage", "usage.option-missing"]);
    expect(noLabels?.message).toBe(
      "option --labels <file-or-dir> is required when --traces does not belong to a single suite — see agboss help eval calibrate",
    );
  });

  it("runs --live on --report with budgets, suiteMeta resolution, and default/explicit labels", async () => {
    const labelsFile = join(root, "eval", "labels", "refunds-eval-suite.jsonl");
    const labelLine = JSON.stringify({
      runId: "c1#1",
      executionId: "e1",
      judge: JUDGE,
      labeler: "alice",
      passed: true,
      failureTags: [],
    });
    writeFileSync(labelsFile, `${labelLine}\n`);

    // Multiple suites: other-suite + refunds-eval-suite (with judge inside case.judges)
    const otherMeta = { name: "other-suite", judges: [], cases: [{ judges: undefined }] };
    suiteMeta = {
      name: "refunds-eval-suite",
      judges: [],
      cases: [{ judges: undefined }, { judges: [FakeJudge] }],
      modelProvider: FakeProvider,
    };
    mocks.loadEvalSuites.mockResolvedValue([
      { name: "other-suite", file: join(root, "o.eval-suite.ts"), suite: "O" },
      { name: "refunds-eval-suite", file: join(root, "s.eval-suite.ts"), suite: "S" },
    ]);
    mocks.checkEvalSuite.mockImplementation((_app, s) => (s === "O" ? otherMeta : suiteMeta));

    const out = await evalCalibrateCommand(
      contextOf(
        { report: "r.json", live: true, judge: JUDGE, "max-spend": "1.0", "max-tokens": "5000" },
        root,
      ),
    );
    expect(out.result).toMatchObject({
      live: true,
      judge: JUDGE,
      reportFile: "r.json",
      labelsFile: "eval/labels/refunds-eval-suite.jsonl",
      evaluated: 2,
      spent: { spentUsd: 0.02, spentTokens: 120 },
    });
    expect(said.join("\n")).toContain("live judge polite-judge: 2 evaluated");
    expect(said.join("\n")).toContain(
      "refunds-eval-suite against eval/labels/refunds-eval-suite.jsonl:",
    );
    expect(close).toHaveBeenCalledTimes(1);

    const callArg = mocks.runLiveReportCalibration.mock.calls[0]?.[0] as {
      built: unknown;
      judge: unknown;
      report: unknown;
      labels: unknown[];
      meter: SpendMeter;
      suiteMeta?: unknown;
    };
    expect(callArg.built).toBe(built);
    expect(callArg.judge).toBe(FakeJudge);
    expect(callArg.suiteMeta).toBe(suiteMeta);
    expect(callArg.labels).toHaveLength(1);
    expect(callArg.meter.report()).toMatchObject({ maxSpendUsd: 1, maxTokens: 5000 });
    expect(mocks.checkedJudgeOf).toHaveBeenCalledWith("eval calibrate", FakeJudge);

    // Without budgets and with report suite name not matching loaded suites (suiteMeta omitted)
    mocks.readRunArtifact.mockReturnValue(sampleReport(true, "unmatched-suite"));
    const explicitLabels = join(root, "custom-labels.jsonl");
    writeFileSync(explicitLabels, `${labelLine}\n`);
    await evalCalibrateCommand(
      contextOf({ report: "r.json", labels: explicitLabels, live: true, judge: JUDGE }, root),
    );
    const secondArg = mocks.runLiveReportCalibration.mock.calls[1]?.[0] as {
      meter: SpendMeter;
      suiteMeta?: unknown;
    };
    expect("suiteMeta" in secondArg).toBe(false);
    expect("maxSpendUsd" in secondArg.meter.report()).toBe(false);
    expect("maxTokens" in secondArg.meter.report()).toBe(false);
  });

  it("fails closed on missing judged snapshots, unknown judge, budget exceeded, and unexpected live errors", async () => {
    const labelsFile = join(root, "eval", "labels", "refunds-eval-suite.jsonl");
    writeFileSync(
      labelsFile,
      `${JSON.stringify({ runId: "c1#1", executionId: "e1", judge: JUDGE, labeler: "alice", passed: true, failureTags: [] })}\n`,
    );

    // 4 runs missing judged → sample lists first 3 comma-separated
    mocks.readRunArtifact.mockReturnValue(sampleReport(false, "refunds-eval-suite", 4));
    const noJudged = await refusal(
      evalCalibrateCommand(contextOf({ report: "r.json", live: true, judge: JUDGE }, root)),
    );
    expect([noJudged?.kind, noJudged?.code]).toEqual(["eval-blocked", "eval.calibrate-no-judged"]);
    expect(noJudged?.message).toBe(
      "4 run(s) kept no judged snapshot (c1#1, c1#2, c1#3): re-run the suite with --report to capture judge inputs",
    );
    expect(mocks.buildOf).not.toHaveBeenCalled();

    // Unknown judge fails closed
    mocks.readRunArtifact.mockReturnValue(sampleReport(true));
    const unknown = await refusal(
      evalCalibrateCommand(contextOf({ report: "r.json", live: true, judge: "ghost\u001b" }, root)),
    );
    expect([unknown?.kind, unknown?.code]).toEqual(["usage", "usage.option-value"]);
    expect(unknown?.message).toBe(
      'no judge named "ghost\\u{1b}" in an eval suite of the application — see agboss help eval calibrate',
    );

    // Budget exceeded maps to exit 8 eval.budget-exceeded and closes app
    mocks.runLiveReportCalibration.mockRejectedValueOnce(
      new CalibrateBudgetExceeded({ message: "limit reached" }),
    );
    const capped = await refusal(
      evalCalibrateCommand(contextOf({ report: "r.json", live: true, judge: JUDGE }, root)),
    );
    expect([capped?.kind, capped?.code]).toEqual(["eval-blocked", "eval.budget-exceeded"]);
    expect(capped?.message).toBe("the limit of the live calibration was reached");
    expect(close).toHaveBeenCalledTimes(1);

    // Unexpected error is rethrown (not masked as budget-exceeded) and still closes app
    mocks.runLiveReportCalibration.mockRejectedValueOnce(new Error("boom"));
    await expect(
      evalCalibrateCommand(contextOf({ report: "r.json", live: true, judge: JUDGE }, root)),
    ).rejects.toThrow("boom");
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("runs --live on --fixtures and refuses missing/invalid fixtures", async () => {
    const fixFile = join(root, "judge.fixtures.jsonl");
    const fixture: JudgeFixture = {
      id: "mp-1",
      kind: JudgeFixtureKind.MustPass,
      finish: "f",
      output: { text: "ok" },
      task: 'start s: {"text":"hi"}',
    };
    writeFileSync(fixFile, `${JSON.stringify(fixture)}\n`);

    const fixOut = await evalCalibrateCommand(
      contextOf({ fixtures: fixFile, live: true, judge: JUDGE }, root),
    );
    expect(fixOut.result).toMatchObject({
      live: true,
      judge: JUDGE,
      fixturesFile: fixFile,
      evaluated: 2,
    });
    expect(said.join("\n")).toContain(`${JUDGE} against ${fixFile}:`);
    expect(close).toHaveBeenCalledTimes(1);
    const fixArg = mocks.runLiveFixturesCalibration.mock.calls[0]?.[0] as {
      built: unknown;
      judge: unknown;
      fixtures: unknown[];
      suiteProvider?: unknown;
    };
    expect(fixArg.built).toBe(built);
    expect(fixArg.judge).toBe(FakeJudge);
    expect(fixArg.fixtures).toHaveLength(1);
    expect(fixArg.suiteProvider).toBe(FakeProvider);

    // Without suite modelProvider, suiteProvider key is omitted
    suiteMeta = { name: "refunds-eval-suite", judges: [FakeJudge], cases: [] };
    await evalCalibrateCommand(contextOf({ fixtures: fixFile, live: true, judge: JUDGE }, root));
    const fixArgNoProv = mocks.runLiveFixturesCalibration.mock.calls[1]?.[0] as Record<
      string,
      unknown
    >;
    expect("suiteProvider" in fixArgNoProv).toBe(false);

    const missingFix = await refusal(
      evalCalibrateCommand(contextOf({ fixtures: "none.jsonl", live: true, judge: JUDGE }, root)),
    );
    expect([missingFix?.kind, missingFix?.code]).toEqual(["usage", "eval.fixtures-not-found"]);
    expect(missingFix?.message).toBe("no fixtures file at none.jsonl");

    const badFix = join(root, "bad-fix.jsonl");
    writeFileSync(badFix, "{bad\n");
    const invFix = await refusal(
      evalCalibrateCommand(contextOf({ fixtures: badFix, live: true, judge: JUDGE }, root)),
    );
    expect([invFix?.kind, invFix?.code]).toEqual(["usage", "eval.fixtures-invalid"]);
    expect(invFix?.message).toContain(`${badFix} is not a judge fixtures file: line 1:`);
  });

  it("runs --live on --traces (exported records) with and without suiteProvider", async () => {
    const expFile = join(root, "exported.jsonl");
    writeFileSync(expFile, `${exportedTraceLine()}\n`);
    const labelsFile = join(root, "labels.jsonl");
    writeFileSync(
      labelsFile,
      `${JSON.stringify({ runId: "e1", executionId: "e1", judge: JUDGE, labeler: "alice", passed: true, failureTags: [] })}\n`,
    );

    const traceOut = await evalCalibrateCommand(
      contextOf({ traces: expFile, labels: labelsFile, live: true, judge: JUDGE }, root),
    );
    expect(traceOut.result).toMatchObject({
      live: true,
      judge: JUDGE,
      tracesFile: expFile,
      labelsFile,
      evaluated: 2,
    });
    expect(said.join("\n")).toContain(`production-traces against ${labelsFile}:`);
    const traceArg = mocks.runLiveTracesCalibration.mock.calls[0]?.[0] as {
      built: unknown;
      judge: unknown;
      records: unknown[];
      labels: unknown[];
      suiteProvider?: unknown;
    };
    expect(traceArg.built).toBe(built);
    expect(traceArg.judge).toBe(FakeJudge);
    expect(traceArg.records).toHaveLength(1);
    expect(traceArg.labels).toHaveLength(1);
    expect(traceArg.suiteProvider).toBe(FakeProvider);

    // Without suite modelProvider, suiteProvider key is omitted
    suiteMeta = { name: "refunds-eval-suite", judges: [FakeJudge], cases: [] };
    await evalCalibrateCommand(
      contextOf({ traces: expFile, labels: labelsFile, live: true, judge: JUDGE }, root),
    );
    const traceArgNoProv = mocks.runLiveTracesCalibration.mock.calls[1]?.[0] as Record<
      string,
      unknown
    >;
    expect("suiteProvider" in traceArgNoProv).toBe(false);
  });

  it("refuses --live --traces missing --labels, missing/invalid files, or verdict-only traces", async () => {
    const expFile = join(root, "exported.jsonl");
    writeFileSync(expFile, `${exportedTraceLine()}\n`);
    const labelsFile = join(root, "labels.jsonl");
    writeFileSync(
      labelsFile,
      `${JSON.stringify({ runId: "e1", executionId: "e1", judge: JUDGE, labeler: "alice", passed: true, failureTags: [] })}\n`,
    );

    const check = async (
      values: Record<string, string | boolean | undefined>,
      kind: string,
      code: string,
      part?: string,
    ) => {
      const err = await refusal(evalCalibrateCommand(contextOf(values, root)));
      expect([err?.kind, err?.code]).toEqual([kind, code]);
      if (part !== undefined) expect(err?.message).toContain(part);
    };

    await check(
      { traces: expFile, live: true, judge: JUDGE },
      "usage",
      "usage.option-missing",
      "option --labels <file-or-dir> is required with --traces --live — see agboss help eval calibrate",
    );
    await check(
      { traces: "missing-live.jsonl", labels: labelsFile, live: true, judge: JUDGE },
      "usage",
      "eval.traces-not-found",
      "no traces file at missing-live.jsonl",
    );
    const badLive = join(root, "bad-live.jsonl");
    writeFileSync(badLive, "{bad\n");
    await check(
      { traces: badLive, labels: labelsFile, live: true, judge: JUDGE },
      "usage",
      "eval.traces-invalid",
      `${badLive} is not an exported traces file: line 1:`,
    );
    const scoreFile = join(root, "scores-only.jsonl");
    writeFileSync(scoreFile, `${JSON.stringify({ kind: TRACE_SCORE_KIND, schemaVersion: 1 })}\n`);
    await check(
      { traces: scoreFile, labels: labelsFile, live: true, judge: JUDGE },
      "eval-blocked",
      "eval.calibrate-no-judged",
    );
  });
});
