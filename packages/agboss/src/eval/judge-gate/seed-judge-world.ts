import type { AppDeps } from "../../app/app-deps.js";
import type { BuiltApplication } from "../../application/create-app.js";
import type { Class } from "../../components/injection.js";
import { isCodeJudge } from "../../components/judge-decorators.js";
import type { JudgeBindingDeps, JudgeModelUse } from "../run/judge-check.js";
import { checkedJudgeOf, loadedCriterionOf } from "../../components/judge-parts.js";
import { jsonSchemaOf, validate } from "../../dto/schema.js";
import type { DtoClass } from "../../dto/types.js";
import { totalCost, type UsageRecord } from "../../finops/usage.js";
import { plainOutputClassOf } from "../../flow/finish-output.js";
import { isJudgedBy, judgedShapeOf } from "../../flow/analyse/rules/text-agents.js";
import { modelFamilyOf } from "../../flow/analyse/rules/judge-family.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import { meteredModel } from "../../graph/agent-loop/judge-model.js";
import { asDeclared } from "../../models/model-pricing.js";
import { judgeBindingOf } from "../../llm/registry.js";
import { DEFAULT_MODEL_ALIAS } from "../../models/model-cascade.js";
import { modelProviderOf } from "../../models/model-provider.decorator.js";
import { criterionLoaderOf } from "./judge-world.js";
import type { JudgeSeedWorld } from "./seed-judge.js";

/**
 * What `agboss eval seed-judge` reads of the built application (#871, decision 96): the finish a model
 * judge judges, the start that leads to it, the criterion as the judge's model reads it — and a generator
 * model, not the judge's own when the project has another to give. The one pure part (the prompts, the
 * drafts) is `seed-judge.ts`.
 */

/** A DTO value check: whether `raw` is a valid instance of the DTO. */
function isValidFor(dto: DtoClass): (raw: unknown) => boolean {
  return (raw) => {
    try {
      validate(dto, raw);
      return true;
    } catch {
      return false;
    }
  };
}

/** The judge's world, and the workflow's deps it was found in (its config and models). */
export interface SeedWorld {
  readonly world: JudgeSeedWorld;
  readonly deps: AppDeps;
}

type GraphNode =
  ReturnType<AppDeps["graph"]["nodes"]["values"]> extends IterableIterator<infer N> ? N : never;

/** The finish node whose output the judge judges, with that output's class. */
function judgedFinishOf(nodes: readonly GraphNode[], judged: readonly DtoClass[]) {
  for (const node of nodes) {
    const { declaration } = node;
    if (declaration.kind !== ComponentKind.WorkflowFinish) continue;
    const output = plainOutputClassOf(declaration.options.output);
    if (output !== undefined && judged.some((one) => isJudgedBy(output, one)))
      return { node, output };
  }
  return undefined;
}

/** The first start of the workflow and its input DTO, when that is one class. */
function startOf(nodes: readonly GraphNode[]) {
  const node = nodes.find(({ declaration }) => declaration.kind === ComponentKind.WorkflowStart);
  const { declaration } = node ?? {};
  const input =
    declaration?.kind === ComponentKind.WorkflowStart &&
    typeof declaration.options.input === "function"
      ? declaration.options.input
      : undefined;
  return { id: node?.id ?? "start", input };
}

/** The judge's world in the first workflow that has a finish whose output it judges; undefined when none does. */
export async function seedWorldOf(
  built: BuiltApplication,
  judge: Class<object>,
  env: NodeJS.ProcessEnv,
): Promise<SeedWorld | undefined> {
  const { meta } = checkedJudgeOf("eval seed-judge", judge);
  const judged = judgedShapeOf(meta.output).classes;
  for (const workflow of built.workflows) {
    const nodes = [...workflow.deps.graph.nodes.values()];
    const finish = judgedFinishOf(nodes, judged);
    if (finish === undefined) continue;
    const start = startOf(nodes);
    const loader = criterionLoaderOf(built.assembled, workflow.deps.config.name, env)();
    const criterion = await loadedCriterionOf(meta, loader);
    return {
      deps: workflow.deps,
      world: {
        judge: meta.name,
        criterion: criterion?.prompt ?? "",
        finish: finish.node.id,
        start: start.id,
        outputSchema: jsonSchemaOf(finish.output),
        ...(start.input === undefined ? {} : { inputSchema: jsonSchemaOf(start.input) }),
        isOutputValid: isValidFor(finish.output),
      },
    };
  }
  return undefined;
}

/** The generator: its text-asking function, what it has cost, and the model it is. */
export interface SeedGenerator {
  readonly model: string;
  readonly generate: (prompt: string) => Promise<string>;
  readonly spentUsd: () => number;
  /** `[judge.same-model-family]` when the generator is of the judge's own vendor; none otherwise. */
  readonly warning: string | undefined;
}

/** The name of the judge's own provider, when it names one. */
const providerNameOf = (judge: JudgeModelUse): string | undefined =>
  judge.modelProvider === undefined ? undefined : modelProviderOf(judge.modelProvider).name;

/**
 * The generator model of a seed run (decision 96): `--model` / `--provider` when given, else the judge's own
 * model and provider with the warning `[judge.same-model-family]` — a project with one API key is never
 * blocked on Day 0, and every draft still needs a person's review and signature.
 */
export function seedGeneratorOf(
  deps: JudgeBindingDeps,
  judge: JudgeModelUse,
  choice: { readonly model?: string | undefined; readonly provider?: string | undefined },
): SeedGenerator {
  if (isCodeJudge(judge)) throw new Error(`${judge.name}: a code judge has no fixtures to seed`);
  const { gateway } = deps.evaluation;
  if (gateway === undefined) throw new Error(`${judge.name}: the application has no models`);
  const model = choice.model ?? judge.model ?? DEFAULT_MODEL_ALIAS;
  const provider = choice.provider ?? providerNameOf(judge);
  const binding = judgeBindingOf(
    `${judge.name}-seed`,
    { model, ...(provider === undefined ? {} : { modelProvider: provider }) },
    deps.config,
    gateway,
    deps.evaluation.pricing ?? asDeclared,
  );
  const spent: UsageRecord[] = [];
  const modelCalls = meteredModel({ name: `${judge.name}-seed`, binding }, spent);
  return {
    model,
    generate: (prompt) => modelCalls.invoke(prompt),
    spentUsd: () => totalCost(spent),
    warning: familyWarningOf(judge, model),
  };
}

/** The same-family warning, when the generator is of the judge's own vendor. */
function familyWarningOf(judge: JudgeModelUse, model: string): string | undefined {
  const family = judge.model === undefined ? undefined : modelFamilyOf(judge.model);
  return family !== undefined && family === modelFamilyOf(model)
    ? `[judge.same-model-family] the drafts of ${judge.name} are written by ${model}, of the family of the judge's own model ${judge.model ?? ""} — name --model of another vendor to get fixtures it did not write for itself`
    : undefined;
}
