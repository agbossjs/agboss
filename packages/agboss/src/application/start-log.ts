import { BaseCheckpointSaver } from "../langchain-adapter/checkpoints.js";
import { budgetOf, BudgetScope } from "../budgets/budget.js";
import type { Class, Provider } from "../components/injection.js";
import { channelUsesOf } from "../channels/discovery.js";
import { worstCaseLine } from "../flow/analyse/worst-case.js";
import type { ApplicationContext } from "../flow/context/application-context.js";
import { CostLedgerRepository } from "../infrastructure/cost-ledger.repository.js";
import { leaseCheckReasonOf } from "../infrastructure/store-descriptor.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import { ExecutionHistoryRepository } from "../infrastructure/execution-history.repository.js";
import { ChildExecutionQueueRepository } from "../infrastructure/child-execution-queue.repository.js";
import { launchesQueued } from "../flow/analyse/child-placements.js";
import type { AssembledWorkflow } from "../workflow.js";
import { piiChainTexts } from "../describe/pii-policies.js";
import { implementationsOf, isInMemory, notAtomicStoresOf } from "./implementations.js";
import { recordsWithoutBackend } from "./store-descriptor-rule.js";
import { inlineFilesWarningOf } from "../a2a/a2a-file-store-rule.js";
import { a2aCardWarningsOf } from "../a2a/a2a-card-warnings.js";
import type { ProviderModule } from "../components/container/registrations.js";
import type { ComponentOptions } from "../components/component-options.js";
import { historyNotKeptWarnings } from "./history-ttl.js";
import { unboundedStorageWarnings, type RunTtlDefaults } from "./run-ttl.js";
import { AskLevel } from "./hold-policy-ask.js";
import type { ExecutionStreamRetention } from "./retention-stream.js";
import { inMemoryQueueWarningsOf } from "./in-memory-queue-warnings.js";
import type { ApplicationDeployment } from "./deployment.js";
import { SHORTEST_SECRET } from "../models/echoed-secrets.js";
import type { Secret } from "../environments/secret.js";
import type { AssembledApplication } from "./assemble.js";
import { shortSecretsOf } from "./short-secrets.js";
import { coldStartGraceWarnings } from "./schedule-warnings.js";

/**
 * What an application instance logs at start, once (#261): only what the decorators say — no
 * project code is called, so no budget amount (`maxSpend()` runs only inside an execution) and
 * nothing per tenant. Two kinds of lines: what started, and the worst case of one call of each
 * start in counts; then the startup warnings. Tests (`testWith`) log none of it.
 */

/** A warning about how the application is assembled: errors under `language: { warnings: error }`. */
export interface AssemblyWarning {
  readonly code: string;
  readonly message: string;
}

/** What the warnings are read from: the application's providers, budgets and workflows. */
export interface WarningSources {
  readonly providers: readonly Provider[];
  readonly budgets: readonly Provider[];
  readonly workflows: readonly AssembledWorkflow[];
  /** `@Application({ retention: { executionRecords } })` (#401): root executions are kept when it is set. */
  readonly executionRecordRetention?: number | undefined;
  /** `retention.executionStream` (#1613): the streams are recorded when it is set. */
  readonly executionStreamRetention?: ExecutionStreamRetention | undefined;
  /** The application's name and exposes (#859): where its A2A files ride. */
  readonly name?: string;
  readonly endpoints?: readonly Class[];
  /** The options of the components under the selected profiles (#1318c). */
  readonly componentOptions: ComponentOptions;
  /** `retention.runTtl` (#1661): what a workflow's `runTtl` falls back on. */
  readonly runTtl?: RunTtlDefaults["runTtl"];
  /** The application's own and its workflows' providers (#812: where an `@A2AAgent` is listed). */
  readonly modules?: readonly ProviderModule[];
  /** Its schedules, and whether it scales to zero (#1615): a slot may wait for a cold start. */
  readonly schedules?: readonly Class[];
  readonly deployment?: ApplicationDeployment;
}

const IN_MEMORY_LEDGER: AssemblyWarning = {
  code: "application.in-memory-cost-ledger",
  message:
    "in-memory cost ledger: each application instance counts budgets on its own and the counters reset on restart",
};

/**
 * `[application.in-memory-pauses]` naming the stores that are in memory (#644): the pause records,
 * the checkpoints, or both — the one a project left out is the one to list.
 */
function inMemoryPauses(records: boolean, checkpoints: boolean): AssemblyWarning {
  const stores = [
    ...(records ? ["the pause records (PausedExecutionRepository)"] : []),
    ...(checkpoints ? ["the checkpoints (BaseCheckpointSaver)"] : []),
  ];
  return {
    code: "application.in-memory-pauses",
    message: `in-memory pauses: ${stores.join(" and ")} are kept in memory — another application instance cannot resume a pause and it is lost on restart — name a durable @DatabaseStorage in @Application({ storage })`,
  };
}

const IN_MEMORY_EXECUTION_HISTORY: AssemblyWarning = {
  code: "application.in-memory-execution-history",
  message:
    "in-memory execution history: retention.executionRecords keeps each instance's executions in its own memory — another instance and agboss executions export do not see them, and they are lost on restart",
};

const IN_MEMORY_CHILD_QUEUE: AssemblyWarning = {
  code: "application.in-memory-child-queue",
  message:
    "in-memory child queue: children of a workflow with a placement other than CurrentProcess run only on the instance that launched them — name a durable @DatabaseStorage in @Application({ storage }) (or list your own ChildExecutionQueueRepository) so another instance claims them",
};

/** A listed fencing store that opts out of the atomic lease check (#526): what it gives up, and where to read why (#543). */
const notAtomic = (store: Class): AssemblyWarning => ({
  code: "application.lease-check-not-atomic",
  message: `${store.name} declares LeaseCheck.WithoutDoubleChargeProtection: it checks the lease outside its write's transaction, so a holder whose lease was taken over can still write — no protection against a double charge or a second owner's write; it passes no fencing case of storeConformance and must never back payments; P2 and P3 do not hold on it. Its reason: ${leaseCheckReasonOf(store) ?? "(none)"} (Wiki → Your-own-store#an-opted-out-store-and-storeconformance-543)`,
});

/** Whether a tenant or an application budget is listed (counted across executions). */
const hasPeriodBudget = (budgets: readonly Provider[]): boolean =>
  budgets.some((budget) => {
    const scope = typeof budget === "function" ? budgetOf(budget)?.scope : undefined;
    return scope === BudgetScope.Tenant || scope === BudgetScope.Application;
  });

/** Whether an execution may pause: a workflow with a channel (an approval) pauses at it. */
const canPause = (workflows: readonly AssembledWorkflow[]): boolean =>
  workflows.some((workflow) => channelUsesOf([workflow.graph.type]).length > 0);

/** Whether a workflow launches a child on any instance (#333 PR 2). */
const launchesAnywhere = (workflows: readonly AssembledWorkflow[]): boolean =>
  workflows.some((workflow) => launchesQueued(workflow.graph.nodes.values()));

/** `[a2a.inline-files-without-store]` (#859), when its A2A files ride inline above 64 KB. */
function inlineFilesOf(sources: WarningSources): AssemblyWarning[] {
  const message = inlineFilesWarningOf({
    name: sources.name ?? "the application",
    providers: sources.providers,
    endpoints: sources.endpoints ?? [],
    workflows: sources.workflows.map((workflow) => workflow.graph.type),
    options: sources.componentOptions,
  });
  return message === undefined ? [] : [{ code: "a2a.inline-files-without-store", message }];
}

/**
 * The assembly warnings (#261): tenant or application budgets on an in-memory ledger; possible
 * pauses with in-memory paused executions or checkpoints; children on any instance on an in-memory
 * queue (#333 PR 2); PII tokens on a key of the instance (#120); a fencing store that opts out of
 * the atomic lease check (#526); a records store that names no backend (#1614).
 */
export function assemblyWarningsOf(sources: WarningSources): readonly AssemblyWarning[] {
  const choices = implementationsOf(sources.providers);
  const inMemory = (contract: Class): boolean => isInMemory(choices, contract);
  const found: readonly (readonly [boolean, AssemblyWarning])[] = [
    [hasPeriodBudget(sources.budgets) && inMemory(CostLedgerRepository), IN_MEMORY_LEDGER],
    [
      canPause(sources.workflows) &&
        (inMemory(PausedExecutionRepository) || inMemory(BaseCheckpointSaver)),
      inMemoryPauses(inMemory(PausedExecutionRepository), inMemory(BaseCheckpointSaver)),
    ],
    [
      sources.executionRecordRetention !== undefined && inMemory(ExecutionHistoryRepository),
      IN_MEMORY_EXECUTION_HISTORY,
    ],
    [
      launchesAnywhere(sources.workflows) && inMemory(ChildExecutionQueueRepository),
      IN_MEMORY_CHILD_QUEUE,
    ],
  ];
  return [
    ...found.flatMap(([applies, warning]) => (applies ? [warning] : [])),
    ...inMemoryQueueWarningsOf(choices, sources.executionStreamRetention !== undefined),
    ...notAtomicStoresOf(sources.providers).map(notAtomic),
    ...recordsWithoutBackend(sources.providers).map((message) => ({
      code: "application.records-backend-undeclared",
      message,
    })),
    ...inlineFilesOf(sources),
    ...a2aCardWarningsOf(sources),
    ...unboundedStorageWarnings(sources.workflows, sources),
    ...historyNotKeptWarnings(sources),
    ...askChannelIgnoredWarnings(sources.workflows),
    ...coldStartGraceWarnings(sources),
  ];
}

/**
 * `[ask.channel-ignored]` (#1571, Q2): a level of `holdPolicy["required-input-missing"].ask` that names a `channel`
 * beside `enabled: false` — off wins at that level, so the channel is never asked. Once per level and workflow.
 */
export function askChannelIgnoredWarnings(
  workflows: readonly AssembledWorkflow[],
): readonly AssemblyWarning[] {
  const messages = workflows.flatMap((workflow) =>
    (workflow.askMissingInput?.channelIgnoredAt ?? []).map((level) =>
      level === AskLevel.Application
        ? `the application's holdPolicy["required-input-missing"].ask names a channel and enabled: false — off wins, the channel is ignored (drop one of them)`
        : `${workflow.config.name}: holdPolicy["required-input-missing"].ask names a channel and enabled: false — off wins, the channel is ignored (drop one of them)`,
    ),
  );
  return [...new Set(messages)].map((message) => ({ code: "ask.channel-ignored", message }));
}

/**
 * `[environment.short-secret-unscrubbed]` (#1843): a secret shorter than `SHORTEST_SECRET` cannot be scrubbed from echoed
 * provider responses. Names the field and variable, never the value.
 */
export const shortSecretWarningsOf = (
  assembled: AssembledApplication,
  processEnv: NodeJS.ProcessEnv,
  resolved?: ReadonlyMap<unknown, Secret>,
): readonly AssemblyWarning[] =>
  shortSecretsOf(assembled, processEnv, resolved).map((found) => ({
    code: "environment.short-secret-unscrubbed",
    message: `${found.field} (${found.variable}) is shorter than ${String(SHORTEST_SECRET)} characters and will not be scrubbed from echoed provider responses`,
  }));

/** `[application.in-memory-pauses] in-memory pauses: …` — a warning as `app.warnings` lists it. */
export const warningText = (warning: AssemblyWarning): string =>
  `[${warning.code}] ${warning.message}`;

/** `Started job-scout-application 1.0.0 — profiles base+prod, host scout-7f3a, process 41237`. */
export function startedLine(application: ApplicationContext): string {
  const { name, version, profiles, host } = application;
  const where = [
    ...(profiles.length === 0 ? [] : [`profiles ${profiles.join("+")}`]),
    ...(host.hostname === "" ? [] : [`host ${host.hostname}`]),
    `process ${String(host.pid)}`,
  ];
  return `Started ${name} ${version} — ${where.join(", ")}`;
}

/** The assembly warnings, short-secret warnings, then each workflow's own (#1843). */
export const startupWarningsOf = (
  assembled: AssembledApplication,
  workflowWarnings: readonly string[],
  processEnv: NodeJS.ProcessEnv,
  resolvedSecrets?: ReadonlyMap<unknown, Secret>,
): readonly string[] => [
  ...assemblyWarningsOf(assembled).map(warningText),
  ...shortSecretWarningsOf(assembled, processEnv, resolvedSecrets).map(warningText),
  ...workflowWarnings,
];

/** The start log of an instance: what started, each start's worst case, then each warning. */
export function logStart(
  log: FrameworkLog,
  application: ApplicationContext,
  workflows: readonly AssembledWorkflow[],
  warnings: readonly string[],
): void {
  log.info("app.started", startedLine(application));
  for (const workflow of workflows) {
    for (const worst of workflow.graph.analysis.worstCases) {
      log.info("app.worst-case", worstCaseLine(worst));
    }
  }
  // the PII policies a child inherits on each way into it, and every exclusion (#1150)
  for (const workflow of workflows)
    for (const text of piiChainTexts(workflow)) log.info("app.pii-policies", text);
  for (const warning of warnings) log.warn("app.warning", warning);
}
