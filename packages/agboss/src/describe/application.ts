import {
  attachedBudgetsOf,
  budgetsOfApplication,
  executionBudgetFor,
} from "../budgets/budget-rules.js";
import type { AssembledApplication } from "../application/assemble.js";
import {
  implementationLine,
  implementationsOf,
  ImplementationReason,
  type ImplementationChoice,
} from "../application/implementations.js";
import {
  storageLinesOf,
  storageProvidersOf,
  type DescribedStorage,
} from "../storage/storage-assembly.js";
import { assemblyWarningsOf, warningText, type AssemblyWarning } from "../application/start-log.js";
import { budgetOf, BudgetScope, type BudgetMeta } from "../budgets/budget.js";
import type { Class } from "../components/injection.js";
import { tokenName } from "../components/injection.js";
import { allowanceLines, describedAllowancesOf, type DescribedAllowance } from "./allowances.js";
import { dataMapLines, describedDataMapsOf, type DescribedDataMap } from "./data-map.js";
import { modelProvidersOfApplication, type DescribedModelProvider } from "./model-providers.js";
import { describedSchedulesOf, type DescribedSchedule } from "./schedules.js";
import { listenersOf, channelListenerOf } from "../pause/channel-listener.js";

/**
 * What `agboss describe` says about an application as a whole (#261, #268 AC4): its infrastructure —
 * each contract's implementation and why — its model providers and why, its budgets by scope (with
 * their periods) and the execution budget that covers each workflow, its observers and its assembly
 * warnings. Read from the decorators only: no budget amount (`maxSpend()` runs only inside an
 * execution).
 */

/** One listed budget: its name, scope, period, and the workflow of an execution budget. */
export interface DescribedBudget {
  readonly name: string;
  readonly scope: BudgetScope;
  readonly period?: string;
  /** The workflow's name, for its own execution budget; absent for the default one. */
  readonly workflow?: string;
  /** What the budget is for (`@Budget({ description })`). */
  readonly description?: string;
}

/** The execution budget that caps one workflow, and whether it is the workflow's own. */
export interface DescribedExecutionBudget {
  /** The workflow it caps. */
  readonly workflow: string;
  /** The budget's name; absent when no execution budget covers it (assembly rejects that). */
  readonly name?: string;
  readonly isOwn: boolean;
}

/** One listed `@ChannelListener`: its name, and whether it is trusted with the ids of channel pauses. */
export interface DescribedPauseListener {
  readonly name: string;
  readonly includePauseIds: boolean;
}

/** An application, as `describe` shows it. */
export interface ApplicationFacts {
  readonly name: string;
  readonly version: string;
  /** Every workflow it runs: the listed ones, then the children they launch. */
  readonly workflows: readonly string[];
  readonly implementations: readonly ImplementationChoice[];
  /** What each store keeps of a person (#1470): its collections, how erasure treats them, the keys they carry. */
  readonly dataMap: readonly DescribedDataMap[];
  /** What any component of the application allowed (#1460, Decision 90): `@AllowAmbientEffects` and `@AllowInProcessState`, each with its reason. */
  readonly allowances: readonly DescribedAllowance[];
  /** `@Application({ storage })` (#1321): each storage component with its driver; absent = none declared. */
  readonly storage?: readonly DescribedStorage[];
  readonly modelProviders: readonly DescribedModelProvider[];
  readonly budgets: readonly DescribedBudget[];
  readonly executionBudgets: readonly DescribedExecutionBudget[];
  readonly observers: readonly string[];
  /** Its `@ChannelListener`s (#940): each pause of the application is told to every one. */
  readonly pauseListeners: readonly DescribedPauseListener[];
  /** Its `@Schedule`s as the profiles leave them (#1615), in the order listed; absent = none. */
  readonly schedules?: readonly DescribedSchedule[];
  readonly warnings: readonly string[];
  /** `@Application({ maxConcurrentSteps })` (#332): the instance's cap on steps; absent = none. */
  readonly maxConcurrentSteps?: number;
}

const describedBudget = (
  meta: BudgetMeta,
  nameOf: (workflow: Class) => string,
): DescribedBudget => ({
  name: meta.name,
  scope: meta.scope,
  ...(meta.period === undefined ? {} : { period: meta.period }),
  ...(meta.workflow === undefined ? {} : { workflow: nameOf(meta.workflow) }),
  ...(meta.description === undefined ? {} : { description: meta.description }),
});

/** The workflow's own execution budget (attached or `workflow: X`), else the default (no `workflow`). */
function executionBudgetOf(
  budgets: readonly BudgetMeta[],
  workflow: Class,
  name: string,
  attachedByAny: readonly Class[],
  budgetOverlays: AssembledApplication["budgetOverlays"],
): DescribedExecutionBudget {
  const found = executionBudgetFor(budgets, workflow, attachedByAny, budgetOverlays);
  return found === undefined
    ? { workflow: name, isOwn: false }
    : { workflow: name, name: found.meta.name, isOwn: found.isOwn };
}

/**
 * The assembly warnings of an application (`agboss check`, errors under `language: { warnings: error }`): its budgets on
 * an in-memory ledger, its pauses in memory.
 */
export const applicationWarningsOf = (
  assembled: AssembledApplication,
): readonly AssemblyWarning[] => assemblyWarningsOf(assembled);

const pauseListenersOf = (assembled: AssembledApplication): readonly DescribedPauseListener[] =>
  listenersOf(assembled.providers).flatMap((cls) => {
    const meta = channelListenerOf(cls);
    return meta === undefined ? [] : [{ name: meta.name, includePauseIds: meta.includePauseIds }];
  });

/** The application, described from its assembly. */
export function describedApplicationOf(assembled: AssembledApplication): ApplicationFacts {
  const names = new Map<Class, string>(
    assembled.workflows.map((workflow) => [workflow.graph.type, workflow.config.name]),
  );
  const nameOf = (workflow: Class): string => names.get(workflow) ?? workflow.name;
  const budgets = budgetsOfApplication({
    budgets: assembled.budgets,
    workflows: assembled.workflows.map((workflow) => workflow.graph.type),
    budgetOverlays: assembled.budgetOverlays,
  }).flatMap((budget) => budgetOf(budget) ?? []);
  const implementations = implementationsOf(
    assembled.providers,
    assembled.storage === undefined ? undefined : storageProvidersOf(assembled.storage).owned,
  );
  return {
    name: assembled.name,
    version: assembled.version,
    workflows: assembled.workflows.map((workflow) => workflow.config.name),
    implementations,
    dataMap: describedDataMapsOf(
      implementations,
      assembled.workflows.flatMap((workflow) => workflow.ragClasses ?? []),
    ),
    allowances: describedAllowancesOf(assembled),
    ...(assembled.storage === undefined ? {} : { storage: storageLinesOf(assembled.storage) }),
    modelProviders: modelProvidersOfApplication(assembled),
    budgets: budgets.map((meta) => describedBudget(meta, nameOf)),
    executionBudgets: assembled.workflows.map((workflow) =>
      executionBudgetOf(
        budgets,
        workflow.graph.type,
        workflow.config.name,
        attachedBudgetsOf({
          workflows: assembled.workflows.map((one) => one.graph.type),
          budgetOverlays: assembled.budgetOverlays,
        }),
        assembled.budgetOverlays,
      ),
    ),
    observers: assembled.observers.map(tokenName),
    pauseListeners: pauseListenersOf(assembled),
    ...(assembled.schedules.length === 0 ? {} : { schedules: describedSchedulesOf(assembled) }),
    warnings: applicationWarningsOf(assembled).map(warningText),
    ...(assembled.maxConcurrentSteps === undefined
      ? {}
      : { maxConcurrentSteps: assembled.maxConcurrentSteps }),
  };
}

/** `maxConcurrentSteps 32 (set) · …`, or that the instance has no cap (#332). */
const stepCapLine = (described: ApplicationFacts): string =>
  described.maxConcurrentSteps === undefined
    ? "maxConcurrentSteps none (not set) · no cap on this instance's steps"
    : `maxConcurrentSteps ${String(described.maxConcurrentSteps)} (set) · agent, router and action steps of this instance at work at once`;

const SCOPES: readonly BudgetScope[] = [
  BudgetScope.Application,
  BudgetScope.Tenant,
  BudgetScope.Execution,
];

/** `tenant-daily-budget (day)`, `screening-execution-budget (screening-workflow)`, `x (default)`. */
const budgetLabel = (budget: DescribedBudget): string =>
  `${budget.name} (${budget.period ?? budget.workflow ?? "default"})`;

/** `screening-workflow: x (its own) — applies when it is the root of app.execute; …`. */
function executionBudgetLine(budget: DescribedExecutionBudget): string {
  if (budget.name === undefined) return `  ${budget.workflow}: no execution budget`;
  const whose = budget.isOwn ? "its own" : "the default";
  return `  ${budget.workflow}: ${budget.name} (${whose}) — applies when it is the root of app.execute; nested, it spends from its root's`;
}

/** The budgets by scope, then the one that caps each workflow. */
function budgetLines(described: ApplicationFacts): string[] {
  const byScope = SCOPES.flatMap((scope) => {
    const listed = described.budgets.filter((budget) => budget.scope === scope);
    return listed.length === 0 ? [] : [`  ${scope}: ${listed.map(budgetLabel).join(", ")}`];
  });
  return ["budgets", ...byScope, ...described.executionBudgets.map(executionBudgetLine)];
}

/** `openrouter → OpenRouterProvider (listed in @Application providers)`. */
const modelProviderLine = (provider: DescribedModelProvider): string =>
  `  ${provider.name} → ${provider.className} (${
    provider.reason === ImplementationReason.Listed
      ? "listed in @Application providers"
      : "named by modelProvider"
  })${provider.isTransport ? ` · transport: ${provider.className}.complete()` : ""}${provider.driver === undefined ? "" : ` · ${provider.driver}`}`;

/** `pause listeners ledger-pause-listener (includePauseIds: sees the ids of channel pauses), …`. */
const pauseListenerLines = (described: ApplicationFacts): string[] =>
  described.pauseListeners.length === 0
    ? []
    : [
        `pause listeners ${described.pauseListeners
          .map(
            ({ name, includePauseIds }) =>
              `${name}${includePauseIds ? " (includePauseIds: sees the ids of channel pauses)" : ""}`,
          )
          .join(", ")}`,
      ];

/** The application's implementations, model providers, budgets, observers and warnings. */
export function applicationLines(described: ApplicationFacts): string[] {
  return [
    ...(described.storage === undefined
      ? []
      : [
          "storage",
          // `describes` already names the backend (`sqlite (AGBOSS_SQLITE_PATH)`)
          ...described.storage.map((line) => `  ${line.role}: ${line.name} → ${line.describes}`),
        ]),
    "implementations",
    ...described.implementations.map((choice) => `  ${implementationLine(choice)}`),
    ...dataMapLines(described.dataMap),
    ...allowanceLines(described.allowances),
    "model providers",
    ...described.modelProviders.map(modelProviderLine),
    ...budgetLines(described),
    `observers ${described.observers.join(", ") || "none"}`,
    ...pauseListenerLines(described),
    stepCapLine(described),
    ...described.warnings.map((warning) => `warning ${warning}`),
  ];
}
