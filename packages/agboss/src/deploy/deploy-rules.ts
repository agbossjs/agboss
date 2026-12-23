import { ExecutionRole } from "../app/execution-role.js";
import {
  CLOUD_RUN_MAX_SHUTDOWN_SECONDS,
  DeploySeverity,
  DeployTarget,
  FARGATE_MAX_STOP_SECONDS,
  LEASE_TAKEOVER_SECONDS,
  LIVENESS_PATHS,
  READINESS_PATHS,
  graceSecondsOf,
  type DeployFacts,
  type DeployProbe,
  type DeployProblem,
  type DeployUnit,
} from "./deploy-model.js";

/** What `agboss deploy check` is told besides the manifests and the application. */
export interface DeployCheckOptions {
  /** The database's `max_connections`; absent = the budget is not checked. */
  readonly maxDbConnections?: number | undefined;
}

type Rule = (
  unit: DeployUnit,
  facts: DeployFacts,
) => { readonly code: string; readonly message: string } | undefined;

const isBackground = (unit: DeployUnit): boolean =>
  unit.role === ExecutionRole.All || unit.role === ExecutionRole.Worker;

const windowOf = (probe: DeployProbe): number => probe.periodSeconds * probe.failureThreshold;

const graceTooShort: Rule = (unit, facts) => {
  const needs = graceSecondsOf(unit.preStopSeconds, facts.shutdownTimeoutMs);
  if (unit.graceSeconds === undefined || unit.graceSeconds >= needs) return undefined;
  return {
    code: "deploy.grace-period-too-short",
    message: `${unit.name} gives ${String(unit.graceSeconds)} s to stop; it needs ${String(needs)} s: ${String(unit.preStopSeconds)} s before the signal, the ${String(facts.shutdownTimeoutMs / 1000)} s shutdownTimeout and 10 s to drain`,
  };
};

const fargateCap: Rule = (unit) =>
  unit.fargate && (unit.graceSeconds ?? 0) > FARGATE_MAX_STOP_SECONDS
    ? {
        code: "deploy.fargate-grace-above-platform-cap",
        message: `${unit.name} asks Fargate for a stopTimeout of ${String(unit.graceSeconds)} s; Fargate allows ${String(FARGATE_MAX_STOP_SECONDS)} s at most`,
      }
    : undefined;

const cloudRunGrace: Rule = (unit, facts) =>
  unit.target === DeployTarget.CloudRun &&
  facts.shutdownTimeoutMs > CLOUD_RUN_MAX_SHUTDOWN_SECONDS * 1000
    ? {
        code: "deploy.cloud-run-grace-exceeded",
        message: `shutdownTimeout is ${String(facts.shutdownTimeoutMs / 1000)} s; Cloud Run stops an instance 10 s after SIGTERM, so ${String(CLOUD_RUN_MAX_SHUTDOWN_SECONDS)} s is the most that fits`,
      }
    : undefined;

const livenessWindow: Rule = (unit) =>
  isBackground(unit) &&
  unit.liveness !== undefined &&
  windowOf(unit.liveness) < LEASE_TAKEOVER_SECONDS
    ? {
        code: "deploy.liveness-shorter-than-takeover",
        message: `${unit.name} restarts an instance whose liveness probe fails for ${String(windowOf(unit.liveness))} s (${String(unit.liveness.periodSeconds)} s x ${String(unit.liveness.failureThreshold)}), less than the ${String(LEASE_TAKEOVER_SECONDS)} s a lease takes to be taken over: a slow step would be killed with its lease still held`,
      }
    : undefined;

const probePaths: Rule = (unit) => {
  const wrong = [
    [unit.liveness, LIVENESS_PATHS, "liveness"],
    [unit.readiness, READINESS_PATHS, "readiness"],
  ] as const;
  for (const [probe, paths, name] of wrong)
    if (probe?.path !== undefined && !paths.includes(probe.path))
      return {
        code: "deploy.probe-path-mismatch",
        message: `${unit.name}'s ${name} probe asks ${probe.path}; the adapter answers ${paths.join(" and ")}`,
      };
  return undefined;
};

const requestBilling: Rule = (unit) =>
  unit.target === DeployTarget.CloudRun && isBackground(unit) && unit.cpuAlwaysAllocated === false
    ? {
        code: "deploy.request-billing-on-worker",
        message: `${unit.name} runs the background duties but Cloud Run gives it CPU only during a request (cpu-throttling is not false)`,
      }
    : undefined;

const scaleToZero: Rule = (unit, facts) =>
  isBackground(unit) && unit.minReplicas === 0 && !facts.scaleToZero
    ? {
        code: "deploy.scale-to-zero-without-app-flag",
        message: `${unit.name} may scale to zero but @Application({ deployment: { scaleToZero } }) is not true: with no instance alive the application would hold the executions of the other builds`,
      }
    : undefined;

const RULES: readonly Rule[] = [
  graceTooShort,
  fargateCap,
  cloudRunGrace,
  livenessWindow,
  probePaths,
  requestBilling,
  scaleToZero,
];

const problem = (
  unit: DeployUnit,
  found: { readonly code: string; readonly message: string },
): DeployProblem => ({ ...found, severity: DeploySeverity.Error, file: unit.file });

/** The rules that look at one workload at a time (R1, R3, R4, #786). */
export function unitProblems(units: readonly DeployUnit[], facts: DeployFacts): DeployProblem[] {
  return units
    .filter((unit) => unit.role !== "migrate")
    .flatMap((unit) =>
      RULES.flatMap((rule) => {
        const found = rule(unit, facts);
        return found === undefined ? [] : [problem(unit, found)];
      }),
    );
}

/** R2: a SQLite file is one instance's own. */
export function sqliteProblems(units: readonly DeployUnit[], facts: DeployFacts): DeployProblem[] {
  const pods = units.filter((unit) => unit.role !== "migrate");
  const wide = pods.find((unit) => (unit.maxReplicas ?? unit.minReplicas ?? 1) > 1);
  if (facts.backend !== "sqlite" || (wide === undefined && pods.length < 2)) return [];
  const first = wide ?? pods[1];
  return [
    {
      code: "deploy.sqlite-shared-across-pods",
      severity: DeploySeverity.Error,
      file: first?.file ?? "",
      message:
        wide === undefined
          ? "the application stores in SQLite, a file of one instance, and the manifests run more than one workload"
          : `the application stores in SQLite, a file of one instance, and ${wide.name} may run ${String(wide.maxReplicas)} replicas`,
    },
  ];
}

/** R6: every replica's pool, at the most replicas the manifests allow, and the migration's, under `max_connections`. */
export function connectionProblems(
  units: readonly DeployUnit[],
  facts: DeployFacts,
  options: DeployCheckOptions,
): DeployProblem[] {
  const limit = options.maxDbConnections;
  if (limit === undefined || facts.backend === undefined || facts.backend === "sqlite") return [];
  const total = units.reduce(
    (sum, unit) => sum + (unit.maxReplicas ?? unit.minReplicas ?? 1) * facts.poolSize,
    0,
  );
  if (total < limit) return [];
  return [
    {
      code: "deploy.connection-budget-exceeded",
      severity: DeploySeverity.Error,
      file: units[0]?.file ?? "",
      message: `at their most the workloads and the migration hold ${String(total)} connections (${String(facts.poolSize)} per instance); the database allows ${String(limit)}`,
    },
  ];
}

/** Every rule over the workloads of a deployment (#1617). */
export function checkDeployment(
  units: readonly DeployUnit[],
  facts: DeployFacts,
  options: DeployCheckOptions = {},
): DeployProblem[] {
  return [
    ...unitProblems(units, facts),
    ...sqliteProblems(units, facts),
    ...connectionProblems(units, facts, options),
  ];
}
