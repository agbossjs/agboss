import type { Class, Provider } from "../components/injection.js";
import type { Milliseconds } from "../units/index.js";
import { MAX_TIMEOUT, timerProblemOf } from "../units/timer-limits.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import { ChildExecutionQueueRepository } from "../infrastructure/child-execution-queue.repository.js";
import { RootExecutionQueueRepository } from "../infrastructure/root-execution-queue.repository.js";
import { countsRowsAtWork } from "../infrastructure/tenant-fairness.js";
import { QueueBalancingStrategy } from "../models/policies/rate-limit-policy.js";
import type { ApplicationOptions } from "./application.js";

/**
 * `@Application({ queueFairness })` (#1616): how the workers of the cluster share what waits in the durable queues — the roots
 * `app.enqueue` and a `@Schedule` queue, and the `AnyWorker` children — between tenants, and how many of them one tenant may
 * have `Running` at once. Not a limit of the foreground `app.execute`, nor of the model calls (`TenantFairQueue`).
 */
export interface ApplicationQueueFairnessOptions {
  /**
   * Which waiting tenant a free slot goes to. Any but `Fifo` needs queues that claim fairly (`[application.fair-queue-required]`:
   * in memory and SQLite do). Default `QueueBalancingStrategy.TenantRoundRobin` when `@Application({
   * tenantContext })` is declared, else `QueueBalancingStrategy.Fifo` — the order of 0.1.3.
   */
  readonly balancing?: QueueBalancingStrategy;
  /**
   * How many queued roots and `AnyWorker` children one tenant may have `Running` at once over every instance of the cluster:
   * a whole number from 1 (`[limits.max-concurrent-per-tenant-invalid]`). A run that only waits for its children is not counted, nor
   * one whose worker died or whose tree is held; a paused run that was answered is, and is never held back. Unset → no cap.
   */
  readonly maxConcurrentPerTenant?: number;
  /**
   * The same on one instance: a whole number from 1, at most `executionLimits.maxConcurrentSteps` when that is set
   * (`[limits.max-concurrent-per-tenant-invalid]`). Unset → no cap.
   */
  readonly maxConcurrentPerTenantOnInstance?: number;
  /**
   * How soon an instance looks at the queues again while rows wait and `maxConcurrentPerTenant` is set: the end of a run in another
   * process frees a place that nobody tells this one of. A duration above 0, at most 24 hours (`[limits.max-concurrent-per-tenant-invalid]`);
   * above 30 seconds the sweep looks first. Default `seconds(5)`.
   */
  readonly lookAgainAfter?: Milliseconds;
}

/** What `@Application({ queueFairness })` and the profiles leave of the fairness, as the assembled application keeps it. */
export interface QueueFairness {
  readonly balancing: QueueBalancingStrategy;
  readonly maxConcurrentPerTenant?: number;
  readonly maxConcurrentPerTenantOnInstance?: number;
  readonly lookAgainAfter?: Milliseconds;
}

/** The balancing the application's declaration implies: round-robin between tenants when it has a tenant level, else arrival order. */
export const defaultBalancingOf = (
  options: Pick<ApplicationOptions, "tenantContext">,
): QueueBalancingStrategy =>
  options.tenantContext === undefined
    ? QueueBalancingStrategy.Fifo
    : QueueBalancingStrategy.TenantRoundRobin;

/** The fairness the application runs with: what it declares, over the defaults. */
export function queueFairnessOf(options: ApplicationOptions): QueueFairness {
  const declared = options.queueFairness;
  return {
    balancing: declared?.balancing ?? defaultBalancingOf(options),
    ...(declared?.maxConcurrentPerTenant === undefined
      ? {}
      : { maxConcurrentPerTenant: declared.maxConcurrentPerTenant }),
    ...(declared?.maxConcurrentPerTenantOnInstance === undefined
      ? {}
      : { maxConcurrentPerTenantOnInstance: declared.maxConcurrentPerTenantOnInstance }),
    ...(declared?.lookAgainAfter === undefined ? {} : { lookAgainAfter: declared.lookAgainAfter }),
  };
}

/** Whether the claims count what a tenant runs: only then do the runs mark their rows while they wait for their children. */
export const marksWaits = ({ balancing, maxConcurrentPerTenant }: QueueFairness): boolean =>
  countsRowsAtWork(balancing, maxConcurrentPerTenant);

const isWhole = (value: unknown): boolean => Number.isInteger(value) && Number(value) >= 1;

/** The problem of a declared cap that is no whole number from 1; none for one that is, or is not declared. */
const notWhole = (field: string, cap: number | undefined): string[] =>
  cap === undefined || isWhole(cap)
    ? []
    : [`${field} is ${String(cap)}, not a whole number from 1`];

const HINT =
  "@Application({ queueFairness: { maxConcurrentPerTenant: 2 } }) lets one tenant run 2 queued executions at once in the whole cluster";

/** The problem of a declared `lookAgainAfter` no timer can wait: not a duration, not above 0, or above 24 hours. */
function lookAgainProblems(after: Milliseconds | undefined): string[] {
  if (after === undefined) return [];
  const problem = timerProblemOf("lookAgainAfter", after, MAX_TIMEOUT);
  if (problem !== undefined) return [problem];
  return after > 0 ? [] : [`lookAgainAfter is ${String(after)} ms, not a duration above 0`];
}

/** The problems of the fields: each cap a whole number from 1, the instance's within its step cap, the strategy one of the four, the wait one a timer can keep. */
function problemsOf(options: ApplicationOptions): string[] {
  const fairness = options.queueFairness;
  if (fairness === undefined) return [];
  const problems: string[] = [];
  const {
    balancing,
    maxConcurrentPerTenant: cluster,
    maxConcurrentPerTenantOnInstance: own,
  } = fairness;
  if (balancing !== undefined && !Object.values(QueueBalancingStrategy).includes(balancing))
    problems.push(`balancing is ${balancing}, not a QueueBalancingStrategy`);
  problems.push(
    ...notWhole("maxConcurrentPerTenant", cluster),
    ...notWhole("maxConcurrentPerTenantOnInstance", own),
    ...lookAgainProblems(fairness.lookAgainAfter),
  );
  const steps = options.executionLimits?.maxConcurrentSteps;
  if (isWhole(own) && isWhole(steps) && Number(own) > Number(steps))
    problems.push(
      `maxConcurrentPerTenantOnInstance is ${String(own)}, above executionLimits.maxConcurrentSteps ${String(steps)}: a tenant cannot use more slots than the instance has`,
    );
  return problems;
}

/** `[limits.max-concurrent-per-tenant-invalid]`: a declared `queueFairness` no worker can run with (#1616). */
export const queueFairnessViolations = (options: ApplicationOptions): RuleViolation[] =>
  problemsOf(options).map((problem) =>
    violation(
      "limits.max-concurrent-per-tenant-invalid",
      `its queueFairness: ${problem} — ${HINT}`,
      [options.name],
    ),
  );

/** The class a listed provider's store is of: a class listed or given for a token, or that of a value. */
function storeClassOf(provider: Provider): Class | undefined {
  if (typeof provider === "function") return provider;
  if ("useClass" in provider) return provider.useClass;
  const { useValue } = provider;
  return typeof useValue === "object" && useValue !== null
    ? (useValue.constructor as Class)
    : undefined;
}

const isQueueStore = (store: Class): boolean =>
  store.prototype instanceof RootExecutionQueueRepository ||
  store.prototype instanceof ChildExecutionQueueRepository;

/** Whether a queue store claims fairly: it says so, and has the two methods a cap needs to deadlock no tree. */
const claimsFairly = (store: Class): boolean =>
  Reflect.get(store, "claimsFairly") === true &&
  ["markWaitingForChildren", "hasQueuedUnderCap"].every(
    (name) => typeof Reflect.get(store.prototype as object, name) === "function",
  );

/**
 * `[application.fair-queue-required]` (#1616): a cap or a balancing other than `Fifo` — the one a `tenantContext` implies too — on a
 * queue store that does not claim fairly is refused: that store would take the parameter, ignore it and keep neither.
 */
export function fairQueueViolations(
  options: ApplicationOptions,
  providers: readonly Provider[],
): RuleViolation[] {
  const { balancing, maxConcurrentPerTenant, maxConcurrentPerTenantOnInstance } =
    queueFairnessOf(options);
  const asks = [
    ...(balancing === QueueBalancingStrategy.Fifo ? [] : [`balancing: "${balancing}"`]),
    ...(maxConcurrentPerTenant === undefined ? [] : ["maxConcurrentPerTenant"]),
    ...(maxConcurrentPerTenantOnInstance === undefined ? [] : ["maxConcurrentPerTenantOnInstance"]),
  ];
  if (asks.length === 0) return [];
  // Stryker disable next-line ArrayDeclaration: equivalent: string sentinel has no prototype, so isQueueStore returns false
  const stores = new Set(providers.flatMap((provider) => storeClassOf(provider) ?? []));
  return [...stores]
    .filter((store) => isQueueStore(store) && !claimsFairly(store))
    .map((store) =>
      violation(
        "application.fair-queue-required",
        `${store.name} does not claim fairly between tenants, and queueFairness asks for ${asks.join(" and ")}${options.queueFairness?.balancing === undefined && balancing !== QueueBalancingStrategy.Fifo ? " (the default with a tenantContext)" : ""}: it would keep neither. Set queueFairness: { balancing: QueueBalancingStrategy.Fifo } and no cap, or use a queue that declares static readonly claimsFairly = true (the in-memory and the SQLite one do)`,
        [options.name],
      ),
    );
}
