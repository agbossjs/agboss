/**
 * #1664: edge-case tests for reflection hooks, ended-run observers, anomaly previews,
 * pause reflection, approval corrections, judge certificates and certificate checks.
 */
import { describe, expect, it, vi } from "vitest";
import { inShadowRun, type ShadowRun } from "../../src/experiments/shadow-run.js";
import { inDryRun, type DryRunScope } from "../../src/app/dry-run-scope.js";
import {
  endedOf,
  optionalPartsOf,
  reflected,
  reflectedNotCompared,
} from "../../src/app/ended-run-observers.js";
import { reflectEnded, reflectNotCompared } from "../../src/app/reflection-hook.js";
import * as reflectionHookModule from "../../src/app/reflection-hook.js";
import * as reflectionPreviewModule from "../../src/app/reflection-preview.js";
import * as judgePartsModule from "../../src/components/judge-parts.js";
import * as endedExpectationsModule from "../../src/app/ended-expectations.js";
import * as judgeGateRunModule from "../../src/eval/judge-gate/run.js";
import * as judgeWorldModule from "../../src/eval/judge-gate/judge-world.js";
import * as judgeCheckModule from "../../src/eval/run/judge-check.js";
import { isAnomalyCandidate, maskedPreviewOf } from "../../src/app/reflection-preview.js";
import { EMPTY_STATE, type RecordedState } from "../../src/app/recorded-state.js";
import { treePausesOf } from "../../src/app/run-pauses.js";
import type { AppDeps } from "../../src/app/app-deps.js";
import type { EndedParts } from "../../src/app/ended-expectations.js";
import type { TreeState } from "../../src/app/tree-move-types.js";
import type { AssembledApplication } from "../../src/application/assemble.js";
import { checkCertificates } from "../../src/application/instance-certificates.js";
import {
  pauseReflectionOf,
  type PauseReflectionParts,
} from "../../src/application/pause-reflection.js";
import {
  Judge,
  Application,
  Workflow,
  WorkflowStart,
  WorkflowFinish,
  inline,
  JudgeVerdict,
  Reflection,
  type JudgeInput,
} from "../../src/index.js";
import { PlainTextDto, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { JudgeChatModel } from "../../src/components/judge-decorators.js";
import { builtApplicationOf } from "../../src/application/create-app.js";
import { JudgeFixtureKind, type JudgeFixture } from "../../src/eval/judge-gate/fixtures.js";
import { JUDGE_GATE_TOLERANCES, JudgeGateProfile } from "../../src/eval/judge-gate/gate.js";
import { SpendMeter } from "../../src/eval/run/spend-meter.js";
import { CostReport } from "../../src/finops/usage.js";
import { approvalCorrectionOf } from "../../src/flow/runtime/approval-correction.js";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history-types.js";
import {
  PauseResolution,
  PauseStatus,
  type PauseRecord,
} from "../../src/infrastructure/pause-record.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import { certificateProblemsOf, judgeEnvOf } from "../../src/reflection/certificate-check.js";
import * as certificateCheckModule from "../../src/reflection/certificate-check.js";
import { certifiedJudgeOf } from "../../src/reflection/certify.js";
import {
  admittedJudgeOf,
  judgeFactsOf,
  providerOf,
  refusalOf,
} from "../../src/reflection/judge-certificate.js";
import {
  JudgeRefusal,
  ReflectionJudgeRefusedError,
  type JudgeCertificate,
} from "../../src/reflection/live-judges.js";
import { pauseDeltasOf } from "../../src/reflection/pause-events.js";
import { COUNTED_FOR } from "../../src/reflection/run-delta.js";
import type { EndedRunFacts } from "../../src/reflection/run-facts.js";
import { replyWith } from "../../src/testing/index.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, usd } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { asFixture } from "../helpers/as-fixture.js";
import { onStart } from "../helpers/flow.js";
import {
  CodeJudge,
  Desk,
  deskApplication,
  DeskWorkflow,
  ToneJudge,
  toneCertificate,
} from "./fixtures/scoring.applications.js";
import { SETTINGS, visit } from "./run-facts.js";

const NOW = new Date("2026-12-23T10:00:07.000Z");
const STARTED = "2026-12-23T10:00:00.000Z";
const treeState = asFixture<TreeState>({
  tenantId: "acme",
  runId: "run-1",
  threadId: "thread-1",
  contexts: [],
});
const baseRow = asFixture<QueuedRootExecution>({
  tenantId: "acme",
  executionId: "shadow-1",
  threadId: "t-1",
  workflow: "desk-workflow",
  experimentId: "exp-1",
  variantId: "v1",
});
const baseRecorded: RecordedState = {
  ...EMPTY_STATE,
  startedAt: STARTED,
  start: "start",
  startInput: { text: "hi" },
  path: ["finish"],
  stepRecords: [],
  usage: [],
  children: [],
  output: { text: "bye" },
  finish: "finish",
};
const dryScope = (): DryRunScope =>
  asFixture<DryRunScope>({
    options: { onUnstubbedWrite: "synthesize", pausePolicy: "pause-ephemeral", mocks: {} },
  });

const makeDeps = (overrides: Record<string, unknown> = {}): AppDeps =>
  asFixture<AppDeps>({
    config: {
      name: "desk-workflow",
      version: "1.0.0",
      defaults: { models: { maxTokens: 1000 } },
      agents: {},
      tools: {},
      actions: {},
      judges: {},
      guardrails: {},
      steps: {},
    },
    graph: { nodes: new Map(), edges: [], flow: [], launches: [] },
    routers: [],
    prompts: [],
    memories: undefined,
    guardrails: undefined,
    turns: { threadOwner: () => Promise.resolve({ owner: "ann" }) },
    expectations: {
      identity: () => ({ buildId: "b-1", snapshotHash: "snap", profile: "prod" }),
    },
    steering: { seal: undefined },
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    ...overrides,
  });

describe("ended-run-observers (#1664)", () => {
  it("optionalPartsOf includes only defined parts", () => {
    const takeoverLimit = asFixture<AppDeps["takeoverLimit"]>({ limit: 1 });
    const expectations = asFixture<AppDeps["expectations"]>({ identity: vi.fn() });
    const reflection = asFixture<AppDeps["reflection"]>({ recordEnded: vi.fn() });
    const streamRecording = asFixture<AppDeps["streamRecording"]>({ record: vi.fn() });

    expect(
      optionalPartsOf({
        takeoverLimit: undefined,
        expectations: undefined,
        reflection: undefined,
        streamRecording: undefined,
      }),
    ).toStrictEqual({});
    expect(
      optionalPartsOf({ takeoverLimit, expectations, reflection, streamRecording }),
    ).toStrictEqual({ takeoverLimit, expectations, reflection, streamRecording });
  });

  it("reflected picks clock precedence, skips when reflection or clock missing, and warns on failure", async () => {
    const recordEnded = vi.fn();
    const historyClock = { now: () => new Date("2026-12-23T10:00:01.000Z") };
    const businessClock = { now: () => new Date("2026-12-23T10:00:02.000Z") };
    const baseClock = { now: () => new Date("2026-12-23T10:00:03.000Z") };
    const end = { status: ExecutionHistoryStatus.Finished };

    // executionHistory?.clock present with businessClock absent triggers reflectEnded
    await reflected(
      makeDeps({
        reflection: { recordEnded, settings: SETTINGS },
        executionHistory: { clock: historyClock },
        businessClock: undefined,
        clock: baseClock,
      }),
      treeState,
      baseRecorded,
      end,
    );
    expect(recordEnded).toHaveBeenCalledTimes(1);
    expect(recordEnded.mock.calls[0]?.[0]).toMatchObject({ endedAt: historyClock.now() });

    // warning path when reflectEnded throws
    const warn = vi.fn();
    await reflected(
      makeDeps({
        reflection: {
          recordEnded: () => {
            throw new Error("boom");
          },
          settings: SETTINGS,
        },
        executionHistory: { clock: historyClock },
        businessClock: undefined,
        clock: baseClock,
        log: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
      }),
      treeState,
      baseRecorded,
      end,
    );
    expect(warn).toHaveBeenCalledWith(
      "reflection.failed",
      "the rollup of execution run-1 could not be made",
      { executionId: "run-1", tenantId: "acme" },
    );

    // missing reflection with clock present does not load/call reflectEnded or warn
    const reflectEndedSpy = vi.spyOn(reflectionHookModule, "reflectEnded");
    const guardWarn = vi.fn();
    recordEnded.mockClear();
    await reflected(
      makeDeps({
        reflection: undefined,
        executionHistory: undefined,
        businessClock,
        clock: baseClock,
        log: { debug: vi.fn(), info: vi.fn(), warn: guardWarn, error: vi.fn() },
      }),
      treeState,
      baseRecorded,
      end,
    );
    expect(recordEnded).not.toHaveBeenCalled();
    expect(reflectEndedSpy).not.toHaveBeenCalled();
    expect(guardWarn).not.toHaveBeenCalled();

    // reflection present with all clocks undefined does not call reflectEnded or warn
    await reflected(
      makeDeps({
        reflection: { recordEnded, settings: SETTINGS },
        executionHistory: undefined,
        businessClock: undefined,
        clock: undefined,
        log: { debug: vi.fn(), info: vi.fn(), warn: guardWarn, error: vi.fn() },
      }),
      treeState,
      baseRecorded,
      end,
    );
    expect(recordEnded).not.toHaveBeenCalled();
    expect(reflectEndedSpy).not.toHaveBeenCalled();
    expect(guardWarn).not.toHaveBeenCalled();
    reflectEndedSpy.mockRestore();
  });

  it("reflectedNotCompared resolves clock precedence and guards missing reflection or clock", async () => {
    const recordEnded = vi.fn();
    const historyClock = { now: () => new Date("2026-12-23T10:00:01.000Z") };
    const businessClock = { now: () => new Date("2026-12-23T10:00:02.000Z") };
    const baseClock = { now: () => new Date("2026-12-23T10:00:03.000Z") };

    await reflectedNotCompared(
      makeDeps({
        reflection: { recordEnded, settings: SETTINGS },
        executionHistory: { clock: historyClock },
        businessClock: undefined,
        clock: baseClock,
      }),
      baseRow,
      "stale",
    );
    expect(recordEnded).toHaveBeenLastCalledWith(
      expect.objectContaining({
        executionId: "shadow-1",
        notCompared: "stale",
        endedAt: historyClock.now(),
        startedAt: historyClock.now(),
      }),
    );

    await reflectedNotCompared(
      makeDeps({
        reflection: { recordEnded, settings: SETTINGS },
        executionHistory: undefined,
        businessClock,
        clock: baseClock,
      }),
      baseRow,
      "refused",
    );
    expect(recordEnded).toHaveBeenLastCalledWith(
      expect.objectContaining({ endedAt: businessClock.now() }),
    );

    await reflectedNotCompared(
      makeDeps({
        reflection: { recordEnded, settings: SETTINGS },
        executionHistory: undefined,
        businessClock: undefined,
        clock: baseClock,
      }),
      baseRow,
      "stopped",
    );
    expect(recordEnded).toHaveBeenLastCalledWith(
      expect.objectContaining({ endedAt: baseClock.now() }),
    );

    const reflectNotComparedSpy = vi.spyOn(reflectionHookModule, "reflectNotCompared");
    recordEnded.mockClear();
    await reflectedNotCompared(
      makeDeps({
        reflection: undefined,
        executionHistory: undefined,
        businessClock: undefined,
        clock: baseClock,
      }),
      baseRow,
      "stale",
    );
    await reflectedNotCompared(
      makeDeps({
        reflection: { recordEnded, settings: SETTINGS },
        executionHistory: undefined,
        businessClock: undefined,
        clock: undefined,
      }),
      baseRow,
      "stale",
    );
    expect(recordEnded).not.toHaveBeenCalled();
    expect(reflectNotComparedSpy).not.toHaveBeenCalled();
    reflectNotComparedSpy.mockRestore();
  });

  it("endedOf skips when expectations missing or paused, and computes summary otherwise", async () => {
    const parts = (status: ExecutionHistoryStatus): EndedParts =>
      asFixture<EndedParts>({
        values: baseRecorded,
        end: { status },
        keeper: { clock: { now: () => NOW } },
        flag: { checkpointUnreadable: false },
      });

    expect(
      await endedOf(
        makeDeps({ expectations: undefined }),
        treeState,
        parts(ExecutionHistoryStatus.Finished),
      ),
    ).toBeUndefined();
    const endedExpSpy = vi.spyOn(endedExpectationsModule, "endedOf");
    expect(
      await endedOf(makeDeps(), treeState, parts(ExecutionHistoryStatus.Paused)),
    ).toBeUndefined();
    expect(endedExpSpy).not.toHaveBeenCalled();
    endedExpSpy.mockRestore();

    const ended = await endedOf(
      makeDeps({
        clock: { now: () => NOW },
        pause: undefined,
      }),
      treeState,
      parts(ExecutionHistoryStatus.Finished),
    );
    expect(ended).toBeDefined();
    expect(ended?.summary.wallDurationMs).toBe(7000);
  });
});

describe("reflection-preview (#1664)", () => {
  const cleanRun = (more: Partial<EndedRunFacts> = {}): EndedRunFacts => ({
    tenantId: "acme",
    executionId: "run-1",
    threadId: "t-1",
    workflow: "desk-workflow",
    buildId: "b-1",
    profile: "prod",
    isShadowDryRun: false,
    status: ExecutionHistoryStatus.Finished,
    startedAt: new Date(STARTED),
    endedAt: NOW,
    durationMs: 1000,
    steps: [visit("triage", 10)],
    path: ["triage"],
    spend: CostReport.fromUsage([]),
    ...more,
  });

  it("isAnomalyCandidate matches failed runs, errors, failed steps, and corrected/abandoned pauses", () => {
    expect(isAnomalyCandidate(cleanRun(), undefined)).toBe(false);
    expect(isAnomalyCandidate(cleanRun(), [])).toBe(false);
    expect(
      isAnomalyCandidate(cleanRun(), [
        { nodeId: "a", isOpened: true, isCorrected: false, isAbandoned: false },
      ]),
    ).toBe(false);
    expect(isAnomalyCandidate(cleanRun({ status: ExecutionHistoryStatus.Failed }), undefined)).toBe(
      true,
    );
    expect(
      isAnomalyCandidate(
        cleanRun({
          error: { name: "Error", code: "x", lineage: ["x"], message: "m" },
        }),
        undefined,
      ),
    ).toBe(true);
    expect(
      isAnomalyCandidate(
        cleanRun({
          steps: [
            visit("ok", 10),
            visit("bad", 10, {
              error: { name: "Error", code: "x", lineage: ["x"], message: "m" },
            }),
          ],
        }),
        undefined,
      ),
    ).toBe(true);
    expect(
      isAnomalyCandidate(cleanRun(), [
        { nodeId: "a", isOpened: true, isCorrected: false, isAbandoned: false },
        { nodeId: "b", isOpened: true, isCorrected: true, isAbandoned: false },
      ]),
    ).toBe(true);
    expect(
      isAnomalyCandidate(cleanRun(), [
        { nodeId: "b", isOpened: true, isCorrected: false, isAbandoned: true },
      ]),
    ).toBe(true);
  });

  it("maskedPreviewOf keeps input and output without pii, and logs warning on failure", async () => {
    const desk = new Desk();
    try {
      const built = await desk.instance(deskApplication());
      const realDeps = built.workflows[0]?.deps;
      if (realDeps === undefined) throw new Error("expected workflow deps");
      const recorded: RecordedState = {
        ...baseRecorded,
        start: "desk-workflow-start",
        finish: "desk-workflow-finish",
      };
      const preview = await maskedPreviewOf({ ...realDeps, pii: undefined }, treeState, recorded, {
        status: ExecutionHistoryStatus.Finished,
      });
      expect(preview).not.toBeNull();
      expect(JSON.parse(preview ?? "{}")).toEqual({
        input: { text: "hi" },
        output: { text: "bye" },
      });

      const warn = vi.fn();
      const failed = await maskedPreviewOf(
        {
          ...realDeps,
          pii: asFixture<AppDeps["pii"]>({
            observability: { value: () => Promise.reject(new Error("boom")) },
          }),
          log: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
        },
        treeState,
        recorded,
        { status: ExecutionHistoryStatus.Finished },
      );
      expect(failed).toBeNull();
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "reflection.failed",
        "the masked preview of execution run-1 could not be made: keeping no preview",
        { executionId: "run-1", tenantId: "acme" },
      );
    } finally {
      await desk.close();
    }
  });
});

describe("reflectNotCompared and reflectEnded edges (#1664)", () => {
  it("reflectNotCompared ignores missing reflection and zeroes run fields", () => {
    expect(() => {
      reflectNotCompared(makeDeps({ reflection: undefined }), baseRow, "stale", NOW);
    }).not.toThrow();

    const recordEnded = vi.fn();
    reflectNotCompared(
      makeDeps({ reflection: { recordEnded, settings: SETTINGS } }),
      baseRow,
      "stale",
      NOW,
    );
    expect(recordEnded).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        isShadowDryRun: true,
        isOwnerUnknown: true,
        notCompared: "stale",
        durationMs: undefined,
        steps: [],
        path: [],
        spend: CostReport.fromUsage([]),
      }),
    );
  });

  it("reflectEnded skips non-shadow dry runs and skips previews when history missing or resting or reservoir is 0", async () => {
    const recordEnded = vi.fn();
    inDryRun(dryScope(), () => {
      reflectEnded(
        makeDeps({ reflection: { recordEnded, settings: SETTINGS } }),
        treeState,
        baseRecorded,
        { status: ExecutionHistoryStatus.Finished },
        NOW,
      );
    });
    expect(recordEnded).not.toHaveBeenCalled();

    // preview-retention edge cases: resting, reservoir 0, missing history, unknown owner, known owner
    const previewSettings = {
      ...SETTINGS,
      previewHistoryTtls: new Map([["desk-workflow", days(30)]]),
    };
    const previewSpy = vi
      .spyOn(reflectionPreviewModule, "maskedPreviewOf")
      .mockResolvedValue('{"input":"ok"}');
    const previewOf = async (
      overrides: Record<string, unknown>,
      status: ExecutionHistoryStatus = ExecutionHistoryStatus.Failed,
    ) => {
      recordEnded.mockClear();
      reflectEnded(
        makeDeps(overrides),
        treeState,
        baseRecorded,
        { status, error: new Error("x") },
        NOW,
      );
      const late = recordEnded.mock.calls[0]?.[1] as
        (() => Promise<{ maskedPreviewPayload?: unknown }>) | undefined;
      return (await late?.())?.maskedPreviewPayload;
    };
    try {
      expect(
        await previewOf(
          {
            reflection: { recordEnded, settings: previewSettings },
            executionHistory: { retentionMs: days(30) },
          },
          ExecutionHistoryStatus.Paused,
        ),
      ).toBeNull();
      expect(
        await previewOf({
          reflection: {
            recordEnded,
            settings: { ...previewSettings, anomalyReservoirPerBucket: 0 },
          },
          executionHistory: { retentionMs: days(30) },
        }),
      ).toBeNull();
      expect(
        await previewOf({
          reflection: { recordEnded, settings: previewSettings },
          executionHistory: undefined,
        }),
      ).toBeNull();
      expect(
        await previewOf({
          reflection: { recordEnded, settings: previewSettings },
          executionHistory: { retentionMs: days(30) },
          turns: { threadOwner: () => Promise.reject(new Error("down")) },
        }),
      ).toBeNull();
      expect(previewSpy).not.toHaveBeenCalled();

      expect(
        await previewOf({
          reflection: { recordEnded, settings: previewSettings },
          executionHistory: { retentionMs: days(30) },
          turns: { threadOwner: () => Promise.resolve({ owner: "ann" }) },
        }),
      ).toBe('{"input":"ok"}');
      expect(previewSpy).toHaveBeenCalledTimes(1);
    } finally {
      previewSpy.mockRestore();
    }

    // shadow run inside dry run still records
    recordEnded.mockClear();
    const shadowInDry: ShadowRun = { experimentId: "exp-1", variantId: "v1" };
    inDryRun(dryScope(), () => {
      inShadowRun(shadowInDry, () => {
        reflectEnded(
          makeDeps({ reflection: { recordEnded, settings: SETTINGS } }),
          treeState,
          baseRecorded,
          { status: ExecutionHistoryStatus.Finished },
          NOW,
        );
      });
    });
    expect(recordEnded).toHaveBeenCalledTimes(1);

    // shadow run with Paused status records even when spend cap error is present, with isOwnerUnknown: true
    recordEnded.mockClear();
    const shadow: ShadowRun = { experimentId: "exp-1", variantId: "v1" };
    inShadowRun(shadow, () => {
      reflectEnded(
        makeDeps({ reflection: { recordEnded, settings: SETTINGS } }),
        treeState,
        {
          ...baseRecorded,
          stepRecords: [
            visit("triage", 5, {
              error: {
                name: "LimitError",
                code: "limit.budget",
                lineage: ["limit.budget"],
                message: "cap",
              },
            }),
          ],
        },
        { status: ExecutionHistoryStatus.Paused },
        NOW,
      );
    });
    expect(recordEnded).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        isShadowDryRun: true,
        isOwnerUnknown: true,
        status: ExecutionHistoryStatus.Paused,
      }),
    );
  });
});

describe("pauseReflectionOf (#1664)", () => {
  const pause = (more: Partial<PauseRecord> = {}): PauseRecord =>
    asFixture<PauseRecord>({
      tenantId: "acme",
      rootExecutionId: "root-1",
      executionId: "root-1",
      workflow: "desk-workflow",
      pauseId: "p-1",
      askedAt: new Date(STARTED),
      ...more,
    });

  const makeParts = (overrides: Partial<PauseReflectionParts> = {}): PauseReflectionParts => ({
    recorder: { recordPause: vi.fn() },
    settings: { stalledPauseAfterMs: 60_000 },
    records: { findByTenantIdAndRunId: vi.fn().mockResolvedValue(undefined) },
    identity: { buildId: "b-1", profile: "prod" },
    clock: { now: () => NOW },
    ...overrides,
  });

  it("uses pause workflow for root, looks up root for child, throws when root missing", async () => {
    const recordPause = vi.fn();
    const findByTenantIdAndRunId = vi.fn().mockResolvedValue({ workflow: "root-wf" });
    const reflection = pauseReflectionOf(
      makeParts({ recorder: { recordPause }, records: { findByTenantIdAndRunId } }),
    );

    reflection.opened(pause());
    const rootSlice = await (
      recordPause.mock.calls[0]?.[2] as () => Promise<{ workflow: string }>
    )();
    expect(rootSlice.workflow).toBe("desk-workflow");
    expect(findByTenantIdAndRunId).not.toHaveBeenCalled();

    reflection.opened(pause({ executionId: "child-1", workflow: "child-wf" }));
    const childSlice = await (
      recordPause.mock.calls[1]?.[2] as () => Promise<{ workflow: string }>
    )();
    expect(childSlice.workflow).toBe("root-wf");

    const missing = pauseReflectionOf(
      makeParts({
        recorder: { recordPause },
        records: { findByTenantIdAndRunId: vi.fn().mockResolvedValue(undefined) },
      }),
    );
    missing.opened(pause({ executionId: "child-2" }));
    await expect((recordPause.mock.calls[2]?.[2] as () => Promise<unknown>)()).rejects.toThrow(
      new TypeError("the pause's root has no record"),
    );
  });

  it("skips dry runs and records closedAt from resolvedAt or clock", () => {
    const recordPause = vi.fn();
    const reflection = pauseReflectionOf(makeParts({ recorder: { recordPause } }));

    inDryRun(dryScope(), () => {
      reflection.opened(pause());
    });
    expect(recordPause).not.toHaveBeenCalled();

    const resolvedAt = new Date("2026-12-23T10:00:05.000Z");
    reflection.closed(pause({ resolvedAt }));
    expect(recordPause).toHaveBeenLastCalledWith(
      expect.objectContaining({ closedAt: resolvedAt }),
      NOW,
      expect.any(Function),
    );

    reflection.closed(pause({ resolvedAt: undefined }));
    expect(recordPause).toHaveBeenLastCalledWith(
      expect.objectContaining({ closedAt: NOW }),
      NOW,
      expect.any(Function),
    );
  });
});

describe("treePausesOf edge cases (#1664)", () => {
  const asked = new Date("2026-12-23T10:00:00.000Z");
  const waiting = {
    pauseId: "pause-9",
    executionId: "root-1",
    nodeId: "clerk",
    askedAt: asked,
    status: PauseStatus.Pending,
  };
  const answer = (more: object) => ({
    pauseId: undefined,
    executionId: "root-1",
    step: { nodeId: "clerk" },
    resolution: PauseResolution.TreeEnded,
    askedAt: asked,
    resolvedAt: NOW,
    toolCall: undefined,
    decision: undefined,
    ...more,
  });
  const storesOf = (answers: readonly object[], pauses: readonly object[]) =>
    asFixture<Parameters<typeof treePausesOf>[0]>({
      answers: { findPauseAnswersByTenantIdAndRootExecutionId: () => Promise.resolve(answers) },
      pauses: { findAllByTenantIdAndRootExecutionId: () => Promise.resolve(pauses) },
    });

  it("does not match a waiting pause when executionId, nodeId, or askedAt differs", async () => {
    for (const mismatch of [
      { executionId: "other-exec" },
      { step: { nodeId: "other-node" } },
      { askedAt: new Date("2026-12-23T10:00:01.000Z") },
    ]) {
      const { pauses } = await treePausesOf(
        storesOf([answer(mismatch)], [waiting]),
        treeState,
        new Map(),
      );
      expect(pauses).toHaveLength(2);
    }
  });

  it("ignores branchKeys on the root pause and preserves launchedBy for child pauses without branchKeys", async () => {
    const rootWithKeys = {
      ...waiting,
      rootExecutionId: "run-1",
      executionId: "run-1",
      branchKeys: ["run-1:wrong-node:1"],
    };
    const childNoKeys = {
      ...waiting,
      rootExecutionId: "run-1",
      executionId: "child-1",
      nodeId: "child-node",
      branchKeys: undefined,
    };
    const { pauses } = await treePausesOf(
      storesOf([], [rootWithKeys, childNoKeys]),
      treeState,
      new Map([["child-1", "parent-launch"]]),
    );
    expect(pauses.map((one) => one.nodeId)).toEqual(["clerk", "parent-launch"]);
  });
});

describe("approvalCorrectionOf (#1664)", () => {
  it("classifies decline, edit, approved, non-answered, and non-plain decisions", () => {
    const toolCall = { tool: "t" };
    expect(
      approvalCorrectionOf(
        asFixture({
          resolution: PauseResolution.Replied,
          toolCall,
          decision: { approved: false },
        }),
      ),
    ).toBe("decline");
    expect(
      approvalCorrectionOf(
        asFixture({
          resolution: PauseResolution.Replied,
          toolCall,
          decision: { overrideInput: { x: 1 } },
        }),
      ),
    ).toBe("edit");
    expect(
      approvalCorrectionOf(
        asFixture({
          resolution: PauseResolution.Decided,
          toolCall,
          decision: { approved: false },
        }),
      ),
    ).toBe("decline");
    expect(
      approvalCorrectionOf(
        asFixture({
          resolution: PauseResolution.Expired,
          toolCall,
          decision: { approved: false },
        }),
      ),
    ).toBeUndefined();
    expect(
      approvalCorrectionOf(
        asFixture({ resolution: PauseResolution.Replied, toolCall, decision: null }),
      ),
    ).toBeUndefined();
    expect(
      approvalCorrectionOf(
        asFixture({ resolution: PauseResolution.Replied, toolCall, decision: [] }),
      ),
    ).toBeUndefined();
    expect(
      approvalCorrectionOf(
        asFixture({ resolution: PauseResolution.Replied, toolCall, decision: "no" }),
      ),
    ).toBeUndefined();
    const fnDecision = Object.assign(() => undefined, { approved: false });
    expect(
      approvalCorrectionOf(
        asFixture({ resolution: PauseResolution.Replied, toolCall, decision: fnDecision }),
      ),
    ).toBeUndefined();
  });
});

describe("pauseDeltasOf edge cases (#1664)", () => {
  it("uses 32-char hash, skips events expiring exactly at now, and adds COUNTED_FOR to countedUntil", () => {
    const slice = {
      tenantId: "acme",
      workflow: "support",
      buildId: "b-1",
      profile: "prod",
      isShadowDryRun: false,
    };
    const askedAt = new Date("2026-12-23T10:00:00.000Z");
    const exactExpiry = new Date(askedAt.getTime() + SETTINGS.rollupTtlMs);
    expect(
      pauseDeltasOf(
        { tenantId: "acme", rootExecutionId: "r-1", pauseId: "p-1", askedAt },
        slice,
        SETTINGS,
        exactExpiry,
      ),
    ).toEqual({ deltas: [] });

    const active = pauseDeltasOf(
      { tenantId: "acme", rootExecutionId: "r-1", pauseId: "p-1", askedAt },
      slice,
      SETTINGS,
      new Date(exactExpiry.getTime() - 1),
    );
    expect("deltas" in active).toBe(true);
    if (!("deltas" in active)) return;
    const bucket = Math.floor(askedAt.getTime() / SETTINGS.bucketWidthMs);
    expect(active.deltas[1]?.runPhase).toBe(`pause-cohort:${String(bucket)}`);
    const [delta] = active.deltas;
    expect(delta?.runPhase.split(":")[1]).toHaveLength(32);
    expect(delta?.countedUntil.getTime()).toBe((delta?.expiresAt.getTime() ?? 0) + COUNTED_FOR);
  });
});

describe("ReflectionJudgeRefusedError (#1664)", () => {
  it("sets name, message, cause, and help for every refusal", () => {
    const cause = new Error("root");
    const cases: readonly (readonly [JudgeRefusal, string, string])[] = [
      [
        JudgeRefusal.NotDeclared,
        "the application names no such judge for the workflow",
        "name it in @Application({ reflection: Reflection.periodic({ judges: [{ workflow, judge, certificate }] }) })",
      ],
      [
        JudgeRefusal.NoCertificate,
        "it has a model and no certificate",
        "run agboss eval certify and ship the certificate it writes",
      ],
      [
        JudgeRefusal.InvalidCertificate,
        "its certificate is not valid",
        "run agboss eval certify and ship the certificate it writes",
      ],
      [
        JudgeRefusal.OtherJudge,
        "its certificate is another judge's",
        "run agboss eval certify and ship the certificate it writes",
      ],
      [
        JudgeRefusal.OtherModel,
        "it was calibrated on another model",
        "run agboss eval certify and ship the certificate it writes",
      ],
      [
        JudgeRefusal.OtherCriteria,
        "it was calibrated with another criterion, threshold or generation parameters",
        "run agboss eval certify and ship the certificate it writes",
      ],
      [
        JudgeRefusal.LowAgreement,
        "it agrees with the right verdicts too rarely",
        "run agboss eval certify and ship the certificate it writes",
      ],
      [
        JudgeRefusal.TooOld,
        "it was calibrated longer ago than maxCertificateAge allows",
        "run agboss eval certify and ship the certificate it writes",
      ],
      [
        JudgeRefusal.NotCertifiable,
        "its class asks the model itself, and a certificate covers only a judge declared as @Judge({ model, prompt })",
        "declare it as @Judge({ model, prompt }) with no judge() of its own, or decide by code alone",
      ],
    ];
    for (const [refusal, why, help] of cases) {
      const error = new ReflectionJudgeRefusedError({
        workflow: "wf",
        judge: "j",
        refusal,
        cause,
      });
      expect(error.name).toBe("ReflectionJudgeRefusedError");
      expect(error.message).toBe(`[reflection.judge-refused] judge "j" does not score wf: ${why}`);
      expect(error.cause).toBe(cause);
      expect(error.help).toBe(help);
    }

    const unnamed = new ReflectionJudgeRefusedError({
      workflow: "wf",
      refusal: JudgeRefusal.NotDeclared,
      detail: "extra",
    });
    expect(unnamed.message).toBe(
      "[reflection.judge-refused] a judge does not score wf: the application names no such judge for the workflow: extra",
    );
  });
});

describe("judge-certificate, certificate-check and instance-certificates (#1664)", () => {
  it("checks certificate shape, floor, exact age boundary, invalid marker, and non-certifiable judges", async () => {
    const certified = await toneCertificate();
    const { agreementScore: _s, calibratedAt: _c, ...facts } = certified;
    const floor = JUDGE_GATE_TOLERANCES[JudgeGateProfile.Strict].minKappa ?? 0.7;
    const now = new Date("2026-12-24T00:00:00.000Z");

    expect(refusalOf(JSON.parse('"not-an-object"') as JudgeCertificate, facts, { now })).toBe(
      JudgeRefusal.InvalidCertificate,
    );
    const inheritedInvalid = Object.assign(Object.create({ invalid: "damaged" }), certified);
    expect(refusalOf(asFixture<JudgeCertificate>(inheritedInvalid), facts, { now })).toBe(
      JudgeRefusal.InvalidCertificate,
    );
    expect(refusalOf({ ...certified, judgeId: "" }, facts, { now })).toBe(
      JudgeRefusal.InvalidCertificate,
    );
    expect(
      refusalOf(asFixture<JudgeCertificate>({ ...certified, judgeId: 123 }), facts, { now }),
    ).toBe(JudgeRefusal.InvalidCertificate);
    expect(refusalOf({ ...certified, agreementScore: 1.01 }, facts, { now })).toBe(
      JudgeRefusal.InvalidCertificate,
    );
    expect(refusalOf({ ...certified, agreementScore: floor }, facts, { now })).toBeUndefined();
    const calibratedMs = Date.parse(certified.calibratedAt);
    expect(
      refusalOf(certified, facts, { now: new Date(calibratedMs + 1000), maxAgeMs: 1000 }),
    ).toBeUndefined();
    expect(
      refusalOf(certified, facts, { now: new Date(calibratedMs + 1001), maxAgeMs: 1000 }),
    ).toBe(JudgeRefusal.TooOld);

    // checkCertificates and certificateProblemsOf handle missing reflection/scoring/judges
    const emptyAssembled = asFixture<AssembledApplication>({
      workflows: [],
      reflection: undefined,
      envOverrides: [],
    });
    expect(judgeEnvOf(emptyAssembled, {})).toBe(process.env);
    await expect(checkCertificates(emptyAssembled, {})).resolves.toBeUndefined();
    expect(await certificateProblemsOf(emptyAssembled, {}, now)).toEqual([]);

    const noScoring = asFixture<AssembledApplication>({
      workflows: [],
      reflection: { scoring: undefined },
      envOverrides: [],
    });
    await expect(checkCertificates(noScoring, {})).resolves.toBeUndefined();
    expect(await certificateProblemsOf(noScoring, {}, now)).toEqual([]);

    const noJudges = asFixture<AssembledApplication>({
      workflows: [],
      reflection: { scoring: { judges: undefined } },
      envOverrides: [],
    });
    await expect(checkCertificates(noJudges, {})).resolves.toBeUndefined();
    expect(await certificateProblemsOf(noJudges, {}, now)).toEqual([]);

    // checkCertificates returns early without throwing even when a declared judge has no certificate and is invalid
    class UncheckedJudge {
      readonly marker = "unchecked";
    }
    const uncertifiedInvalid = asFixture<AssembledApplication>({
      workflows: [],
      reflection: {
        scoring: {
          judges: [{ workflow: UncheckedJudge, judge: UncheckedJudge, certificate: undefined }],
        },
      },
      envOverrides: [],
    });
    const assertCertsSpy = vi.spyOn(certificateCheckModule, "assertCertificates");
    try {
      await expect(checkCertificates(uncertifiedInvalid, {})).resolves.toBeUndefined();
      expect(assertCertsSpy).not.toHaveBeenCalled();
    } finally {
      assertCertsSpy.mockRestore();
    }

    // judgeFactsOf returns undefined for non-declarative judge, missing workflow, and missing criterion
    const desk = new Desk();
    try {
      const { assembled } = await desk.instance(deskApplication());
      expect(providerOf({ assembled, workflow: "desk-workflow", env: {} })).toBe(TestModelProvider);
      expect(
        await judgeFactsOf({ assembled, workflow: "desk-workflow", env: {} }, CodeJudge),
      ).toBeUndefined();
      expect(
        await judgeFactsOf({ assembled, workflow: "no-such-wf", env: {} }, ToneJudge),
      ).toBeUndefined();
      await expect(
        admittedJudgeOf(
          { assembled, workflow: "desk-workflow", env: {} },
          { judge: CodeJudge },
          now,
        ),
      ).resolves.toHaveProperty("judgeHash");

      // two code judges with different names get different judgeHash values
      @Judge({ name: "other-code-judge", output: PlainTextDto })
      class OtherCodeJudge {
        judge(): JudgeVerdict {
          return JudgeVerdict.passed();
        }
      }
      const h1 = await admittedJudgeOf(
        { assembled: { ...assembled, reflection: undefined }, workflow: "desk-workflow", env: {} },
        { judge: CodeJudge },
        now,
      );
      const h2 = await admittedJudgeOf(
        {
          assembled: { ...assembled, reflection: { scoring: undefined } } as AssembledApplication,
          workflow: "desk-workflow",
          env: {},
        },
        { judge: OtherCodeJudge },
        now,
      );
      expect("judgeHash" in h1 && "judgeHash" in h2 && h1.judgeHash !== h2.judgeHash).toBe(true);

      // providerOf and judgeFactsOf name "live judge" on missing application / non-judge class
      class NotAnApp {
        readonly marker = "not-app";
      }
      expect(() =>
        providerOf({
          assembled: asFixture<AssembledApplication>({ application: NotAnApp }),
          workflow: "desk-workflow",
          env: {},
        }),
      ).toThrow(/live judge/);
      class NotJudgeClass {
        readonly marker = "x";
      }
      await expect(
        judgeFactsOf({ assembled, workflow: "desk-workflow", env: {} }, NotJudgeClass),
      ).rejects.toThrow(/live judge/);

      // non-declarative judge returns undefined without creating a criterion loader
      const noLoadSpy = vi.spyOn(judgeWorldModule, "criterionLoaderOf");
      try {
        expect(
          await judgeFactsOf({ assembled, workflow: "desk-workflow", env: {} }, CodeJudge),
        ).toBeUndefined();
        expect(noLoadSpy).not.toHaveBeenCalled();
      } finally {
        noLoadSpy.mockRestore();
      }

      // admittedJudgeOf with ToneJudge handles missing reflection and missing scoring safely
      await expect(
        admittedJudgeOf(
          {
            assembled: { ...assembled, reflection: undefined },
            workflow: "desk-workflow",
            env: {},
          },
          { judge: ToneJudge, certificate: certified },
          now,
        ),
      ).resolves.toHaveProperty("judgeHash");
      await expect(
        admittedJudgeOf(
          {
            assembled: { ...assembled, reflection: { scoring: undefined } } as AssembledApplication,
            workflow: "desk-workflow",
            env: {},
          },
          { judge: ToneJudge, certificate: certified },
          now,
        ),
      ).resolves.toHaveProperty("judgeHash");

      // criterion undefined returns undefined (does not throw on criterion.prompt)
      const critSpy = vi
        .spyOn(judgePartsModule, "loadedCriterionOf")
        .mockResolvedValueOnce(undefined);
      try {
        expect(
          await judgeFactsOf({ assembled, workflow: "desk-workflow", env: {} }, ToneJudge),
        ).toBeUndefined();
      } finally {
        critSpy.mockRestore();
      }

      // modelProvider undefined falls back to "default"
      const loaderSpy = vi
        .spyOn(judgeWorldModule, "criterionLoaderOf")
        .mockReturnValue(() => undefined as never);
      const specSpy = vi
        .spyOn(judgeCheckModule, "judgeModelSpecOf")
        .mockReturnValueOnce({ model: "m-1", modelProvider: undefined });
      const crit2Spy = vi
        .spyOn(judgePartsModule, "loadedCriterionOf")
        .mockResolvedValueOnce({ prompt: "Check.", threshold: 0.5 });
      try {
        const defaultProvFacts = await judgeFactsOf(
          { assembled, workflow: "desk-workflow", env: {} },
          ToneJudge,
        );
        expect(defaultProvFacts?.model).toBe("default/m-1");
      } finally {
        loaderSpy.mockRestore();
        specSpy.mockRestore();
        crit2Spy.mockRestore();
      }

      @Judge({
        name: "manual-judge",
        model: "test/judge",
        output: PlainTextDto,
        deps: [JudgeChatModel],
        maxModelCalls: 1,
      })
      class ManualJudge {
        constructor(readonly model: JudgeChatModel) {}
        judge(_input: JudgeInput<PlainTextDto>): Promise<JudgeVerdict> {
          return Promise.resolve(JudgeVerdict.passed());
        }
      }
      expect(
        await admittedJudgeOf(
          { assembled, workflow: "desk-workflow", env: {} },
          { judge: ManualJudge },
          now,
        ),
      ).toEqual({ refusal: JudgeRefusal.NotCertifiable });

      // pinned snapshot + threshold defined
      @Judge({
        name: "threshold-judge",
        model: "test/judge",
        output: PlainTextDto,
        prompt: inline("Check."),
        threshold: 0.8,
      })
      class ThresholdJudge {}
      const pinnedWorkflows = assembled.workflows.map((one) => ({
        ...one,
        config: {
          ...one.config,
          judges: { "threshold-judge": { model: "test/judge", modelSnapshot: "2026-11-01" } },
        },
      }));
      const pinnedFacts = await judgeFactsOf(
        {
          assembled: { ...assembled, workflows: pinnedWorkflows },
          workflow: "desk-workflow",
          env: {},
        },
        ThresholdJudge,
      );
      expect(pinnedFacts?.model).toContain("@2026-11-01");
      // distinct threshold changes promptCriteriaHash
      @Judge({
        name: "threshold-judge",
        model: "test/judge",
        output: PlainTextDto,
        prompt: inline("Check."),
        threshold: 0.5,
      })
      class OtherThresholdJudge {}
      const otherThresholdFacts = await judgeFactsOf(
        {
          assembled: { ...assembled, workflows: pinnedWorkflows },
          workflow: "desk-workflow",
          env: {},
        },
        OtherThresholdJudge,
      );
      expect(pinnedFacts?.promptCriteriaHash).not.toBe(otherThresholdFacts?.promptCriteriaHash);

      // certificateProblemsOf skips unknown workflow and checks non-judge class with "live judge"
      class UnknownWf {
        readonly marker = "unknown";
      }
      const withUnknown = asFixture<AssembledApplication>({
        ...assembled,
        reflection: {
          scoring: {
            judges: [{ workflow: UnknownWf, judge: ToneJudge }],
          },
        },
      });
      expect(await certificateProblemsOf(withUnknown, {}, now)).toEqual([]);

      // checkCertificates throws when any judge has a drifted certificate even if another has none
      const drifted = { ...certified, promptCriteriaHash: "0".repeat(64) };
      const mixed = asFixture<AssembledApplication>({
        ...assembled,
        reflection: {
          scoring: {
            judges: [
              { workflow: DeskWorkflow, judge: CodeJudge, certificate: undefined },
              { workflow: DeskWorkflow, judge: ToneJudge, certificate: drifted },
            ],
          },
        },
      });
      await expect(checkCertificates(mixed, { processEnv: {} })).rejects.toMatchObject({
        code: "reflection.judge-refused",
        refusal: JudgeRefusal.OtherCriteria,
      });

      class NotAJudge {
        readonly marker = "not-a-judge";
      }
      const badJudge = asFixture<AssembledApplication>({
        ...assembled,
        reflection: {
          scoring: {
            judges: [{ workflow: DeskWorkflow, judge: NotAJudge }],
          },
        },
      });
      await expect(certificateProblemsOf(badJudge, { processEnv: {} }, now)).rejects.toThrow(
        /live judge/,
      );
    } finally {
      await desk.close();
    }
  });

  it("certifiedJudgeOf filters fixtures and workflows to the named workflow", async () => {
    const { Agent: AgentDec } = await import("../../src/index.js");
    @AgentDec({
      name: "shared-agent",
      description: "Answers",
      prompt: inline("Answer."),
      model: "test/chat",
    })
    class SharedAgent {}
    @WorkflowStart({
      name: "wf-a-workflow-start",
      description: "Start A",
      input: WorkflowStartTextDto,
    })
    class StartA {}
    @WorkflowFinish({
      name: "wf-a-workflow-finish",
      description: "Finish A",
      output: WorkflowFinishTextDto,
    })
    class FinishA {}
    @Workflow({
      name: "wf-a-workflow",
      version: "1.0.0",
      defaults: { models: { maxTokens: 1000 } },
      runTtl: days(1),
      historyTtl: days(1),
      flow: [onStart(StartA).toAgent(SharedAgent).toFinish(FinishA)],
    })
    class WfAWorkflow {}

    @WorkflowStart({
      name: "wf-b-workflow-start",
      description: "Start B",
      input: WorkflowStartTextDto,
    })
    class StartB {}
    @WorkflowFinish({
      name: "wf-b-workflow-finish",
      description: "Finish B",
      output: WorkflowFinishTextDto,
    })
    class FinishB {}
    @Workflow({
      name: "wf-b-workflow",
      version: "1.0.0",
      defaults: { models: { maxTokens: 1000 } },
      runTtl: days(1),
      historyTtl: days(1),
      flow: [onStart(StartB).toAgent(SharedAgent).toFinish(FinishB)],
    })
    class WfBWorkflow {}

    @Application({
      name: "two-wf-application",
      version: "1.0.0",
      modelProvider: TestModelProvider,
      workflows: [WfAWorkflow, WfBWorkflow],
      budgets: TEST_BUDGETS,
      retention: { executionRecords: days(30) },
      reflection: Reflection.periodic({}),
    })
    class TwoWfApplication {}

    const book = new ScriptBook();
    book
      .scriptOf("judge:tone-judge")
      .thenReturnAlways(
        replyWith(JSON.stringify({ passed: true, reason: "" }), { cost: usd(0.01) }),
      );
    const built = await builtApplicationOf(
      TwoWfApplication,
      { processEnv: {}, gateway: createScriptedGateway(book), handleSignals: false },
      { quiet: true, registersBuild: false },
    );
    try {
      const fixtures: readonly JudgeFixture[] = [
        {
          id: "b-only",
          kind: JudgeFixtureKind.MustPass,
          finish: "wf-b-workflow-finish",
          output: { text: "b" },
          task: "b",
        },
        {
          id: "a-only",
          kind: JudgeFixtureKind.MustPass,
          finish: "wf-a-workflow-finish",
          output: { text: "a" },
          task: "a",
        },
        {
          id: "unknown-finish",
          kind: JudgeFixtureKind.MustPass,
          finish: "no-such-finish",
          output: { text: "x" },
          task: "x",
        },
      ];
      const runGateSpy = vi.spyOn(judgeGateRunModule, "runJudgeGate");
      try {
        await certifiedJudgeOf(built, {
          judge: ToneJudge,
          workflow: "wf-a-workflow",
          fixtures,
          meter: new SpendMeter(),
          options: { processEnv: {} },
          now: NOW,
        });
        // wf-b-workflow-finish is excluded; wf-a-workflow-finish runs (unknown-finish stays in fixtures and gives no verdict)
        expect(book.scriptOf("judge:tone-judge").requests).toHaveLength(1);
        expect((runGateSpy.mock.calls[0]?.[0].fixtures ?? []).map((one) => one.id).sort()).toEqual([
          "a-only",
          "unknown-finish",
        ]);

        const aFixture = fixtures[1];
        if (aFixture === undefined) throw new Error("expected fixture a-only");
        // shared finish name across both workflows still uses only wf-a-workflow's settings
        const fixtureJudgeModule = await import("../../src/eval/judge-gate/fixture-judge.js");
        const fjSpy = vi.spyOn(fixtureJudgeModule, "fixtureJudgeOf");
        try {
          await certifiedJudgeOf(built, {
            judge: ToneJudge,
            workflow: "wf-a-workflow",
            fixtures: [aFixture],
            meter: new SpendMeter(),
            options: { processEnv: {} },
            now: NOW,
          });
          expect(fjSpy.mock.calls[0]?.[0].workflows.map((one) => one.deps.config.name)).toEqual([
            "wf-a-workflow",
          ]);
        } finally {
          fjSpy.mockRestore();
        }

        // a finish present in BOTH workflows stays included (homes.some, not homes.every)
        const finishNodeA = built.workflows
          .find((one) => one.deps.config.name === "wf-a-workflow")
          ?.deps.graph.nodes.get("wf-a-workflow-finish");
        if (finishNodeA === undefined) throw new Error("expected wf-a-workflow-finish");
        const sharedBuilt = {
          ...built,
          workflows: built.workflows.map((one) => {
            if (one.deps.config.name !== "wf-b-workflow") return one;
            const nodes = new Map(one.deps.graph.nodes);
            nodes.set("wf-a-workflow-finish", finishNodeA);
            return { ...one, deps: { ...one.deps, graph: { ...one.deps.graph, nodes } } };
          }),
        };
        runGateSpy.mockClear();
        await certifiedJudgeOf(sharedBuilt, {
          judge: ToneJudge,
          workflow: "wf-a-workflow",
          fixtures: [aFixture],
          meter: new SpendMeter(),
          options: { processEnv: {} },
          now: NOW,
        });
        expect((runGateSpy.mock.calls[0]?.[0].fixtures ?? []).map((one) => one.id)).toEqual([
          "a-only",
        ]);
      } finally {
        runGateSpy.mockRestore();
      }
    } finally {
      await built.app.close();
    }
  });
});
