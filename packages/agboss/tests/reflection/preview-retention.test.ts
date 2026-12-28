import { isPreviewKept } from "../../src/reflection/scoring.js";
/**
 * #1664 security review fixes for masked anomaly previews:
 * 1. `maskedPreviewOf` merges `end.failedVisit` before building `heldValuesHidden`, so a sensitive
 *    tool argument present only in the failed visit never appears in the preview when quoted in the
 *    start input or output.
 * 2. A sample's `expiresAt` is always `recordedAt + anomalyTtlMs`. A preview is stored only when
 *    it cannot outlive the run's execution history:
 *    `endedAt + effectivePreviewRetention >= recordedAt + anomalyTtlMs`; otherwise
 *    `maskedPreviewPayload` is `null` (and the ended-run path does not build it).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Agent,
  Application,
  LimitError,
  PiiAction,
  Reflection,
  Tool,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
} from "../../src/index.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { builtApplicationOf } from "../../src/application/create-app.js";
import { EMPTY_STATE } from "../../src/app/recorded-state.js";
import * as previewModule from "../../src/app/reflection-preview.js";
import { maskedPreviewOf } from "../../src/app/reflection-preview.js";
import { mergedRecordsOf } from "../../src/flow/runtime/carried-records.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history-types.js";
import { ReflectionRollupRepository } from "../../src/stores/index.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, minutes, ms } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { asFixture } from "../helpers/as-fixture.js";
import { execute, onStart } from "../helpers/flow.js";
import {
  LookupTool,
  SupportAgent,
  SupportWorkflow,
  SupportWorkflowFinish,
  SupportWorkflowStart,
} from "./fixtures/reflection.applications.js";

const SECRET_CARD = "4111-2222-3333-4444";

class SecretLookupDto {
  @Text({ prompt: "card number", sensitive: PiiAction.mask() })
  cardNumber!: string;
}

class SecretLookupResultDto {
  @Text()
  status!: string;
}

@Tool({
  name: "secret-lookup-tool",
  description: "Looks up a card",
  effect: "read-only",
  input: SecretLookupDto,
  output: SecretLookupResultDto,
})
class SecretLookupTool {
  execute(): Promise<SecretLookupResultDto> {
    return Promise.resolve({ status: "ok" });
  }
}

@Agent({
  name: "secret-agent",
  description: "Uses the secret tool",
  prompt: inline("Call the tool."),
  model: "test/chat",
  tools: [SecretLookupTool],
})
class SecretAgent {}

@WorkflowStart({
  name: "secret-workflow-start",
  description: "Start",
  input: WorkflowStartTextDto,
})
class SecretWorkflowStart {}

@WorkflowFinish({
  name: "secret-workflow-finish",
  description: "Finish",
  output: WorkflowFinishTextDto,
})
class SecretWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "secret-workflow",
  version: "1.0.0",
  runTtl: days(1),
  historyTtl: days(1),
  flow: [onStart(SecretWorkflowStart).toAgent(SecretAgent).toFinish(SecretWorkflowFinish)],
})
class SecretWorkflow {}

@Application({
  name: "secret-preview-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [SecretWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: days(1) },
  reflection: Reflection.periodic({ rollupTtl: days(2), anomalyTtl: days(1) }),
})
class SecretPreviewApplication {}

describe("maskedPreviewOf hides sensitive values from the failed visit (#1664)", () => {
  it("redacts a sensitive tool argument present only in end.failedVisit when quoted in start input or output", async () => {
    const built = await builtApplicationOf(SecretPreviewApplication, {}, { registersBuild: false });
    try {
      const deps = built.workflows[0]?.deps;
      if (deps === undefined) throw new Error("missing workflow deps");
      const state = asFixture<Parameters<typeof maskedPreviewOf>[1]>({
        tenantId: "default",
        runId: "run-failed-visit",
        contexts: { tenant: {}, execution: {} },
      });
      const failedVisit = {
        ...mergedRecordsOf([]),
        toolCalls: [
          asFixture<Parameters<typeof maskedPreviewOf>[2]["toolCalls"][number]>({
            tool: {
              name: "secret-lookup-tool",
              kind: ComponentKind.Tool,
              component: "secret-lookup-tool",
              version: "1.0.0",
            },
            input: { cardNumber: SECRET_CARD },
            output: { status: "failed" },
          }),
        ],
      };
      const end = {
        status: ExecutionHistoryStatus.Failed,
        error: new Error("boom"),
        failedVisit,
      };

      const fromInput = await maskedPreviewOf(
        deps,
        state,
        {
          ...EMPTY_STATE,
          start: "secret-workflow-start",
          startInput: { text: `quoted ${SECRET_CARD} in input` },
          finish: "",
          output: undefined,
        },
        end,
      );
      const fromOutput = await maskedPreviewOf(
        deps,
        state,
        {
          ...EMPTY_STATE,
          start: "secret-workflow-start",
          startInput: { text: "safe input" },
          finish: "secret-workflow-finish",
          output: { text: `quoted ${SECRET_CARD} in output` },
        },
        end,
      );

      expect(fromInput).not.toBeNull();
      expect(fromInput).not.toContain(SECRET_CARD);
      expect(fromOutput).not.toBeNull();
      expect(fromOutput).not.toContain(SECRET_CARD);
    } finally {
      await built.app.close();
    }
  });
});

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "no-history-workflow",
  version: "1.0.0",
  runTtl: days(1),
  historyTtl: Ttl.None,
  flow: [onStart(SupportWorkflowStart).toAgent(SupportAgent).toFinish(SupportWorkflowFinish)],
})
class NoHistoryWorkflow {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "long-history-workflow",
  version: "1.0.0",
  runTtl: days(1),
  historyTtl: days(2),
  flow: [onStart(SupportWorkflowStart).toAgent(SupportAgent).toFinish(SupportWorkflowFinish)],
})
class LongHistoryWorkflow {}

@Application({
  name: "no-retention-reflection-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [SupportWorkflow],
  budgets: TEST_BUDGETS,
  reflection: Reflection.periodic({ rollupTtl: days(2), anomalyTtl: days(1) }),
})
class NoRetentionReflectionApplication {}

@Application({
  name: "ttl-none-reflection-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [NoHistoryWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: days(1) },
  reflection: Reflection.periodic({ rollupTtl: days(2), anomalyTtl: days(1) }),
})
class TtlNoneReflectionApplication {}

@Application({
  name: "short-history-ttl-reflection-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [SupportWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: days(1) },
  reflection: Reflection.periodic({ rollupTtl: days(2), anomalyTtl: days(1) }),
})
class ShortHistoryTtlReflectionApplication {}

@Application({
  name: "short-app-retention-reflection-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [LongHistoryWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: minutes(1) },
  reflection: Reflection.periodic({ rollupTtl: days(2), anomalyTtl: days(1) }),
})
class ShortAppRetentionReflectionApplication {}

@Application({
  name: "long-history-reflection-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [LongHistoryWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: days(2) },
  reflection: Reflection.periodic({ rollupTtl: days(4), anomalyTtl: days(1) }),
})
class LongHistoryReflectionApplication {}

const SPIN_INPUT = "SENSITIVE_PROMPT_TEXT";
const spin = callTool(LookupTool, { query: "x" });

describe("masked anomaly previews follow execution history retention (#1664)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  testWith(NoRetentionReflectionApplication)(
    "stores no preview and does not build it when the application keeps no execution history",
    async ({ app, mockModel }) => {
      const spy = vi.spyOn(previewModule, "maskedPreviewOf");
      mockModel(SupportAgent).thenReturn(spin, spin, spin);
      await expect(execute(app, SupportWorkflowStart, { text: SPIN_INPUT })).rejects.toBeInstanceOf(
        LimitError.ToolSpin,
      );

      const [entry] = await app.reflection.listAnomalies({ tenantId: "default", limit: 10 });
      expect(entry).toBeDefined();
      const store = app.resolve(ReflectionRollupRepository);
      const raw = await store.findAnomalyByExecutionId("default", entry?.executionId ?? "");
      expect(raw?.maskedPreviewPayload).toBeNull();
      expect(raw?.expiresAt.getTime()).toBe((raw?.recordedAt.getTime() ?? 0) + days(1));
      expect(spy).not.toHaveBeenCalled();

      const shown = await app.reflection.getSample({
        tenantId: "default",
        executionId: entry?.executionId ?? "",
        showText: true,
      });
      expect(shown).not.toHaveProperty("preview");
      expect(JSON.stringify(shown)).not.toContain(SPIN_INPUT);
    },
  );

  testWith(TtlNoneReflectionApplication)(
    "stores no preview and does not build it when the workflow historyTtl is Ttl.None",
    async ({ app, mockModel }) => {
      const spy = vi.spyOn(previewModule, "maskedPreviewOf");
      mockModel(SupportAgent).thenReturn(spin, spin, spin);
      await expect(execute(app, SupportWorkflowStart, { text: SPIN_INPUT })).rejects.toBeInstanceOf(
        LimitError.ToolSpin,
      );

      const [entry] = await app.reflection.listAnomalies({ tenantId: "default", limit: 10 });
      expect(entry).toBeDefined();
      const store = app.resolve(ReflectionRollupRepository);
      const raw = await store.findAnomalyByExecutionId("default", entry?.executionId ?? "");
      expect(raw?.maskedPreviewPayload).toBeNull();
      expect(raw?.expiresAt.getTime()).toBe((raw?.recordedAt.getTime() ?? 0) + days(1));
      expect(spy).not.toHaveBeenCalled();

      const shown = await app.reflection.getSample({
        tenantId: "default",
        executionId: entry?.executionId ?? "",
        showText: true,
      });
      expect(shown).not.toHaveProperty("preview");
      expect(JSON.stringify(shown)).not.toContain(SPIN_INPUT);
    },
  );

  testWith(ShortHistoryTtlReflectionApplication)(
    "stores no preview on an ended run with shorter historyTtl, never builds it, and keeps the sample for anomalyTtl",
    async ({ app, mockModel, clock }) => {
      const spy = vi.spyOn(previewModule, "maskedPreviewOf");
      mockModel(SupportAgent).thenReturn(spin, spin, spin);
      await expect(execute(app, SupportWorkflowStart, { text: SPIN_INPUT })).rejects.toBeInstanceOf(
        LimitError.ToolSpin,
      );

      const [entry] = await app.reflection.listAnomalies({ tenantId: "default", limit: 10 });
      const executionId = entry?.executionId ?? "";
      const store = app.resolve(ReflectionRollupRepository);
      const before = await store.findAnomalyByExecutionId("default", executionId);
      expect(before?.maskedPreviewPayload).toBeNull();
      expect(before?.expiresAt.getTime()).toBe((before?.recordedAt.getTime() ?? 0) + days(1));
      expect(spy).not.toHaveBeenCalled();

      // Past SupportWorkflow's historyTtl (1 minute): structural sample outlives it
      await clock.advance(minutes(2));

      const afterHistory = await app.reflection.getSample({
        tenantId: "default",
        executionId,
        showText: true,
      });
      expect(afterHistory).toBeDefined();
      expect(afterHistory).not.toHaveProperty("preview");
      expect(JSON.stringify(afterHistory)).not.toContain(SPIN_INPUT);

      // Past anomalyTtl (1 day): sweep deletes the sample
      await clock.advance(days(1));

      expect(await store.findAnomalyByExecutionId("default", executionId)).toBeUndefined();
    },
  );

  testWith(ShortHistoryTtlReflectionApplication)(
    "stores no preview on feedback with shorter historyTtl and keeps the sample for anomalyTtl",
    async ({ app, mockModel, clock }) => {
      mockModel(SupportAgent).thenReturn(replyWith("Done."));
      const answered = await execute(app, SupportWorkflowStart, { text: SPIN_INPUT });
      expect(
        await app.recordFeedback({ executionId: answered.executionId, score: -1, kind: "thumbs" }),
      ).toBe(true);

      const [entry] = await app.reflection.listAnomalies({ tenantId: "default", limit: 10 });
      const executionId = entry?.executionId ?? "";
      const store = app.resolve(ReflectionRollupRepository);
      const before = await store.findAnomalyByExecutionId("default", executionId);
      expect(before?.maskedPreviewPayload).toBeNull();
      expect(before?.expiresAt.getTime()).toBe((before?.recordedAt.getTime() ?? 0) + days(1));

      // Past SupportWorkflow's historyTtl (1 minute): structural sample outlives it
      await clock.advance(minutes(2));

      const afterHistory = await app.reflection.getSample({
        tenantId: "default",
        executionId,
        showText: true,
      });
      expect(afterHistory).toBeDefined();
      expect(afterHistory).not.toHaveProperty("preview");
      expect(JSON.stringify(afterHistory)).not.toContain(SPIN_INPUT);

      // Past anomalyTtl (1 day): sweep deletes the sample
      await clock.advance(days(1));

      expect(await store.findAnomalyByExecutionId("default", executionId)).toBeUndefined();
    },
  );

  testWith(ShortAppRetentionReflectionApplication)(
    "stores no preview when retention.executionRecords is shorter than anomalyTtl even if workflow historyTtl is longer",
    async ({ app, mockModel }) => {
      const spy = vi.spyOn(previewModule, "maskedPreviewOf");
      mockModel(SupportAgent).thenReturn(spin, spin, spin);
      await expect(execute(app, SupportWorkflowStart, { text: SPIN_INPUT })).rejects.toBeInstanceOf(
        LimitError.ToolSpin,
      );

      const [entry] = await app.reflection.listAnomalies({ tenantId: "default", limit: 10 });
      const executionId = entry?.executionId ?? "";
      const store = app.resolve(ReflectionRollupRepository);
      const raw = await store.findAnomalyByExecutionId("default", executionId);
      expect(raw?.maskedPreviewPayload).toBeNull();
      expect(raw?.expiresAt.getTime()).toBe((raw?.recordedAt.getTime() ?? 0) + days(1));
      expect(spy).not.toHaveBeenCalled();
    },
  );

  testWith(LongHistoryReflectionApplication)(
    "stores a preview when endedAt + effective history retention covers recordedAt + anomalyTtl",
    async ({ app, mockModel }) => {
      mockModel(SupportAgent).thenReturn(spin, spin, spin);
      await expect(execute(app, SupportWorkflowStart, { text: SPIN_INPUT })).rejects.toBeInstanceOf(
        LimitError.ToolSpin,
      );

      const [entry] = await app.reflection.listAnomalies({ tenantId: "default", limit: 10 });
      const executionId = entry?.executionId ?? "";
      const store = app.resolve(ReflectionRollupRepository);
      const raw = await store.findAnomalyByExecutionId("default", executionId);
      expect(raw?.maskedPreviewPayload).toBeTruthy();
      expect(raw?.expiresAt.getTime()).toBe((raw?.recordedAt.getTime() ?? 0) + days(1));

      const shown = await app.reflection.getSample({
        tenantId: "default",
        executionId,
        showText: true,
      });
      expect(shown?.preview).toMatchObject({
        untrusted: true,
        origin: "production-trace",
        executionId,
      });

      const summary = await app.reflection.summarize({ tenantId: "default" });
      expect(summary.scope).toBe("primary");
      const found = await app.reflection.detectHotspots({ tenantId: "default" }, { minRuns: 1 });
      expect(found.hotspots[0]?.sampleExecutionIds).toContain(executionId);
      const otherBuild = await app.reflection.detectHotspots(
        { tenantId: "default", buildId: "other-build" },
        { minRuns: 1 },
      );
      expect(otherBuild.hotspots).toEqual([]);
    },
  );

  testWith(LongHistoryReflectionApplication)(
    "stores no preview on late feedback when endedAt + historyTtl < recordedAt + anomalyTtl, while keeping full anomalyTtl",
    async ({ app, mockModel, clock }) => {
      mockModel(SupportAgent).thenReturn(replyWith("Done."));
      const answered = await execute(app, SupportWorkflowStart, { text: SPIN_INPUT });

      // Advance past historyTtl - anomalyTtl (1 day), still within historyTtl (2 days)
      await clock.advance(ms(days(1) + minutes(1)));

      expect(
        await app.recordFeedback({ executionId: answered.executionId, score: -1, kind: "thumbs" }),
      ).toBe(true);

      const [entry] = await app.reflection.listAnomalies({ tenantId: "default", limit: 10 });
      const executionId = entry?.executionId ?? "";
      const store = app.resolve(ReflectionRollupRepository);
      const raw = await store.findAnomalyByExecutionId("default", executionId);
      expect(raw?.maskedPreviewPayload).toBeNull();
      expect(raw?.expiresAt.getTime()).toBe((raw?.recordedAt.getTime() ?? 0) + days(1));

      const shown = await app.reflection.getSample({
        tenantId: "default",
        executionId,
        showText: true,
      });
      expect(shown).toBeDefined();
      expect(shown).not.toHaveProperty("preview");
      expect(JSON.stringify(shown)).not.toContain(SPIN_INPUT);
    },
  );
});

describe("#1664: a stored preview is checked again when it is read", () => {
  const endedAt = new Date("2026-01-01T00:00:00Z");
  const sample = { workflow: "w", endedAt };
  const policy = (ttls: readonly (readonly [string, number])[], afterMs: number) => ({
    historyTtls: new Map(ttls),
    now: () => new Date(endedAt.getTime() + afterMs),
  });

  it("is returned within the workflow's retention of today, counted from the run's end", () => {
    expect(isPreviewKept(sample, policy([["w", 5_000]], 4_000))).toBe(true);
  });

  it("is not returned once a shortened retention has passed, the workflow keeps no history now, or the run's record is gone", () => {
    expect(isPreviewKept(sample, policy([["w", 5_000]], 6_000))).toBe(false);
    expect(isPreviewKept(sample, policy([], 0))).toBe(false);
    const now = vi.fn(() => endedAt);
    expect(isPreviewKept(sample, { historyTtls: new Map(), now })).toBe(false);
    expect(now).not.toHaveBeenCalled();
    expect(isPreviewKept({ workflow: "w", endedAt: undefined }, policy([["w", 5_000]], 0))).toBe(
      false,
    );
  });
});
