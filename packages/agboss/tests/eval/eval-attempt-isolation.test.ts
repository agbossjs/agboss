/**
 * #884 PR 1 — every attempt (each run of a case, each variant) runs on an instance of its own with
 * in-memory stores: sequential ids never collide, a ledger never carries over, the hooks are told
 * who the attempt is, and the suite's spend meter stops the run at `--max-spend` / `--max-tokens`.
 */
import { secret } from "../../src/environments/secret.js";
import { applicationOf } from "../../src/application/assemble.js";
import { existsSync } from "node:fs";
import { Application } from "../../src/application/application.js";
import { DatabaseStorage } from "../../src/storage/storage-decorators.js";
import { SqliteDriver } from "../../src/storage/drivers.js";
import { isolatedAssembledOf } from "../../src/eval/run/attempt-isolation.js";
import { hours } from "../../src/units/index.js";
import { Clock } from "../../src/infrastructure/clock.js";
import { retentionSourcesOf } from "../../src/application/retention-sources.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  EvalBudgetLimit,
  EvalCascade,
  EvalRunMode,
  EvalStopReason,
  EvalSuite,
  evalCase,
  toolCall,
  turn,
  type EvalAttempt,
} from "../../src/eval/index.js";
import { runSuiteOn } from "../../src/eval/run/run-suite.js";
import { calibrateJudges } from "../../src/eval/calibrate/calibrate.js";
import { Judge, JudgeVerdict, type JudgeInput } from "../../src/index.js";
import { SpendMeter } from "../../src/eval/run/spend-meter.js";
import { attemptOf } from "../../src/eval/run/attempt-scope.js";
import { TestEnvironment } from "../../src/testing/environment.js";
import { callTool, replyWith } from "../../src/testing/index.js";
import type { BuiltApplication } from "../../src/application/create-app.js";
import { targetOf } from "../../src/app/store-call-bound.js";
import { usd } from "../../src/units/index.js";
import {
  DeskAgent,
  DeskAnswerDto,
  DeskWorkflowStart,
  EvalDeskApplication,
  GetOrderTool,
  EvalDeskModelProvider,
  EvalDeskWorkflow,
  DeskTenantContext,
  DeskExecutionContext,
  EvalEmailPiiPolicy,
} from "../flow/fixtures/eval-desk.fixture.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";

const seen: EvalAttempt[] = [];

@EvalSuite({
  name: "isolated-eval-suite",
  start: DeskWorkflowStart,
  runs: 3,
  cascade: EvalCascade.RunAll,
  beforeAttempt: (attempt) => {
    seen.push(attempt);
  },
  cases: [
    evalCase({
      name: "lookup",
      tenant: { tenantId: "eval-acme", plan: "pro" },
      execution: { userId: "eval-user-1" },
      turns: [turn({ text: "Where is order 7?" })],
      tools: { required: [toolCall(GetOrderTool, { orderId: "7" })] },
    }),
  ],
})
class IsolatedEvalSuite {}

let environment: TestEnvironment | undefined;

async function evalApp(): Promise<{ env: TestEnvironment; built: BuiltApplication }> {
  const env = await TestEnvironment.of(EvalDeskApplication);
  environment = env;
  return { env, built: await env.newApp() };
}

afterEach(async () => {
  await environment?.close();
  environment = undefined;
  seen.length = 0;
});

const answer = (text: string) => replyWith(DeskAnswerDto, { text });

describe("#884: the attempt's identity", () => {
  it("an attempt is told its case, run, variant, worker and a stable id", () => {
    expect(attemptOf("s", { case: "c", run: 2 })).toEqual({
      case: "c",
      run: 2,
      workerId: "worker-1",
      attemptId: "s/c/2",
    });
    expect(attemptOf("s", { case: "c", run: 2, variant: 1 }, "worker-3")).toEqual({
      case: "c",
      run: 2,
      variant: 1,
      workerId: "worker-3",
      attemptId: "s/c/2/v1",
    });
  });

  it("beforeAttempt gets the same ids on every run of the suite", async () => {
    const { env, built } = await evalApp();
    env
      .mockModel(DeskAgent)
      .thenReturn(
        callTool(GetOrderTool, { orderId: "7" }),
        answer("Shipped."),
        callTool(GetOrderTool, { orderId: "7" }),
        answer("Shipped."),
        callTool(GetOrderTool, { orderId: "7" }),
        answer("Shipped."),
      );
    await runSuiteOn(built, IsolatedEvalSuite, { mode: EvalRunMode.StabilityMeasurement });
    expect(seen.map((attempt) => attempt.attemptId)).toEqual([
      "isolated-eval-suite/lookup/1",
      "isolated-eval-suite/lookup/2",
      "isolated-eval-suite/lookup/3",
    ]);
    expect(new Set(seen.map((attempt) => attempt.workerId))).toEqual(new Set(["worker-1"]));
  });
});

describe("#884: each attempt has its own stores", () => {
  it("every attempt runs on an instance of its own: the base instance is never executed on", async () => {
    const { env, built } = await evalApp();
    env
      .mockModel(DeskAgent)
      .thenReturn(
        callTool(GetOrderTool, { orderId: "7" }),
        answer("Shipped."),
        callTool(GetOrderTool, { orderId: "7" }),
        answer("Shipped."),
      );
    const rebuilt: BuiltApplication[] = [];
    const rebuild = built.rebuild.bind(built);
    const spied = {
      ...built,
      rebuild: async (change?: Parameters<typeof rebuild>[0]) => {
        const one = await rebuild(change);
        rebuilt.push(one);
        return one;
      },
    } as BuiltApplication;
    const report = await runSuiteOn(spied, IsolatedEvalSuite, { runs: 2 });
    expect(report.cases[0]?.passed).toBe(2);
    expect(rebuilt).toHaveLength(2);
    expect(new Set(rebuilt.map((one) => one.infrastructure.costLedger)).size).toBe(2);
    expect(
      rebuilt.every((one) => one.infrastructure.costLedger !== built.infrastructure.costLedger),
    ).toBe(true);
    // the provider rate limits are the suite's: one repository for every attempt
    expect(
      rebuilt.every(
        (one) =>
          targetOf(one.infrastructure.rateLimits) === targetOf(built.infrastructure.rateLimits),
      ),
    ).toBe(true);
  });

  it("isolateAttempts: false runs every attempt on the given instance", async () => {
    const { env, built } = await evalApp();
    env
      .mockModel(DeskAgent)
      .thenReturn(callTool(GetOrderTool, { orderId: "7" }), answer("Shipped."));
    const report = await runSuiteOn(built, IsolatedEvalSuite, { runs: 1, isolateAttempts: false });
    expect(report.cases[0]?.passed).toBe(1);
  });

  it("gives every isolated attempt a unique executionId and threadId so eval calibrate does not collide", async () => {
    @Judge({
      name: "always-ok-judge",
      description: "Passes every desk answer",
      output: DeskAnswerDto,
    })
    class AlwaysOkJudge {
      judge(_input: JudgeInput<DeskAnswerDto>): JudgeVerdict {
        return JudgeVerdict.passed();
      }
    }

    @EvalSuite({
      name: "unique-ids-eval-suite",
      start: DeskWorkflowStart,
      runs: 2,
      cascade: EvalCascade.RunAll,
      judges: [AlwaysOkJudge],
      cases: [
        evalCase({
          name: "first-case",
          tenant: { tenantId: "eval-acme", plan: "pro" },
          execution: { userId: "eval-user-1" },
          turns: [turn({ text: "Where is order 7?" })],
        }),
        evalCase({
          name: "second-case",
          tenant: { tenantId: "eval-acme", plan: "pro" },
          execution: { userId: "eval-user-1" },
          turns: [turn({ text: "Where is order 8?" })],
        }),
      ],
    })
    class UniqueIdsEvalSuite {}

    const { env, built } = await evalApp();
    env
      .mockModel(DeskAgent)
      .thenReturn(answer("One."), answer("Two."), answer("Three."), answer("Four."));

    const report = await runSuiteOn(built, UniqueIdsEvalSuite, {
      mode: EvalRunMode.StabilityMeasurement,
      runs: 2,
    });

    const runs = report.cases.flatMap((c) => c.runResults.map((r) => ({ caseName: c.name, r })));
    expect(runs).toHaveLength(4);
    const executionIds = runs.map(({ r }) => r.executionId);
    const threadIds = runs.map(({ r }) => r.threadId);
    expect(new Set(executionIds).size).toBe(4);
    expect(new Set(threadIds).size).toBe(4);

    const labels = runs.map(({ caseName, r }) => ({
      runId: `${caseName}#${String(r.run)}`,
      executionId: r.executionId ?? "",
      judge: "always-ok-judge",
      labeler: "anna",
      passed: true,
      failureTags: [],
    }));
    const calibration = calibrateJudges(report, labels);
    expect(calibration.kind).toBe("calibrated");
  });
});

describe("#884: the suite's spend meter", () => {
  it("counts spend and tokens atomically and keeps the first limit reached", () => {
    const meter = new SpendMeter({ maxSpendUsd: usd(1), maxTokens: 100 });
    expect(meter.isExceeded()).toBe(false);
    expect(meter.charge({ usd: 0.4, tokens: 60 })).toBeUndefined();
    expect(meter.charge({ usd: 0.1, tokens: 50 })).toBe(EvalBudgetLimit.Tokens);
    // a later charge over the spend limit does not change which limit stopped it
    expect(meter.charge({ usd: 5, tokens: 0 })).toBe(EvalBudgetLimit.Tokens);
    expect(meter.isExceeded()).toBe(true);
    expect(meter.report()).toMatchObject({
      maxSpendUsd: 1,
      maxTokens: 100,
      spentTokens: 110,
      exceeded: EvalBudgetLimit.Tokens,
    });
  });

  it("a limit of zero is reached before any attempt; a negative one is refused", () => {
    expect(new SpendMeter({ maxSpendUsd: usd(0) }).isExceeded()).toBe(true);
    expect(() => new SpendMeter({ maxTokens: -1 })).toThrow(RangeError);
    expect(new SpendMeter().isExceeded()).toBe(false);
  });

  it("a run over its limit skips the runs left: pass^k and pass@k are unknown, never false", async () => {
    const { env, built } = await evalApp();
    env
      .mockModel(DeskAgent)
      .thenReturn(callTool(GetOrderTool, { orderId: "7" }), answer("Shipped."));
    const report = await runSuiteOn(built, IsolatedEvalSuite, {
      runs: 3,
      mode: EvalRunMode.StabilityMeasurement,
      maxSpendUsd: usd(0),
    });
    expect(report.cases[0]).toMatchObject({
      planned: 3,
      executed: 0,
      skipped: 3,
      stopReason: EvalStopReason.BudgetExceeded,
      passAtK: "unknown",
      passHatK: "unknown",
    });
    expect(report.budget).toMatchObject({ exceeded: EvalBudgetLimit.Spend });
    expect(report.summary).toMatchObject({ passHatKUnknown: 1, executedRuns: 0 });
  });
});

describe("#884: a durable storage is replaced by in-memory stores for the attempts", () => {
  it("an application on a database that cannot be opened is never listed for the attempts", async () => {
    @DatabaseStorage({
      name: "unreachable-database-storage",
      description: "a SQLite file in a folder that does not exist",
      driver: SqliteDriver({ path: "/nonexistent-agboss-folder/never.sqlite" }),
      auditLogTtl: hours(1),
      ledgerEntriesTtl: hours(1),
      piiSecret: secret("EVAL_PII_SECRET"),
    })
    class UnreachableStorage {}

    @Application({
      name: "eval-desk-on-disk-application",
      modelProvider: EvalDeskModelProvider,
      providers: [EvalDeskModelProvider],
      version: "1.0.0",
      workflows: [EvalDeskWorkflow],
      tenantContext: DeskTenantContext,
      executionContext: DeskExecutionContext,
      piiPolicies: [EvalEmailPiiPolicy],
      budgets: TEST_BUDGETS,
      storage: UnreachableStorage,
    })
    class OnDiskApplication {}

    const assembled = await applicationOf(OnDiskApplication, {
      processEnv: { EVAL_PII_SECRET: "a-key-of-the-suite", EVAL_DESK_API_KEY: "k" },
    });
    const sqliteStores = (found: typeof assembled) =>
      found.modules
        .flatMap((one) => one.providers)
        .filter((one) => typeof one === "function" && one.name.startsWith("Sqlite"));
    expect(sqliteStores(assembled).length).toBeGreaterThan(0);

    const isolated = isolatedAssembledOf(assembled);

    // no store of the database is listed: the in-memory defaults are what the container creates
    expect(sqliteStores(isolated)).toEqual([]);
    expect(isolated.storage?.database?.meta.driver).not.toBe(
      assembled.storage?.database?.meta.driver,
    );
    // what the attempt inherits: the secret that tokenizes and seals, the retention
    expect(isolated.storage?.database?.meta.piiSecret).toBe(
      assembled.storage?.database?.meta.piiSecret,
    );
    expect(isolated.auditLogRetention).toBe(assembled.auditLogRetention);
    expect(existsSync("/nonexistent-agboss-folder")).toBe(false);
    // an application with no storage is returned as it is
    const plain = await applicationOf(EvalDeskApplication, {
      processEnv: { EVAL_DESK_API_KEY: "k" },
    });
    expect(isolatedAssembledOf(plain)).toBe(plain);
  });
});

describe("#884: BusinessClock and RuntimeClock", () => {
  it("a component's Clock is the business clock; the framework's waits stay on the runtime's", async () => {
    const { built } = await evalApp();
    const business = new VirtualClock(new Date("2031-03-04T05:06:07.000Z"));
    const pinned = await built.rebuild({ seams: { businessClock: business } });
    try {
      expect(pinned.infrastructure.businessClock).toBe(business);
      expect(pinned.infrastructure.clock).not.toBe(business);
      expect(pinned.app.resolve(Clock)).toBe(business);
      // moving the business time moves no runtime time: a lease never expires because a pause was jumped
      const before = pinned.infrastructure.clock.now().getTime();
      await business.advance(hours(2));
      expect(pinned.infrastructure.clock.now().getTime()).toBe(before);
      expect(business.now().toISOString()).toBe("2031-03-04T07:06:07.000Z");
    } finally {
      await pinned.app.close();
    }
  });

  it("what the retention sweep removes is cut off by the business time its rows are stamped with, and idle threads' @Memory ttl with it", async () => {
    const { built } = await evalApp();
    const business = new VirtualClock(new Date("2031-03-04T05:06:07.000Z"));
    const pinned = await built.rebuild({ seams: { businessClock: business } });
    try {
      const sources = retentionSourcesOf(pinned.infrastructure, pinned.assembled);

      expect(sources.clock).toBe(business);
      expect(sources.clock).not.toBe(pinned.infrastructure.clock);
      const plain = retentionSourcesOf(built.infrastructure, built.assembled);
      expect(plain.clock).toBe(built.infrastructure.clock);
    } finally {
      await pinned.app.close();
    }
  });

  it("without a business clock the two are one: production and testWith are unchanged", async () => {
    const { built } = await evalApp();
    expect(built.infrastructure.clock).toBe(built.app.resolve(Clock));
    expect(built.infrastructure.businessClock).toBe(built.infrastructure.clock);
  });
});
