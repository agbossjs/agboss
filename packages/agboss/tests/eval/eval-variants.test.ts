/**
 * #870 AC1, decision 107 — `agboss eval variants`: DTO-validated paraphrase and counterfactual
 * drafts with applicable `VariantRelation`s, budget caps (`maxSpendUsd` / `maxTokens`), refusal of
 * inapplicable or injected relations, and merge into `<suite>.eval-drafts.json`.
 */
import { describe, expect, it, vi } from "vitest";
import { Application } from "../../src/index.js";
import { TEST_RUNNER_BUDGETS } from "../../src/testing/default-budgets.js";
import {
  CreditWorkflow,
  CreditWorkflowStart,
  DeskRouter,
  OrderIntakeAgent,
} from "../flow/fixtures/credit.fixture.js";
import {
  EvalSuite,
  ToolEvalMode,
  VariantRelationKind,
  evalCase,
  turn,
} from "../../src/eval/index.js";
import {
  EVAL_DRAFTS_KIND,
  EVAL_DRAFTS_SCHEMA_VERSION,
  EvalDraftSource,
  type EvalDraftsFile,
} from "../../src/eval/seed/draft.js";
import {
  generateVariantDrafts,
  mergeVariantDrafts,
  parseDraftsFile,
  variantPromptOf,
  type VariantWorld,
} from "../../src/eval/seed/variants.js";
import {
  variantCasesOf,
  variantGeneratorOf,
  variantsWorldOf,
} from "../../src/eval/seed/variants-world.js";
import { checkEvalSuite } from "../../src/eval/suite/check-suite.js";
import { builtForEvalOf } from "../../src/eval/run/attempt-isolation.js";
import {
  CircuitBreakerPolicy,
  ModelCost,
  ModelProvider,
  type ModelProviderRequest,
  type ModelProviderResponse,
} from "../../src/models/index.js";
import { minutes, seconds, usd } from "../../src/units/index.js";

const workflowWorld = (overrides: Partial<VariantWorld> = {}): VariantWorld => ({
  suite: "refunds-eval-suite",
  target: "refund-workflow-start",
  suiteKind: "workflow",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string", minLength: 1 }, amount: { type: "number", minimum: 0 } },
    required: ["text", "amount"],
  },
  allowedRelations: [
    VariantRelationKind.SameDecision,
    VariantRelationKind.SameRoute,
    VariantRelationKind.MustClarify,
    VariantRelationKind.ExpectedRoute,
    VariantRelationKind.ExpectedFinish,
  ],
  validRoutes: ["triage-router", "approve-agent", "escalate-agent"],
  validFinishes: ["approved-workflow-finish", "denied-workflow-finish"],
  isInputValid: (value) =>
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { text?: unknown }).text === "string" &&
    (value as { text: string }).text.length > 0 &&
    typeof (value as { amount?: unknown }).amount === "number" &&
    (value as { amount: number }).amount >= 0,
  ...overrides,
});

describe("#870 AC1: generateVariantDrafts (pure)", () => {
  it("writes DTO-validated paraphrases and counterfactuals for a workflow suite, carrying given and deduplicating names", async () => {
    const reply = [
      "Here are the variants:",
      "```json",
      JSON.stringify([
        {
          input: { text: "Please refund my order of $15", amount: 15 },
          relation: { kind: "same-decision", target: "ignored-extra" },
          note: "polite paraphrase",
        },
        {
          input: { text: "Refund my $5000 order", amount: 5000 },
          relation: { kind: "expected-finish", finish: "denied-workflow-finish" },
          note: "above cap",
        },
        {
          input: { text: "Refund something", amount: 10 },
          relation: { kind: "must-clarify" },
          note: "missing order id",
        },
        {
          input: { text: "Route to escalation", amount: 900 },
          relation: { kind: "expected-route", target: "escalate-agent" },
        },
      ]),
      "```",
    ].join("\n");

    const made = await generateVariantDrafts({
      world: workflowWorld(),
      cases: [
        {
          name: "small-refund",
          input: { text: "refund $15", amount: 15 },
          given: { now: "2026-01-01T00:00:00.000Z" },
        },
      ],
      count: 4,
      generate: async () => reply,
      spentUsd: () => 0.01,
      spentTokens: () => 120,
      takenNames: new Set(["small-refund-variant-1"]),
    });

    expect(made.refused).toEqual([]);
    expect(made.budgetExceeded).toBeUndefined();
    expect(made.drafts).toEqual([
      {
        name: "small-refund-variant-2",
        source: EvalDraftSource.Variant,
        baseCase: "small-refund",
        input: { text: "Please refund my order of $15", amount: 15 },
        relation: { kind: VariantRelationKind.SameDecision },
        given: { now: "2026-01-01T00:00:00.000Z" },
        note: "polite paraphrase",
        needs: [],
      },
      {
        name: "small-refund-variant-3",
        source: EvalDraftSource.Variant,
        baseCase: "small-refund",
        input: { text: "Refund my $5000 order", amount: 5000 },
        relation: {
          kind: VariantRelationKind.ExpectedFinish,
          finish: "denied-workflow-finish",
        },
        given: { now: "2026-01-01T00:00:00.000Z" },
        note: "above cap",
        needs: [],
      },
      {
        name: "small-refund-variant-4",
        source: EvalDraftSource.Variant,
        baseCase: "small-refund",
        input: { text: "Refund something", amount: 10 },
        relation: { kind: VariantRelationKind.MustClarify },
        given: { now: "2026-01-01T00:00:00.000Z" },
        note: "missing order id",
        needs: [],
      },
      {
        name: "small-refund-variant-5",
        source: EvalDraftSource.Variant,
        baseCase: "small-refund",
        input: { text: "Route to escalation", amount: 900 },
        relation: { kind: VariantRelationKind.ExpectedRoute, target: "escalate-agent" },
        given: { now: "2026-01-01T00:00:00.000Z" },
        needs: [],
      },
    ]);
  });

  it("refuses invalid inputs, custom/injected relations, inapplicable relations, and unknown targets/finishes", async () => {
    const reply = JSON.stringify([
      "not-an-object",
      { relation: { kind: "same-decision" } },
      { input: { text: "", amount: -5 }, relation: { kind: "same-decision" } },
      { input: { text: "ok", amount: 5 }, relation: "same-decision" },
      { input: { text: "ok", amount: 5 }, relation: { kind: "custom", check: "() => true" } },
      { input: { text: "ok", amount: 5 }, relation: { kind: "expected-route", target: "ghost" } },
      {
        input: { text: "ok", amount: 5 },
        relation: { kind: "expected-finish", finish: "ghost-finish" },
      },
      { input: { text: "ok", amount: 5 }, relation: { kind: "expected-route" } },
      { input: { text: "ok", amount: 5 }, relation: { kind: "expected-finish" } },
    ]);

    const made = await generateVariantDrafts({
      world: workflowWorld(),
      cases: [{ name: "c1", input: { text: "hi", amount: 1 } }],
      count: 10,
      generate: async () => reply,
      spentUsd: () => 0,
      spentTokens: () => 0,
    });

    expect(made.drafts).toEqual([]);
    expect(made.refused).toHaveLength(9);
    expect(made.refused.map((r) => r.reason)).toEqual([
      "an item that is not an object",
      "an input the suite's schema does not accept",
      "an input the suite's schema does not accept",
      "a relation that is not an object",
      'relation "custom" is not applicable to a workflow suite',
      'expected-route names an unknown target "ghost"',
      'expected-finish names an unknown finish "ghost-finish"',
      "expected-route needs a target name",
      "expected-finish needs a finish name",
    ]);
  });

  it("enforces agent and router relation restrictions (never must-clarify or expected-finish on node suites)", async () => {
    const agentWorld = workflowWorld({
      suiteKind: "agent",
      allowedRelations: [VariantRelationKind.SameDecision],
      validRoutes: [],
      validFinishes: [],
    });
    const reply = JSON.stringify([
      { input: { text: "ok", amount: 1 }, relation: { kind: "same-decision" } },
      { input: { text: "ok", amount: 2 }, relation: { kind: "same-route" } },
      { input: { text: "ok", amount: 3 }, relation: { kind: "must-clarify" } },
      {
        input: { text: "ok", amount: 4 },
        relation: { kind: "expected-finish", finish: "approved-workflow-finish" },
      },
    ]);

    const made = await generateVariantDrafts({
      world: agentWorld,
      cases: [{ name: "a1", input: { text: "base", amount: 1 } }],
      count: 5,
      generate: async () => reply,
      spentUsd: () => 0,
      spentTokens: () => 0,
    });

    expect(made.drafts).toHaveLength(1);
    expect(made.drafts[0]?.relation).toEqual({ kind: VariantRelationKind.SameDecision });
    expect(made.refused).toHaveLength(3);
  });

  it("refuses replies with no JSON array and stops before calling when spend or token limits are reached", async () => {
    const noArray = await generateVariantDrafts({
      world: workflowWorld(),
      cases: [{ name: "c1", input: { text: "a", amount: 1 } }],
      count: 2,
      generate: async () => "no array here",
      spentUsd: () => 0,
      spentTokens: () => 0,
    });
    expect(noArray.drafts).toEqual([]);
    expect(noArray.refused).toEqual([{ caseName: "c1", reason: "the reply holds no JSON array" }]);

    let spend = 0;
    const generateSpend = vi.fn(async () => {
      spend += 0.5;
      return JSON.stringify([
        { input: { text: "v1", amount: 1 }, relation: { kind: "same-decision" } },
      ]);
    });
    const cappedSpend = await generateVariantDrafts({
      world: workflowWorld(),
      cases: [
        { name: "c1", input: { text: "a", amount: 1 } },
        { name: "c2", input: { text: "b", amount: 2 } },
      ],
      count: 1,
      generate: generateSpend,
      spentUsd: () => spend,
      spentTokens: () => 0,
      maxSpendUsd: 0.5,
    });
    expect(generateSpend).toHaveBeenCalledTimes(1);
    expect(cappedSpend.drafts).toHaveLength(1);
    expect(cappedSpend.budgetExceeded).toBe("spend");
    expect(cappedSpend.refused).toEqual([
      { caseName: "c2", reason: "the spend limit was reached before this call" },
    ]);

    let tokens = 0;
    const generateTokens = vi.fn(async () => {
      tokens += 200;
      return JSON.stringify([
        { input: { text: "v1", amount: 1 }, relation: { kind: "same-decision" } },
      ]);
    });
    const cappedTokens = await generateVariantDrafts({
      world: workflowWorld(),
      cases: [
        { name: "c1", input: { text: "a", amount: 1 } },
        { name: "c2", input: { text: "b", amount: 2 } },
      ],
      count: 1,
      generate: generateTokens,
      spentUsd: () => 0,
      spentTokens: () => tokens,
      maxTokens: 200,
    });
    expect(generateTokens).toHaveBeenCalledTimes(1);
    expect(cappedTokens.drafts).toHaveLength(1);
    expect(cappedTokens.budgetExceeded).toBe("tokens");
    expect(cappedTokens.refused).toEqual([
      { caseName: "c2", reason: "the token limit was reached before this call" },
    ]);
  });

  it("variantPromptOf includes schema, allowed relations, valid routes and valid finishes", () => {
    const prompt = variantPromptOf(
      workflowWorld(),
      { name: "c1", input: { text: "hi", amount: 5 } },
      3,
    );

    expect(prompt).toContain("same-decision");
    expect(prompt).toContain("expected-route");
    expect(prompt).toContain("escalate-agent");
    expect(prompt).toContain("approved-workflow-finish");
    expect(prompt).toContain("Write exactly 3 variants");
  });

  it("parseDraftsFile & mergeVariantDrafts preserve existing drafts and refuse invalid files", () => {
    const existing: EvalDraftsFile = {
      kind: EVAL_DRAFTS_KIND,
      schemaVersion: EVAL_DRAFTS_SCHEMA_VERSION,
      suite: "refunds-eval-suite",
      target: "refund-workflow-start",
      drafts: [
        {
          name: "existing-1",
          source: EvalDraftSource.Structural,
          input: { text: "a", amount: 0 },
          needs: [],
        },
      ],
      unresolved: [{ what: "route x", reason: "unreached" }],
    };
    const parsed = parseDraftsFile(JSON.stringify(existing), "refunds-eval-suite");
    expect(parsed.kind).toBe("read");

    const merged = mergeVariantDrafts(
      parsed.kind === "read" ? parsed.file : undefined,
      { suite: "refunds-eval-suite", target: "refund-workflow-start" },
      [
        {
          name: "c1-variant-1",
          source: EvalDraftSource.Variant,
          baseCase: "c1",
          input: { text: "b", amount: 1 },
          relation: { kind: VariantRelationKind.SameDecision },
          needs: [],
        },
      ],
    );
    expect(merged.drafts).toHaveLength(2);
    expect(merged.unresolved).toEqual([{ what: "route x", reason: "unreached" }]);

    expect(parseDraftsFile("{bad", "refunds-eval-suite")).toEqual({
      kind: "invalid",
      reason: "not JSON",
    });
    expect(parseDraftsFile(JSON.stringify({ kind: "other" }), "refunds-eval-suite")).toEqual({
      kind: "invalid",
      reason: `not a drafts file (kind ${EVAL_DRAFTS_KIND})`,
    });
    expect(parseDraftsFile(JSON.stringify(existing), "other-suite")).toEqual({
      kind: "invalid",
      reason: 'drafts file belongs to suite "refunds-eval-suite", not "other-suite"',
    });
  });
});

@ModelProvider({
  name: "scripted-variants-model-provider",
  description: "Returns scripted JSON variant arrays for unit tests",
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromResponse(),
  circuitBreakerPolicy: CircuitBreakerPolicy.fixed({
    failureThreshold: 5,
    failureWindow: minutes(1),
    openDuration: seconds(30),
  }),
  model: "test/mock",
})
class ScriptedVariantsModelProvider {
  async complete(_request: ModelProviderRequest): Promise<ModelProviderResponse> {
    return {
      text: JSON.stringify([
        {
          input: { text: "Please process ten dollars" },
          relation: { kind: "same-decision" },
        },
      ]),
      usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
      cost: usd(0.002),
    };
  }
}

@Application({
  name: "variants-scripted-application",
  version: "1.0.0",
  modelProvider: ScriptedVariantsModelProvider,
  budgets: TEST_RUNNER_BUDGETS,
  defaults: { models: { maxTokens: 512 } },
  workflows: [CreditWorkflow],
})
class VariantsScriptedApplication {}

@EvalSuite({
  name: "credit-variants-eval-suite",
  start: CreditWorkflowStart,
  cases: [
    evalCase({
      name: "small-order",
      turns: [turn({ text: "order 10" })],
    }),
  ],
})
class CreditVariantsEvalSuite {}

@EvalSuite({
  name: "desk-router-variants-eval-suite",
  target: DeskRouter,
  cases: [evalCase({ name: "route-small", input: "order $10" })],
})
class DeskRouterVariantsEvalSuite {}

@EvalSuite({
  name: "intake-agent-variants-eval-suite",
  target: OrderIntakeAgent,
  toolEvalMode: ToolEvalMode.Mock,
  cases: [
    evalCase({
      name: "intake-one",
      input: { message: { text: "order 10" } },
      given: { now: "2026-01-01T00:00:00.000Z" },
    }),
  ],
})
class IntakeAgentVariantsEvalSuite {}

describe("#870 AC1: variantsWorldOf & variantGeneratorOf on real application", () => {
  it("builds workflow, router, and agent worlds with exact DTO validation and applicable relations", async () => {
    const built = await builtForEvalOf(VariantsScriptedApplication, { processEnv: {} });
    try {
      const wfMeta = checkEvalSuite(VariantsScriptedApplication, CreditVariantsEvalSuite);
      const wf = variantsWorldOf(built, wfMeta);
      expect(wf).toBeDefined();
      if (wf === undefined) return;
      expect(wf.world.suiteKind).toBe("workflow");
      expect(wf.world.allowedRelations).toEqual([
        VariantRelationKind.SameDecision,
        VariantRelationKind.SameRoute,
        VariantRelationKind.MustClarify,
        VariantRelationKind.ExpectedRoute,
        VariantRelationKind.ExpectedFinish,
      ]);
      expect(wf.world.validFinishes).toContain("credit-workflow-finish");
      expect(wf.world.validFinishes).toContain("no-order-workflow-finish");
      expect(wf.world.validRoutes).toContain("order-intake-agent");
      expect(wf.world.isInputValid({ text: "hello" })).toBe(true);
      expect(wf.world.isInputValid({ text: 123 })).toBe(false);

      const routerMeta = checkEvalSuite(VariantsScriptedApplication, DeskRouterVariantsEvalSuite);
      const router = variantsWorldOf(built, routerMeta);
      expect(router).toBeDefined();
      if (router === undefined) return;
      expect(router.world.suiteKind).toBe("router");
      expect(router.world.allowedRelations).toEqual([
        VariantRelationKind.SameDecision,
        VariantRelationKind.SameRoute,
        VariantRelationKind.ExpectedRoute,
      ]);
      expect(router.world.validRoutes).toEqual(["no-order-workflow-finish", "order-intake-agent"]);
      expect(router.world.isInputValid("reworded request")).toBe(true);
      expect(router.world.isInputValid("   ")).toBe(false);
      expect(router.world.isInputValid({ text: "not a string" })).toBe(false);

      const agentMeta = checkEvalSuite(VariantsScriptedApplication, IntakeAgentVariantsEvalSuite);
      const agent = variantsWorldOf(built, agentMeta);
      expect(agent).toBeDefined();
      if (agent === undefined) return;
      expect(agent.world.suiteKind).toBe("agent");
      expect(agent.world.allowedRelations).toEqual([VariantRelationKind.SameDecision]);
      expect(agent.world.isInputValid({ message: { text: "ok" } })).toBe(true);
      expect(agent.world.isInputValid({ message: { text: 123 } })).toBe(false);
      expect(agent.world.isInputValid("not an object")).toBe(false);

      const seeds = variantCasesOf(agentMeta);
      expect(seeds).toEqual([
        {
          name: "intake-one",
          input: { message: { text: "order 10" } },
          given: { now: "2026-01-01T00:00:00.000Z" },
        },
      ]);
    } finally {
      await built.app.close();
    }
  });

  it("variantGeneratorOf meters spend and tokens through a scripted ModelProvider", async () => {
    const built = await builtForEvalOf(VariantsScriptedApplication, { processEnv: {} });
    try {
      const wfMeta = checkEvalSuite(VariantsScriptedApplication, CreditVariantsEvalSuite);
      const found = variantsWorldOf(built, wfMeta);
      expect(found).toBeDefined();
      if (found === undefined) return;
      const generator = variantGeneratorOf(found.deps, wfMeta, {
        model: "test/mock",
        provider: "scripted-variants-model-provider",
      });
      expect(generator).toBeDefined();
      if (generator === undefined) return;

      const made = await generateVariantDrafts({
        world: found.world,
        cases: variantCasesOf(wfMeta),
        count: 1,
        generate: generator.generate,
        spentUsd: generator.spentUsd,
        spentTokens: generator.spentTokens,
      });

      expect(made.drafts).toHaveLength(1);
      expect(generator.spentTokens()).toBe(150);
      expect(generator.spentUsd()).toBeCloseTo(0.002, 6);
    } finally {
      await built.app.close();
    }
  });
});
