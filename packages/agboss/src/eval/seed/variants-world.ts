import type { AppDeps } from "../../app/app-deps.js";
import type { BuiltApplication } from "../../application/create-app.js";
import type { Class } from "../../components/injection.js";
import { nameOf } from "../../components/name-of.js";
import { totalCost, totalTokens, type UsageRecord } from "../../finops/usage.js";
import { declarationOf } from "../../flow/decorators/declaration.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import { startInputIssuesOf } from "../../flow/runtime/start-input-issues.js";
import { resolveTarget } from "../../flow/target-ref.js";
import { meteredModel } from "../../graph/agent-loop/judge-model.js";
import type { JudgeBindingDeps } from "../run/judge-check.js";
import { asDeclared } from "../../models/model-pricing.js";
import { judgeBindingOf } from "../../llm/registry.js";
import { DEFAULT_MODEL_ALIAS } from "../../models/model-cascade.js";
import { modelProviderOf } from "../../models/model-provider.decorator.js";
import { turnsOfCase, type EvalCase } from "../suite/cases.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import { nodeKindOf } from "../suite/node-suite-rules.js";
import { VariantRelationKind } from "../suite/variant-relation.js";
import { agentValidatorOf, inputSchemaOf, plainGivenOf } from "./variants-shapes.js";
import type { VariantCaseSeed, VariantWorld } from "./variants.js";

/**
 * What `agboss eval variants` reads of the built application (#870 AC1, decision 107): the suite's
 * input schema and DTO validator (start or isolated agent/router), the valid routes and finishes
 * for counterfactual relations, and a metered generator model.
 */

/** The suite's variant world together with the workflow deps whose gateway provides the generator. */
export interface BuiltVariantWorld {
  readonly world: VariantWorld;
  readonly deps: AppDeps;
}

/** The metered generator model used to synthesize variant drafts. */
export interface VariantGenerator {
  readonly model: string;
  readonly generate: (prompt: string) => Promise<string>;
  readonly spentUsd: () => number;
  readonly spentTokens: () => number;
}

/** Declared routes of a `@Router` target, sorted by component name. */
function routerRoutesOf(target: Class): readonly string[] {
  const declaration = declarationOf(target);
  if (declaration?.kind !== ComponentKind.Router) return [];
  return declaration.options.routes
    .map((route) => nameOf(resolveTarget(typeof route === "function" ? route : route.target)))
    .sort();
}

/** Builds the VariantWorld for a workflow suite (`@EvalSuite({ start })`). */
function workflowVariantWorld(
  built: BuiltApplication,
  meta: EvalSuiteMeta,
  start: Class,
): BuiltVariantWorld | undefined {
  const startId = nameOf(start);
  const workflow = built.workflows.find((one) => one.deps.graph.nodes.has(startId));
  if (workflow === undefined) return undefined;
  const declaration = declarationOf(start);
  if (declaration?.kind !== ComponentKind.WorkflowStart) return undefined;
  const nodes = [...workflow.deps.graph.nodes.values()];
  const validRoutes = nodes
    .filter(
      (node) =>
        node.declaration.kind !== ComponentKind.WorkflowStart &&
        node.declaration.kind !== ComponentKind.WorkflowFinish,
    )
    .map((node) => node.id)
    .sort();
  const validFinishes = nodes
    .filter((node) => node.declaration.kind === ComponentKind.WorkflowFinish)
    .map((node) => node.id)
    .sort();
  const allowedRelations: VariantRelationKind[] = [
    VariantRelationKind.SameDecision,
    VariantRelationKind.SameRoute,
    VariantRelationKind.MustClarify,
    ...(validRoutes.length > 0 ? [VariantRelationKind.ExpectedRoute] : []),
    ...(validFinishes.length > 0 ? [VariantRelationKind.ExpectedFinish] : []),
  ];
  return {
    deps: workflow.deps,
    world: {
      suite: meta.name,
      target: startId,
      suiteKind: "workflow",
      inputSchema: inputSchemaOf(declaration.options.input),
      allowedRelations,
      validRoutes,
      validFinishes,
      isInputValid: (value) => startInputIssuesOf(start, value).length === 0,
    },
  };
}

/** Builds the VariantWorld for a node suite (`@EvalSuite({ target })`). */
function nodeVariantWorld(
  built: BuiltApplication,
  meta: EvalSuiteMeta,
  target: Class,
): BuiltVariantWorld | undefined {
  const kind = nodeKindOf(meta);
  if (kind === undefined) return undefined;
  const targetId = nameOf(target);
  const workflow =
    built.workflows.find((one) => one.deps.graph.nodes.has(targetId)) ?? built.workflows[0];
  if (workflow === undefined) return undefined;
  if (kind === ComponentKind.Router) {
    const validRoutes = routerRoutesOf(target);
    return {
      deps: workflow.deps,
      world: {
        suite: meta.name,
        target: targetId,
        suiteKind: "router",
        inputSchema: { type: "string", minLength: 1 },
        allowedRelations: [
          VariantRelationKind.SameDecision,
          VariantRelationKind.SameRoute,
          ...(validRoutes.length > 0 ? [VariantRelationKind.ExpectedRoute] : []),
        ],
        validRoutes,
        validFinishes: [],
        isInputValid: (value) => typeof value === "string" && value.trim().length > 0,
      },
    };
  }
  const { inputSchema, isInputValid } = agentValidatorOf(target);
  return {
    deps: workflow.deps,
    world: {
      suite: meta.name,
      target: targetId,
      suiteKind: "agent",
      inputSchema,
      allowedRelations: [VariantRelationKind.SameDecision],
      validRoutes: [],
      validFinishes: [],
      isInputValid,
    },
  };
}

/** Builds the VariantWorld and workflow deps for any workflow or node `@EvalSuite`. */
export function variantsWorldOf(
  built: BuiltApplication,
  meta: EvalSuiteMeta,
): BuiltVariantWorld | undefined {
  if (meta.start !== undefined) return workflowVariantWorld(built, meta, meta.start);
  if (meta.target !== undefined) return nodeVariantWorld(built, meta, meta.target);
  return undefined;
}

/** Extracts the base case seeds (last turn input + serialized `given`) from a checked suite. */
export function variantCasesOf(meta: EvalSuiteMeta): readonly VariantCaseSeed[] {
  return meta.cases.flatMap((written: EvalCase): readonly VariantCaseSeed[] => {
    const last = turnsOfCase(written).at(-1);
    if (last === undefined) return [];
    const given = plainGivenOf(written.given);
    return [{ name: written.name, input: last.input, ...(given === undefined ? {} : { given }) }];
  });
}

/** Creates the metered generator model for `eval variants`, tracking both USD spend and tokens. */
export function variantGeneratorOf(
  deps: JudgeBindingDeps,
  meta: Pick<EvalSuiteMeta, "name" | "modelProvider">,
  choice: { readonly model?: string | undefined; readonly provider?: string | undefined },
): VariantGenerator | undefined {
  const { gateway } = deps.evaluation;
  if (gateway === undefined) return undefined;
  const model = choice.model ?? DEFAULT_MODEL_ALIAS;
  const suiteProvider =
    meta.modelProvider === undefined ? undefined : modelProviderOf(meta.modelProvider).name;
  const provider = choice.provider ?? suiteProvider;
  const binding = judgeBindingOf(
    `${meta.name}-variants`,
    { model, ...(provider === undefined ? {} : { modelProvider: provider }) },
    deps.config,
    gateway,
    deps.evaluation.pricing ?? asDeclared,
  );
  const spent: UsageRecord[] = [];
  const modelCalls = meteredModel({ name: `${meta.name}-variants`, binding }, spent);
  return {
    model,
    generate: (prompt) => modelCalls.invoke(prompt),
    spentUsd: () => totalCost(spent),
    spentTokens: () => totalTokens(spent),
  };
}
