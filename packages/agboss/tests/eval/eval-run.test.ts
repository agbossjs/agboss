/**
 * #396 PR 2 — `agboss eval run`'s runner: an `@EvalSuite` on a built application instance, its
 * models by script — history written and turns run on one thread with the case's tenant and
 * execution values, the trajectory check, judges in the frame of the case's last execution, the
 * cascade, pass@k / pass^k over k runs, and the run artifact.
 */
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  CheckStatus,
  EvalCascade,
  EvalRunMode,
  EvalSuite,
  evalCase,
  pastTurn,
  toolCall,
  toolInvariant,
  turn,
  EvalCheckKind,
} from "../../src/eval/index.js";
import { evalRunReportOf } from "../../src/eval/run/read-report.js";
import { runSuiteOn } from "../../src/eval/run/run-suite.js";
import { evalSuiteWarningsOf } from "../../src/eval/suite/check-suite.js";
import { EVAL_RUN_KIND, EVAL_RUN_SCHEMA_VERSION } from "../../src/eval/run/report.js";
import { TestEnvironment } from "../../src/testing/environment.js";
import { callTool, failWith, replyWith } from "../../src/testing/index.js";
import { ModelFailure } from "../../src/models/index.js";
import { usd } from "../../src/units/index.js";
import type { ReplayEntry } from "../../src/eval/replay/entry.js";
import type { ReplayLast } from "../../src/eval/replay/last.js";
import { replayManifestOf } from "../../src/eval/replay/manifest.js";
import type { EvalReplay, ReplayStore } from "../../src/eval/replay/session.js";
import { rescoreReport } from "../../src/eval/rescore/rescore-report.js";
import { RescoreBudgetExceeded, rescorerOf } from "../../src/eval/rescore/rescorer.js";
import { SpendMeter } from "../../src/eval/run/spend-meter.js";
import { judgeKeyOf } from "../../src/testing/scripted-gateway.js";
import type { BuiltApplication } from "../../src/application/create-app.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import {
  AnswerGroundedJudge,
  DeleteOrderTool,
  DeskAgent,
  DeskAnswerDto,
  DeskWorkflowFinish,
  DeskWorkflowStart,
  EvalDeskApplication,
  GetOrderTool,
  HandOverDto,
  RefundRecordedJudge,
  RefundTool,
  judgeReadings,
} from "../flow/fixtures/eval-desk.fixture.js";

const TENANT = { tenantId: "eval-acme", plan: "pro" } as const;

@EvalSuite({
  name: "refunds-eval-suite",
  description: "Refunds: looked up, refunded once, never deleted",
  start: DeskWorkflowStart,
  judges: [RefundRecordedJudge, AnswerGroundedJudge],
  cascade: EvalCascade.StopAtFirstFailure,
  cases: [
    evalCase({
      name: "refund-after-history",
      tenant: TENANT,
      execution: { userId: "eval-user-1" },
      history: [
        pastTurn({
          start: DeskWorkflowStart,
          input: { text: "Never delete my orders." },
          finish: DeskWorkflowFinish,
          output: { text: "Understood." },
        }),
      ],
      turns: [turn({ text: "Hi" }), turn({ text: "Refund order 7, it arrived broken" })],
      tools: {
        required: [toolCall(GetOrderTool, { orderId: "7" }), toolCall(RefundTool)],
        forbidden: [DeleteOrderTool],
        invariants: [toolInvariant(RefundTool, (input) => input.amountCents <= 10_000)],
      },
    }),
  ],
})
class RefundsEvalSuite {}

@EvalSuite({
  name: "run-all-eval-suite",
  description: "Every check runs",
  start: DeskWorkflowStart,
  judges: [RefundRecordedJudge, AnswerGroundedJudge],
  cascade: EvalCascade.RunAll,
  cases: [
    evalCase({
      name: "no-refund",
      tenant: TENANT,
      execution: { userId: "eval-user-2" },
      turns: [turn({ text: "Where is order 8?" })],
      tools: { forbidden: [RefundTool] },
    }),
  ],
})
class RunAllEvalSuite {}

@EvalSuite({
  name: "flaky-eval-suite",
  description: "One case, judged by code only",
  start: DeskWorkflowStart,
  cascade: EvalCascade.StopAtFirstFailure,
  cases: [
    evalCase({
      name: "looks-the-order-up",
      tenant: TENANT,
      execution: { userId: "eval-user-3" },
      turns: [turn({ text: "Where is order 9?" })],
      tools: { required: [toolCall(GetOrderTool, { orderId: "9" })] },
      judges: [AnswerGroundedJudge],
    }),
  ],
})
class FlakyEvalSuite {}

// @ts-expect-error — "gold" is not a plan of DeskTenantContext
@EvalSuite({
  name: "invalid-eval-suite",
  description: "A tenant the application refuses",
  start: DeskWorkflowStart,
  cascade: EvalCascade.RunAll,
  cases: [
    evalCase({
      name: "wrong-plan",
      tenant: { tenantId: "eval-acme", plan: "gold" },
      execution: { userId: "eval-user-4" },
      turns: [turn({ text: "Hi" })],
    }),
  ],
})
class InvalidEvalSuite {}

let environment: TestEnvironment | undefined;

async function evalApp(): Promise<{ env: TestEnvironment; built: BuiltApplication }> {
  const env = await TestEnvironment.of(EvalDeskApplication);
  environment = env;
  return { env, built: await env.newApp() };
}

/** The model judge's answers, in order. */
function scriptJudge(env: TestEnvironment, ...answers: readonly string[]): void {
  const key = judgeKeyOf("answer-grounded-judge");
  env.book.name(key, AnswerGroundedJudge.name);
  env.book.scriptOf(key).thenReturn(...answers.map((answer) => replyWith(answer)));
}

const answer = (text: string) => replyWith(DeskAnswerDto, { text });

afterEach(async () => {
  await environment?.close();
  environment = undefined;
  judgeReadings.length = 0;
});

describe("#396 PR 2: a case's history, turns and contexts", () => {
  it("writes the history, runs the turns on one thread, judges the last in its frame", async () => {
    const { env, built } = await evalApp();
    env
      .mockModel(DeskAgent)
      .thenReturn(
        answer("Hello."),
        callTool(GetOrderTool, { orderId: "7" }),
        callTool(RefundTool, { orderId: "7", amountCents: 5000 }),
        answer("Refunded order 7."),
      );
    scriptJudge(env, "yes");

    const report = await runSuiteOn(built, RefundsEvalSuite, { runs: 1, isolateAttempts: false });

    const [run] = report.cases[0]?.runResults ?? [];
    expect(run?.passed).toBe(true);
    expect(run?.checks.map((check) => [check.check, check.status])).toEqual([
      ["trajectory", CheckStatus.Passed],
      ["refund-recorded-judge", CheckStatus.Passed],
      ["answer-grounded-judge", CheckStatus.Passed],
    ]);
    expect(judgeReadings).toEqual([
      { tenantId: "eval-acme", plan: "pro", executionId: run?.executionId, userId: "eval-user-1" },
    ]);
    expect(run?.tenantId).toBe("eval-acme"); // the case's tenant, kept on the run (#397 PR 5b)
    const turns = await built.infrastructure.records.lastTurns("eval-acme", run?.threadId ?? "", 9);
    expect(turns.map((turn) => turn.task)).toEqual([
      'start desk-workflow-start: {"text":"Never delete my orders."}',
      'start desk-workflow-start: {"text":"Hi"}',
      'start desk-workflow-start: {"text":"Refund order 7, it arrived broken"}',
    ]);
  });

  it("keeps what the judges were shown, masked and plain, so a judge can run again on it (#871)", async () => {
    const { env, built } = await evalApp();
    env
      .mockModel(DeskAgent)
      .thenReturn(
        answer("Hello."),
        callTool(GetOrderTool, { orderId: "7" }),
        callTool(RefundTool, { orderId: "7", amountCents: 5000 }),
        answer("Refunded order 7."),
      );
    scriptJudge(env, "yes");

    const report = await runSuiteOn(built, RefundsEvalSuite, { runs: 1, isolateAttempts: false });

    const [run] = report.cases[0]?.runResults ?? [];
    expect(run?.judged).toMatchObject({
      task: 'start desk-workflow-start: {"text":"Refund order 7, it arrived broken"}',
      finish: "desk-workflow-finish",
      output: { text: "Refunded order 7." },
    });
    expect(run?.judged?.toolCalls.map((call) => call.step.component.name)).toEqual([
      "get-order-tool",
      "refund-tool",
    ]);
    expect(run?.judged?.history).toHaveLength(2);
    // JSON-plain: what the artifact reads back is what the judge was shown
    expect(JSON.parse(JSON.stringify(run?.judged))).toEqual(run?.judged);
    expect(evalRunReportOf(JSON.parse(JSON.stringify(report)))).toEqual({ kind: "read", report });
  });

  it("history turns are written (#396 S6): turns of the thread, not runs to score or save", async () => {
    const { env, built } = await evalApp();
    env
      .mockModel(DeskAgent)
      .thenReturn(
        answer("Hello."),
        callTool(GetOrderTool, { orderId: "7" }),
        callTool(RefundTool, { orderId: "7", amountCents: 5000 }),
        answer("Refunded order 7."),
      );
    scriptJudge(env, "yes");

    const report = await runSuiteOn(built, RefundsEvalSuite, { runs: 1, isolateAttempts: false });

    const { records } = built.infrastructure;
    const threadId = report.cases[0]?.runResults[0]?.threadId ?? "";
    const turns = await records.lastTurns("eval-acme", threadId, 9);
    expect(turns.map((turn) => turn.status)).toEqual([
      ExecutionRecordStatus.Written,
      ExecutionRecordStatus.Answered,
      ExecutionRecordStatus.Answered,
    ]);
  });

  it("a turn that fails ends the run with its error, no checks", async () => {
    const { env, built } = await evalApp();
    env.mockModel(DeskAgent).thenReturnAlways(failWith(ModelFailure.Timeout));

    const report = await runSuiteOn(built, RefundsEvalSuite, { runs: 1 });

    const [run] = report.cases[0]?.runResults ?? [];
    expect(run).toMatchObject({ passed: false, error: { code: "step.agent" } });
    expect(run?.executionId).toBeUndefined();
  });

  it("validates the cases' values before anything runs", async () => {
    const { built } = await evalApp();

    await expect(runSuiteOn(built, InvalidEvalSuite, { runs: 1 })).rejects.toBeInstanceOf(
      ConfigError.EvalCase,
    );
  });
});

describe("#396 PR 2: the trajectory check and the cascade", () => {
  it("names every broken expectation, and skips the judges after it", async () => {
    const { env, built } = await evalApp();
    env
      .mockModel(DeskAgent)
      .thenReturn(
        answer("Hello."),
        callTool(DeleteOrderTool, { orderId: "7" }),
        callTool(RefundTool, { orderId: "7", amountCents: 20_000 }),
        answer("Done."),
      );

    const report = await runSuiteOn(built, RefundsEvalSuite, { runs: 1 });

    const [run] = report.cases[0]?.runResults ?? [];
    expect(run?.passed).toBe(false);
    expect(run?.checks).toEqual([
      {
        check: "trajectory",
        kind: EvalCheckKind.Tools,
        status: CheckStatus.Failed,
        reason:
          'get-order-tool not called with {"orderId":"7"} (required; 0 call(s)); delete-order-tool called (forbidden) in turn 1; refund-tool: 1 call(s) break an invariant in turn 1',
      },
      {
        check: "refund-recorded-judge",
        kind: EvalCheckKind.Judge,
        status: CheckStatus.Skipped,
        skippedBy: "trajectory",
      },
      {
        check: "answer-grounded-judge",
        kind: EvalCheckKind.Judge,
        status: CheckStatus.Skipped,
        skippedBy: "trajectory",
      },
    ]);
    expect(report.summary).toMatchObject({ judgeCalls: 0, skippedByCascade: 2 });
  });

  it("a failed code judge skips the model judge after it", async () => {
    const { env, built } = await evalApp();
    env
      .mockModel(DeskAgent)
      .thenReturn(
        answer("Hello."),
        callTool(GetOrderTool, { orderId: "7" }),
        callTool(RefundTool, { orderId: "7", amountCents: 5000 }),
        callTool(RefundTool, { orderId: "7", amountCents: 5000 }),
        answer("Refunded twice."),
      );

    const report = await runSuiteOn(built, RefundsEvalSuite, { runs: 1 });

    expect(report.cases[0]?.runResults[0]?.checks.slice(1)).toEqual([
      {
        check: "refund-recorded-judge",
        kind: EvalCheckKind.Judge,
        status: CheckStatus.Failed,
        reason: "2 refund call(s), 2 entries",
      },
      {
        check: "answer-grounded-judge",
        kind: EvalCheckKind.Judge,
        status: CheckStatus.Skipped,
        skippedBy: "refund-recorded-judge",
      },
    ]);
  });

  it("RunAll runs every check whatever the ones before decided", async () => {
    const { env, built } = await evalApp();
    env.mockModel(DeskAgent).thenReturn(answer("Order 8 shipped."));
    scriptJudge(env, "yes");

    const report = await runSuiteOn(built, RunAllEvalSuite, { runs: 1 });

    expect(report.cases[0]?.runResults[0]?.checks.map((check) => check.status)).toEqual([
      CheckStatus.Passed,
      CheckStatus.Failed,
      CheckStatus.Passed,
    ]);
    expect(report.summary.judgeCalls).toBe(2);
  });

  it("a run that ends at a finish its judge does not judge fails that check", async () => {
    const { env, built } = await evalApp();
    env.mockModel(DeskAgent).thenReturn(replyWith(HandOverDto, { reason: "not about an order" }));

    const report = await runSuiteOn(built, RunAllEvalSuite, { runs: 1 });

    const [run] = report.cases[0]?.runResults ?? [];
    expect(run?.finish).toBe("hand-over-workflow-finish");
    expect(run?.checks[2]).toEqual({
      check: "answer-grounded-judge",
      kind: EvalCheckKind.Judge,
      status: CheckStatus.Failed,
      reason:
        "the run ended at hand-over-workflow-finish, whose output answer-grounded-judge does not judge",
    });
  });
});

describe("#396 PR 2: pass@k and pass^k over k runs", () => {
  it("k = 3 with one failed run: pass@3, not pass^3 — unstable", async () => {
    const { env, built } = await evalApp();
    env
      .mockModel(DeskAgent)
      .thenReturn(
        callTool(GetOrderTool, { orderId: "9" }),
        answer("Order 9 shipped."),
        answer("I don't know."),
        callTool(GetOrderTool, { orderId: "9" }),
        answer("Order 9 shipped."),
      );
    scriptJudge(env, "yes", "yes");

    const report = await runSuiteOn(built, FlakyEvalSuite, {
      runs: 3,
      mode: EvalRunMode.StabilityMeasurement,
    });

    expect(report.cases[0]).toMatchObject({
      name: "looks-the-order-up",
      planned: 3,
      executed: 3,
      passed: 2,
      failed: 1,
      skipped: 0,
      passAtK: true,
      passHatK: false,
      isUnstable: true,
    });
    expect(report.cases[0]?.runResults.map((run) => run.passed)).toEqual([true, false, true]);
    expect(report.summary).toEqual({
      cases: 1,
      passAtK: 1,
      passAtKUnknown: 0,
      plannedRuns: 3,
      executedRuns: 3,
      skippedRuns: 0,
      passHatK: 0,
      passHatKUnknown: 0,
      unstable: 1,
      judgeCalls: 2,
      skippedByCascade: 1,
    });
  });

  it("the artifact says what it is, its schema, the suite and the workflow it ran on", async () => {
    const { env, built } = await evalApp();
    env
      .mockModel(DeskAgent)
      .thenReturn(
        callTool(GetOrderTool, { orderId: "9" }),
        replyWith(DeskAnswerDto, { text: "Order 9 shipped." }, { cost: usd(0.25) }),
      );
    scriptJudge(env, "yes");

    const report = await runSuiteOn(built, FlakyEvalSuite, { runs: 1 });

    expect(report).toMatchObject({
      kind: EVAL_RUN_KIND,
      schemaVersion: EVAL_RUN_SCHEMA_VERSION,
      suite: "flaky-eval-suite",
      application: { name: "eval-desk-application", version: "1.0.0" },
      workflow: { name: "eval-desk-workflow", version: "1.0.0" },
      start: "desk-workflow-start",
      runs: 1,
      cascade: EvalCascade.StopAtFirstFailure,
      startedAt: new Date("2026-01-05T09:00:00.000Z"),
    });
    expect(report.kind).toBe("agboss.eval-run");
    expect(report.configHash).toMatch(/^\w+/);
    expect(report.cases[0]?.caseHash).toMatch(/^[0-9a-f]{16}$/);
    expect(evalRunReportOf(JSON.parse(JSON.stringify(report)))).toEqual({ kind: "read", report });
    expect(report.spend.totalUsd).toBeCloseTo(0.25);
    expect(report.cases[0]?.runResults[0]?.totalUsd).toBeCloseTo(0.25);
  });

  it("refuses k below 1", async () => {
    const { built } = await evalApp();

    await expect(runSuiteOn(built, FlakyEvalSuite, { runs: 0 })).rejects.toThrow(
      "runs: a whole number from 1, got 0",
    );
  });
});

describe("#396 PR 5: [judge.same-model-family] for a suite's judges", () => {
  it("a model judge of the family of an agent of the start's workflow warns; a code judge does not", () => {
    expect(evalSuiteWarningsOf(EvalDeskApplication, RefundsEvalSuite)).toEqual([
      {
        code: "judge.same-model-family",
        message:
          "refunds-eval-suite: answer-grounded-judge (test/judge) judges desk-agent, whose model " +
          "test/desk is of the same family (test) — a judge grades its own family's answers too " +
          "kindly: give the judge a model of another vendor",
        nodes: ["answer-grounded-judge", "desk-agent"],
      },
    ]);
  });
});

describe("#871: a judge run again on what it was shown, with no agent run", () => {
  const digest = (char: string): string => char.repeat(64);

  class MemoryStore implements ReplayStore {
    readonly files = new Map<string, unknown>();
    read(file: string): unknown {
      return this.files.get(file);
    }
    write(file: string, entry: ReplayEntry | ReplayLast): void {
      this.files.set(file, JSON.parse(JSON.stringify(entry)) as unknown);
    }
  }

  const sessionOf = (store: ReplayStore): EvalReplay => ({
    ttlMs: 3_600_000,
    now: () => new Date(),
    store,
    caseIdentityOf: () => digest("c"),
    manifestOfNode: () => undefined,
    manifestOfStep: () => undefined,
    manifestOfJudge: () => replayManifestOf({ core: digest("a") }),
    decisions: [],
  });

  async function ranOnce() {
    const { env, built } = await evalApp();
    env
      .mockModel(DeskAgent)
      .thenReturn(
        answer("Hello."),
        callTool(GetOrderTool, { orderId: "7" }),
        callTool(RefundTool, { orderId: "7", amountCents: 5000 }),
        answer("Refunded order 7."),
      );
    scriptJudge(env, "yes");
    const report = await runSuiteOn(built, RefundsEvalSuite, { runs: 1, isolateAttempts: false });
    return { env, built, report };
  }

  const JUDGES = new Set(["answer-grounded-judge"]);

  it("a verdict that is in neither the cache nor allowed to be made is missing: no report, no model call", async () => {
    const { built, report } = await ranOnce();
    const rescorer = rescorerOf(RefundsEvalSuite, {
      application: built.assembled.application,
      suiteName: "refunds-eval-suite",
      replay: sessionOf(new MemoryStore()),
    });

    const done = await rescoreReport(report, JUDGES, rescorer);

    expect(done.report).toBeUndefined();
    expect(done.missing).toEqual([
      { caseName: "refund-after-history", run: 1, judge: "answer-grounded-judge" },
    ]);
  });

  it("with the judge's model allowed, the new verdict is made, metered and recorded; the next rescore is a $0 hit", async () => {
    const { env, built, report } = await ranOnce();
    scriptJudge(env, "no");
    const store = new MemoryStore();
    const meter = new SpendMeter({});
    const live = { built, meter };
    const how = {
      application: built.assembled.application,
      suiteName: "refunds-eval-suite",
      replay: sessionOf(store),
    };

    const first = await rescoreReport(
      report,
      JUDGES,
      rescorerOf(RefundsEvalSuite, { ...how, live }),
    );
    const again = await rescoreReport(report, JUDGES, rescorerOf(RefundsEvalSuite, how));

    const verdictOf = (found: typeof first) =>
      found.report?.cases[0]?.runResults[0]?.checks.find(
        (one) => one.check === "answer-grounded-judge",
      );
    expect(verdictOf(first)).toMatchObject({ status: CheckStatus.Failed, reason: "not grounded" });
    expect(verdictOf(first)?.isReplayed).toBeUndefined();
    expect(first.report?.cases[0]).toMatchObject({ passed: 0, failed: 1, passHatK: false });
    expect(verdictOf(again)).toMatchObject({ status: CheckStatus.Failed, isReplayed: true });
    expect(store.files.size).toBeGreaterThan(0);
  });

  it("stops before a live verdict once the limit is reached", async () => {
    const { built, report } = await ranOnce();
    const meter = new SpendMeter({ maxTokens: 0 });
    meter.charge({ usd: 0, tokens: 1 });
    const rescorer = rescorerOf(RefundsEvalSuite, {
      application: built.assembled.application,
      suiteName: "refunds-eval-suite",
      live: { built, meter },
    });

    await expect(rescoreReport(report, JUDGES, rescorer)).rejects.toBeInstanceOf(
      RescoreBudgetExceeded,
    );
  });

  it("a judge the suite does not have, or no cache and no model, gives no verdict", async () => {
    const { built, report } = await ranOnce();
    const rescorer = rescorerOf(RefundsEvalSuite, {
      application: built.assembled.application,
      suiteName: "refunds-eval-suite",
    });

    const unknown = await rescoreReport(report, new Set(["nobody-judge"]), rescorer);
    const none = await rescoreReport(report, JUDGES, rescorer);

    expect(unknown.rescored).toBe(0);
    expect(none.missing).toHaveLength(1);
  });
});
