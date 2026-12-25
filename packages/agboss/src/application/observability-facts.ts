import { byName as inOrder } from "../core/order.js";
import { applicationModelUsesOf } from "../models/resolution.js";
import { judgeModelOf } from "../eval/judge-model.js";
import { fallbackHopsOf } from "../models/fallback-chain.js";
import { modelProviderOf, type ModelProviderType } from "../models/model-provider.decorator.js";
import { channelNameOf } from "../channels/channel-name.js";
import { isCodeJudge } from "../components/judge-decorators.js";
import { componentOf } from "../components/metadata.js";
import { declarationOf } from "../flow/decorators/declaration.js";
import { ComponentKind } from "../flow/runtime/records.js";
import { startsOfApplication } from "./application-starts.js";
import type { AssembledApplication } from "./assemble.js";
import { softLimitsOver } from "./soft-limits.js";
import { createdClassesOf, type Class } from "../components/injection.js";

/**
 * What an application declares that its operational artifacts and its provider metrics are made of
 * (#1612): the workflows with their starts and soft limits, the model providers with the policies they
 * carry, the models — primary and fallback —, the knowledge bases with their rerankers and the channels.
 * Names the code owns, read from the assembly — sorted, so what is generated from it is deterministic.
 */
export interface ObservabilityFacts {
  readonly applicationName: string;
  readonly applicationVersion: string;
  readonly workflows: readonly {
    readonly name: string;
    readonly starts: readonly string[];
    readonly hasSoftLimits: boolean;
  }[];
  readonly providers: readonly {
    readonly name: string;
    readonly hasCircuitBreaker: boolean;
    readonly hasRateLimit: boolean;
  }[];
  readonly models: readonly string[];
  readonly rags: readonly { readonly name: string; readonly reranker?: string }[];
  readonly channels: readonly string[];
  /** The names of its schedules (#1615). */
  readonly schedules: readonly string[];
}

const byName = <TNamed extends { readonly name: string }>(items: readonly TNamed[]): TNamed[] =>
  [...items].sort((a, b) => inOrder(a.name, b.name));

const unique = (names: readonly string[]): string[] => [...new Set(names)].sort();

/** The model providers of the application: its first workflow's (every workflow has the same list). */
export function providerClassesOf(
  assembled: Pick<AssembledApplication, "workflows">,
): readonly ModelProviderType[] {
  return assembled.workflows[0]?.modelProviders ?? [];
}

/** The knowledge bases: each `@Rag`'s name and its reranker's, by the decorators. */
function ragsOf(assembled: AssembledApplication): ObservabilityFacts["rags"] {
  const classes = new Set<Class>(
    assembled.workflows.flatMap((workflow) => workflow.ragClasses ?? []),
  );
  return byName(
    [...classes].flatMap((cls) => {
      const rag = componentOf(cls);
      if (rag?.kind !== "rag") return [];
      const reranker = rag.meta.reranker === undefined ? undefined : componentOf(rag.meta.reranker);
      return [
        {
          name: rag.meta.name,
          ...(reranker?.kind === "reranker" ? { reranker: reranker.meta.name } : {}),
        },
      ];
    }),
  );
}

/** Every `@Channel` name the application lists. */
function channelsOf(assembled: AssembledApplication): readonly string[] {
  const listed = createdClassesOf([
    ...assembled.providers,
    ...assembled.modules.flatMap((module) => module.providers),
  ]);
  return unique(listed.flatMap((cls) => channelNameOf(cls) ?? []));
}

/** The models of the judges that score kept runs (#1664): a workflow's own components do not name them. */
function liveJudgeModelsOf({ reflection, workflows }: AssembledApplication): readonly string[] {
  return (reflection?.scoring?.judges ?? []).flatMap(({ workflow, judge }) => {
    const component = componentOf(judge);
    if (component?.kind !== "judge" || isCodeJudge(component.meta)) return [];
    const home = workflows.find((one) => one.graph.type === workflow);
    const { meta } = component;
    const profiled = home?.config.judges?.[meta.name];
    const levels = home?.judgeLevels;
    return [judgeModelOf(meta, { profiled, suiteProvider: undefined, levels }).model];
  });
}

/** The primary models of the application's uses, and those their providers' fallback chains map them to. */
function modelsOf(assembled: AssembledApplication): readonly string[] {
  const primary = [
    ...applicationModelUsesOf(assembled.workflows).map((use) => use.model),
    ...liveJudgeModelsOf(assembled),
  ];
  const hops = providerClassesOf(assembled).flatMap((cls) =>
    primary.flatMap((model) => fallbackHopsOf(cls, model).map((hop) => hop.model)),
  );
  return unique([...primary, ...hops]);
}

/** The application's declared facts (#1612). */
export function observabilityFactsOf(assembled: AssembledApplication): ObservabilityFacts {
  const starts = startsOfApplication(assembled.application);
  return {
    applicationName: assembled.name,
    applicationVersion: assembled.version,
    workflows: byName(
      assembled.workflows.map((workflow) => {
        const declaration = declarationOf(workflow.graph.type);
        const own =
          declaration?.kind === ComponentKind.Workflow ? declaration.options.softLimits : undefined;
        return {
          name: workflow.config.name,
          starts: unique(
            starts
              .filter((start) => start.workflow === workflow.config.name)
              .map((start) => start.name),
          ),
          hasSoftLimits: softLimitsOver(assembled.softLimits, own) !== undefined,
        };
      }),
    ),
    providers: byName(
      providerClassesOf(assembled).map((cls) => {
        const options = modelProviderOf(cls);
        return {
          name: options.name,
          hasCircuitBreaker: options.circuitBreakerPolicy !== undefined,
          hasRateLimit: options.rateLimitPolicy !== undefined,
        };
      }),
    ),
    models: modelsOf(assembled),
    rags: ragsOf(assembled),
    channels: channelsOf(assembled),
    schedules: unique(
      assembled.schedules.flatMap(
        (cls) => assembled.componentOptions.scheduleMetaOf(cls)?.name ?? [],
      ),
    ),
  };
}
