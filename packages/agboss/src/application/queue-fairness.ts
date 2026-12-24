import { violation, type RuleViolation } from "../graph/rule-error.js";
import { QueueBalancingStrategy } from "../models/policies/rate-limit-policy.js";
import type { ApplicationOptions } from "./application.js";

/**
 * `@Application({ queueFairness })` (#1616): how the workers of the cluster share what waits in the durable queues — the roots
 * `app.enqueue` and a `@Schedule` queue, and the `AnyWorker` children — between tenants, and how many of them one tenant may
 * have `Running` at once. Not a limit of the foreground `app.execute`, nor of the model calls (`TenantFairQueue`).
 */
export interface ApplicationQueueFairnessOptions {
  /**
   * Which waiting tenant a free slot goes to. Default `QueueBalancingStrategy.TenantRoundRobin` when `@Application({
   * tenantContext })` is declared, else `QueueBalancingStrategy.Fifo` — the order of 0.1.3.
   */
  readonly balancing?: QueueBalancingStrategy;
  /**
   * How many queued roots and `AnyWorker` children one tenant may have `Running` at once over every instance of the cluster:
   * a whole number from 1 (`[limits.max-concurrent-per-tenant-invalid]`). Unset → no cap.
   */
  readonly maxConcurrentPerTenant?: number;
  /**
   * The same on one instance: a whole number from 1, at most `executionLimits.maxConcurrentSteps` when that is set
   * (`[limits.max-concurrent-per-tenant-invalid]`). Unset → no cap.
   */
  readonly maxConcurrentPerTenantOnInstance?: number;
}

/** What `@Application({ queueFairness })` and the profiles leave of the fairness, as the assembled application keeps it. */
export interface QueueFairness {
  readonly balancing: QueueBalancingStrategy;
  readonly maxConcurrentPerTenant?: number;
  readonly maxConcurrentPerTenantOnInstance?: number;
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
  };
}

const isWhole = (value: unknown): boolean => Number.isInteger(value) && Number(value) >= 1;

/** The problem of a declared cap that is no whole number from 1; none for one that is, or is not declared. */
const notWhole = (field: string, cap: number | undefined): string[] =>
  cap === undefined || isWhole(cap)
    ? []
    : [`${field} is ${String(cap)}, not a whole number from 1`];

const HINT =
  "@Application({ queueFairness: { maxConcurrentPerTenant: 2 } }) lets one tenant run 2 queued executions at once in the whole cluster";

/** The problems of the three fields: each a whole number from 1 (the strategy one of the four), the instance's within its step cap. */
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
