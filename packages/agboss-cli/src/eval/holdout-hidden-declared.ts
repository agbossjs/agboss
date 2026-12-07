import type { Class } from "@agboss/core";
import {
  checkEvalSuite,
  fallbackClassesOf,
  HoldoutRefusal,
  HoldoutUnavailableError,
  loadEvalSuites,
  modelJudgesOf,
  modelProviderOf,
  processVariableOf,
  referencesOf,
  requireApplication,
  resolvedModelUsesOf,
  type AssembledApplication,
} from "@agboss/core/internal";
import { assembleApplication, loadCliApplication } from "../cli/cli-application.js";
import { loadOptions, textOption, type CommandContext } from "../cli/context.js";

/**
 * The variables the child of the hidden evaluation (#1468, decision 127) may take from the parent, besides the fixed
 * infrastructure ones: exactly those the model providers the suite calls DECLARE — a driver's key, base URL and headers
 * (`secret("ACME_TOKEN")`, `env("ACME_URL")`), a transport provider's `defineEnv` deps — whatever their names. They are read in the
 * parent from the application's static assembly (what the profile resolves, no secret read and no model called: the assembly
 * `eval surfaces` and the target's identity are made from), so a provider outside a fixed list gets its key, and a secret nothing
 * declares never reaches the child.
 */

/** The suite as the assembly checks it: the part of it the providers are read from. */
type SuiteMeta = Parameters<typeof modelJudgesOf>[0];

/**
 * The provider classes the suite calls: the ones every model use of the application resolves to (an agent, a router, a judge of
 * the workflows, down to the guardrails and the rerankers), and each model judge of the suite — its own provider, else the
 * suite's, else the application's. A provider the application lists and nothing uses is none of them.
 */
function calledProvidersOf(assembled: AssembledApplication, meta: SuiteMeta): readonly Class[] {
  const named = new Map(
    assembled.workflows
      .flatMap((workflow) => workflow.modelProviders)
      .map((provider) => [modelProviderOf(provider).name, provider]),
  );
  const used = assembled.workflows.flatMap((workflow) =>
    resolvedModelUsesOf(workflow).map((use) => named.get(use.provider)),
  );
  const { modelProvider } = requireApplication(assembled.application, "holdout").options;
  const judges = modelJudgesOf(meta).map(
    (judge) => judge.meta.modelProvider ?? meta.modelProvider ?? modelProvider,
  );
  return [...used, ...judges].filter((provider): provider is Class => provider !== undefined);
}

/** The names of the variables the model providers a suite calls, and the ones their calls fall back to, declare: each once. */
export function declaredNamesOf(
  assembled: AssembledApplication,
  meta: SuiteMeta,
): readonly string[] {
  const called = calledProvidersOf(assembled, meta);
  const owners = new Set(
    [...called, ...fallbackClassesOf(called)].map((provider) => provider.name),
  );
  return [
    ...new Set(
      referencesOf(assembled)
        .filter((found) => owners.has(found.owner))
        .map((found) => processVariableOf(found.path, found.reference).variable),
    ),
  ];
}

/**
 * The variables the suite `suite` declares for its model providers: the application loaded as the stage loaded it, never its
 * project `.env`, then assembled with no secret. A suite the application has not, or an assembly that fails, is no answer: the
 * hidden run is refused.
 */
export async function declaredEnvOf(
  context: CommandContext,
  suite: string,
): Promise<readonly string[]> {
  const loaded = await loadCliApplication(context, { projectEnv: false });
  const found = (await loadEvalSuites(loaded.application, loadOptions(context))).find(
    (one) => one.name === suite,
  );
  if (found === undefined) throw new HoldoutUnavailableError({ reason: HoldoutRefusal.RunFailed });
  const meta = checkEvalSuite(loaded.application, found.suite);
  const assembled = await assembleApplication(
    context,
    loaded,
    textOption(context.values, "profile"),
    { withoutSecrets: true },
  );
  return declaredNamesOf(assembled, meta);
}
