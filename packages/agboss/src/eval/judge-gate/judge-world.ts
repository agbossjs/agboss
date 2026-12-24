import { requireApplication } from "../../application/application.js";
import { startsOfApplication } from "../../application/application-starts.js";
import type { AssembledApplication } from "../../application/assemble.js";
import { checkedJudgeOf, loadedCriterionOf } from "../../components/judge-parts.js";
import { isCodeJudge, type JudgeRecord } from "../../components/judge-decorators.js";
import type { Class } from "../../components/injection.js";
import { moduleOf } from "../../components/module.js";
import { PromptLoader } from "../../components/prompt-render.js";
import { resolveSettings } from "../../llm/registry.js";
import { hopIdentitiesOf } from "../../models/fallback-chain.js";
import { DEFAULT_MODEL_ALIAS, modelNamedBy } from "../../models/model-cascade.js";
import { modelProviderOf } from "../../models/model-provider.decorator.js";
import { modelIdentityDigest } from "../../trust/digests.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import type { JudgeWorld } from "../surface/context.js";

/**
 * A judge as the workflow and the profile it is judged in resolve it (#871, #1466 decision 74): the
 * criterion rendered with the workflow's `promptVariables` over the application's (the bytes the model
 * reads), and the model identity the profile resolves — provider, model, the provider's `modelSnapshot`,
 * the generation parameters and the fallback chain (never an endpoint). What a signature covers is what
 * runs, not the template and the declaration.
 */

/** The generation parameters the config resolves for a judge's model: everything but the model's name. */
function parametersOf(
  model: string,
  workflow: AssembledApplication["workflows"][number] | undefined,
): Readonly<Record<string, unknown>> {
  const defaults = (workflow?.config.defaults.models ?? {}) as Parameters<
    typeof resolveSettings
  >[1];
  return Object.fromEntries(
    Object.entries(resolveSettings({ model }, defaults)).filter(([key]) => key !== "model"),
  );
}

/** The model a judge declares, as `provider` names it. */
const declaredModelOf = (meta: JudgeRecord, provider: Class | undefined): string =>
  (provider === undefined ? meta.model : modelNamedBy(modelProviderOf(provider), meta.model)) ??
  DEFAULT_MODEL_ALIAS;

/**
 * The model identity of a model judge as its run binds it (`bindingOf`): the model and provider the profile resolves
 * for a judge of the workflow, else the judge's own provider, the suite's or the application's and the name that
 * provider gives its model — with the provider's fallback chain.
 */
function modelIdentityOf(
  meta: JudgeRecord,
  provider: Class | undefined,
  workflow: AssembledApplication["workflows"][number] | undefined,
): string {
  const profiled = workflow?.config.judges?.[meta.name];
  const cls =
    workflow?.modelProviders.find((one) => modelProviderOf(one).name === profiled?.modelProvider) ??
    provider;
  const model = profiled?.model ?? declaredModelOf(meta, cls);
  const snapshot = profiled?.modelSnapshot;
  return modelIdentityDigest({
    ...(cls === undefined
      ? { provider: "default" }
      : { provider: modelProviderOf(cls).name, fallbackChain: hopIdentitiesOf(cls, model) }),
    model,
    ...(snapshot === undefined ? {} : { modelSnapshot: snapshot }),
    generationParameters: parametersOf(model, workflow),
  });
}

/**
 * The worlds of the judges a suite names, by class. A suite of a workflow's start is judged in that
 * workflow; a suite of one node has no workflow, so its judges are rendered with the application's
 * variables alone and the model identity falls back to the declaration.
 */
export async function judgeWorldsOf(
  assembled: AssembledApplication,
  meta: EvalSuiteMeta,
  env: NodeJS.ProcessEnv,
): Promise<ReadonlyMap<Class, JudgeWorld>> {
  const { application } = assembled;
  const appOptions = requireApplication(application, "judgeWorldsOf").options;
  const start = startsOfApplication(application).find((one) => one.component === meta.start);
  const workflow = assembled.workflows.find((one) => one.config.name === start?.workflow);
  const workflowClass = workflow?.graph.type;
  const loader = (): PromptLoader =>
    PromptLoader.of(
      workflowClass === undefined ? {} : moduleOf(workflowClass),
      { promptVariables: appOptions.promptVariables },
      env,
    );
  const judges = new Set<Class>([...meta.judges, ...meta.cases.flatMap((one) => one.judges ?? [])]);
  const worlds = new Map<Class, JudgeWorld>();
  for (const cls of judges) {
    const { meta: record } = checkedJudgeOf("judge world", cls);
    const criterion = await loadedCriterionOf(record, loader());
    const provider = record.modelProvider ?? meta.modelProvider ?? appOptions.modelProvider;
    worlds.set(cls, {
      ...(criterion === undefined ? {} : { renderedPrompt: criterion.prompt }),
      ...(isCodeJudge(record) && record.model === undefined
        ? {}
        : { modelIdentityDigest: modelIdentityOf(record, provider, workflow) }),
    });
  }
  return worlds;
}

/**
 * A factory of the loader a suite's judges are rendered with: the workflow `workflowName`'s
 * `promptVariables` over the application's, read against `env` — the criterion the surface hashed is the
 * criterion the model reads. A loader keeps its problems, so each criterion gets a fresh one.
 */
export function criterionLoaderOf(
  assembled: AssembledApplication,
  workflowName: string,
  env: NodeJS.ProcessEnv,
): () => PromptLoader {
  const workflow = assembled.workflows.find((one) => one.config.name === workflowName);
  const { promptVariables } = requireApplication(
    assembled.application,
    "criterionLoaderOf",
  ).options;
  return () =>
    PromptLoader.of(
      workflow === undefined ? {} : moduleOf(workflow.graph.type),
      { promptVariables },
      env,
    );
}
