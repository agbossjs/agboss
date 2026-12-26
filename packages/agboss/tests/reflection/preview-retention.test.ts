/**
 * #1664 security review fixes for masked anomaly previews:
 * 1. `maskedPreviewOf` merges `end.failedVisit` before building `heldValuesHidden`, so a sensitive
 *    tool argument present only in the failed visit never appears in the preview when quoted in the
 *    start input or output.
 * 2. Previews are built only where execution history is kept (not when `retention.executionRecords`
 *    is unset or workflow `historyTtl` is `Ttl.None`), and are dropped at read once past the
 *    workflow's effective `historyTtl` while leaving the structural sample's expiry unchanged.
 */
import { describe, expect, it } from "vitest";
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
import { maskedPreviewOf } from "../../src/app/reflection-preview.js";
import { mergedRecordsOf } from "../../src/flow/runtime/carried-records.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history-types.js";
import { ReflectionRollupRepository } from "../../src/stores/index.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, minutes } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { asFixture } from "../helpers/as-fixture.js";
import { execute, onStart } from "../helpers/flow.js";
import { sampleOf } from "../../src/testing/contracts/reflection-rollup-data.js";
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
  workflows: [SecretWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: minutes(1) },
  reflection: Reflection.periodic({ rollupTtl: days(2), anomalyTtl: days(1) }),
})
class ShortAppRetentionReflectionApplication {}

const SPIN_INPUT = "SENSITIVE_PROMPT_TEXT";
const spin = callTool(LookupTool, { query: "x" });

describe("masked anomaly previews follow execution history retention (#1664)", () => {
  testWith(NoRetentionReflectionApplication)(
    "stores no preview when the application keeps no execution history",
    async ({ app, mockModel }) => {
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

      const shown = await app.reflection.getSample({
        tenantId: "default",
        executionId: entry?.executionId ?? "",
        showText: true,
      });
      expect(shown).not.toHaveProperty("preview");
      expect(JSON.stringify(shown)).not.toContain(SPIN_INPUT);
    },
  );

  testWith(NoRetentionReflectionApplication)(
    "drops an existing stored preview at read when the application keeps no execution history",
    async ({ app, clock }) => {
      await app.ready();
      const store = app.resolve(ReflectionRollupRepository);
      const now = clock.now();
      await store.recordFeedbackDelta(
        {
          tenantId: "default",
          rootExecutionId: "legacy-run",
          bucketStartMs: now.getTime() - (now.getTime() % 3_600_000),
          bucketWidthMs: 3_600_000,
          workflow: "support-workflow",
          buildId: "b",
          profile: "base",
          experimentId: "",
          variantId: "",
          isShadowDryRun: false,
          feedbackPositive: 0,
          feedbackNegative: 1,
          judgeHumanDisagreements: 0,
          expiresAt: new Date(now.getTime() + days(1)),
          anomalyReservoirPerBucket: 10,
        },
        sampleOf("legacy-run:negative-feedback", 0, {
          tenantId: "default",
          executionId: "legacy-run",
          workflow: "support-workflow",
          recordedAt: now,
          maskedPreviewPayload: JSON.stringify({ input: { text: SPIN_INPUT } }),
          expiresAt: new Date(now.getTime() + days(1)),
        }),
      );

      const shown = await app.reflection.getSample({
        tenantId: "default",
        executionId: "legacy-run",
        showText: true,
      });
      expect(shown).toBeDefined();
      expect(shown).not.toHaveProperty("preview");
    },
  );

  testWith(TtlNoneReflectionApplication)(
    "stores no preview when the workflow historyTtl is Ttl.None",
    async ({ app, mockModel }) => {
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
    "caps an ended-run preview sample's expiry at historyTtl and deletes it on sweep",
    async ({ app, mockModel, clock }) => {
      mockModel(SupportAgent).thenReturn(spin, spin, spin);
      await expect(execute(app, SupportWorkflowStart, { text: SPIN_INPUT })).rejects.toBeInstanceOf(
        LimitError.ToolSpin,
      );

      const [entry] = await app.reflection.listAnomalies({ tenantId: "default", limit: 10 });
      const executionId = entry?.executionId ?? "";
      const store = app.resolve(ReflectionRollupRepository);
      const before = await store.findAnomalyByExecutionId("default", executionId);
      expect(before?.maskedPreviewPayload).toBeTruthy();
      expect(before?.expiresAt.getTime()).toBe((before?.recordedAt.getTime() ?? 0) + minutes(1));

      const withinTtl = await app.reflection.getSample({
        tenantId: "default",
        executionId,
        showText: true,
      });
      expect(withinTtl?.preview).toMatchObject({
        untrusted: true,
        origin: "production-trace",
        executionId,
      });

      // Past SupportWorkflow's historyTtl (1 minute), well before anomalyTtl (1 day): sweep deletes it
      await clock.advance(minutes(2));

      expect(await store.findAnomalyByExecutionId("default", executionId)).toBeUndefined();
      expect(
        await app.reflection.getSample({ tenantId: "default", executionId, showText: true }),
      ).toBeUndefined();
    },
  );

  testWith(ShortHistoryTtlReflectionApplication)(
    "caps a feedback preview sample's expiry at historyTtl and deletes it on sweep",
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
      expect(before?.maskedPreviewPayload).toBeTruthy();
      expect(before?.expiresAt.getTime()).toBe((before?.recordedAt.getTime() ?? 0) + minutes(1));

      // Past SupportWorkflow's historyTtl (1 minute), well before anomalyTtl (1 day): sweep deletes it
      await clock.advance(minutes(2));

      expect(await store.findAnomalyByExecutionId("default", executionId)).toBeUndefined();
      expect(
        await app.reflection.getSample({ tenantId: "default", executionId, showText: true }),
      ).toBeUndefined();
    },
  );

  testWith(ShortAppRetentionReflectionApplication)(
    "drops the preview at read once past min(historyTtl, retention.executionRecords)",
    async ({ app, clock }) => {
      await app.ready();
      const store = app.resolve(ReflectionRollupRepository);
      const now = clock.now();
      await store.recordFeedbackDelta(
        {
          tenantId: "default",
          rootExecutionId: "capped-run",
          bucketStartMs: now.getTime() - (now.getTime() % 3_600_000),
          bucketWidthMs: 3_600_000,
          workflow: "secret-workflow",
          buildId: "b",
          profile: "base",
          experimentId: "",
          variantId: "",
          isShadowDryRun: false,
          feedbackPositive: 0,
          feedbackNegative: 1,
          judgeHumanDisagreements: 0,
          expiresAt: new Date(now.getTime() + days(1)),
          anomalyReservoirPerBucket: 10,
        },
        sampleOf("capped-run:negative-feedback", 0, {
          tenantId: "default",
          executionId: "capped-run",
          workflow: "secret-workflow",
          recordedAt: now,
          maskedPreviewPayload: JSON.stringify({ input: { text: SPIN_INPUT } }),
          expiresAt: new Date(now.getTime() + days(1)),
        }),
      );

      expect(
        (
          await app.reflection.getSample({
            tenantId: "default",
            executionId: "capped-run",
            showText: true,
          })
        )?.preview,
      ).toBeDefined();

      // Past retention.executionRecords (1 minute), though SecretWorkflow.historyTtl is 1 day
      await clock.advance(minutes(2));

      const afterExpiry = await app.reflection.getSample({
        tenantId: "default",
        executionId: "capped-run",
        showText: true,
      });
      expect(afterExpiry).toBeDefined();
      expect(afterExpiry).not.toHaveProperty("preview");
    },
  );
});
