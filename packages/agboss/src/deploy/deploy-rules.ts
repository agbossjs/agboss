import { ExecutionRole } from "../app/execution-role.js";
import {
  DeploySeverity,
  DeployTarget,
  FARGATE_MAX_STOP_SECONDS,
  GRACE_MARGIN_SECONDS,
  LEASE_TAKEOVER_SECONDS,
  graceSecondsOf,
  type DeployFacts,
  type DeployProbe,
  type DeployProblem,
  type DeployUnit,
} from "./deploy-model.js";
import { kedaProblems } from "./deploy-keda.js";
import { isServingUnit } from "./deploy-ours.js";
import { probeProblems } from "./deploy-probe-rules.js";
import { sqliteProblems } from "./deploy-sqlite-rules.js";
import { cloudRunProblemOf, isOverCloudRun, stopPartsOf } from "./deploy-stop.js";

type Rule = (
  unit: DeployUnit,
  facts: DeployFacts,
) => { readonly code: string; readonly message: string } | undefined;

/** What `agboss deploy check` is told besides the manifests and the application. */
export interface DeployCheckOptions {
  /** The database's `max_connections`; absent = the budget is not checked. */
  readonly maxDbConnections?: number | undefined;
}

const isBackground = (unit: DeployUnit): boolean =>
  unit.role === ExecutionRole.All || unit.role === ExecutionRole.Worker;

/** A workload that serves until it is stopped: every one but the migration. */
export const isServing = isServingUnit;

/** Whether a rule counts connections: a database many instances share, and its limit given. */
const hasBudget = (facts: DeployFacts, options: DeployCheckOptions): boolean =>
  options.maxDbConnections !== undefined &&
  facts.backend !== undefined &&
  facts.backend !== "sqlite";

const windowOf = (probe: DeployProbe): number => probe.periodSeconds * probe.failureThreshold;

const graceTooShort: Rule = (unit, facts) => {
  const needs = graceSecondsOf(unit.preStopSeconds, facts);
  const restart = unit.liveness?.graceSeconds;
  const given = Math.min(unit.graceSeconds ?? Infinity, restart ?? Infinity);
  if (given >= needs) return undefined;
  return {
    code: "deploy.grace-period-too-short",
    message: `${unit.name} gives ${String(given)} s to stop${given === restart ? " when its liveness probe fails" : ""}; it needs ${String(needs)} s: ${String(unit.preStopSeconds)} s before the signal, ${stopPartsOf(facts)} and ${String(GRACE_MARGIN_SECONDS)} s to exit`,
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
  unit.target === DeployTarget.CloudRun && isOverCloudRun(facts)
    ? {
        code: "deploy.cloud-run-grace-exceeded",
        message: `${unit.name}: ${cloudRunProblemOf(facts)}`,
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
  requestBilling,
  scaleToZero,
];

/** The rules that look at one workload at a time (R1, R3, R4, #786). */
export function unitProblems(units: readonly DeployUnit[], facts: DeployFacts): DeployProblem[] {
  return units.filter(isServing).flatMap((unit) => [
    ...RULES.flatMap((rule) => {
      const found = rule(unit, facts);
      return found === undefined
        ? []
        : [{ ...found, severity: DeploySeverity.Error, file: unit.file }];
    }),
    ...probeProblems(unit),
  ]);
}

const mostOf = (unit: DeployUnit): number => unit.maxReplicas ?? unit.minReplicas ?? 1;

/** The pods an update starts beside those of `unit`, at its most replicas; Kubernetes rounds a part of one up. */
function surgeOf(unit: DeployUnit): number {
  if (unit.surge === undefined) return 0;
  return "pods" in unit.surge
    ? unit.surge.pods
    : Math.ceil((mostOf(unit) * unit.surge.percent) / 100);
}

const sumOf = (units: readonly DeployUnit[], count: (unit: DeployUnit) => number): number =>
  units.reduce((sum, unit) => sum + count(unit), 0);

/**
 * R6: every replica's pool, at the most replicas the manifests allow, under `max_connections` — and beside them the migration's, or the
 * pods an update starts before it stops the old ones, whichever are more: the migration has ended when the update begins.
 */
export function connectionProblems(
  units: readonly DeployUnit[],
  facts: DeployFacts,
  options: DeployCheckOptions,
): DeployProblem[] {
  const limit = options.maxDbConnections;
  if (limit === undefined || !hasBudget(facts, options)) return [];
  const serving = units.filter(isServing);
  const beside = Math.max(units.length - serving.length, sumOf(serving, surgeOf));
  const total = (sumOf(serving, mostOf) + beside) * facts.poolSize;
  if (total < limit) return [];
  return [
    {
      code: "deploy.connection-budget-exceeded",
      severity: DeploySeverity.Error,
      file: units[0]?.file ?? "",
      message: `at their most the workloads, with the migration or the pods of an update beside them, hold ${String(total)} connections (${String(facts.poolSize)} per instance); the database allows ${String(limit)}`,
    },
  ];
}

/** Replicas that no manifest says, when a rule counts them: the connections of a shared database, the one instance of SQLite. */
const replicaProblems = (
  units: readonly DeployUnit[],
  facts: DeployFacts,
  options: DeployCheckOptions,
): DeployProblem[] =>
  hasBudget(facts, options) || facts.backend === "sqlite"
    ? units.flatMap(({ file, replicasUnknown }) =>
        replicasUnknown === undefined
          ? []
          : [
              {
                code: "deploy.replicas-not-verified",
                severity: DeploySeverity.Unverified,
                file,
                message: replicasUnknown,
              },
            ],
      )
    : [];

/** Every rule over the workloads of a deployment (#1617). */
export function checkDeployment(
  units: readonly DeployUnit[],
  facts: DeployFacts,
  options: DeployCheckOptions = {},
): DeployProblem[] {
  return [
    ...replicaProblems(units, facts, options),
    ...unitProblems(units, facts),
    ...kedaProblems(units, facts),
    ...sqliteProblems(units.filter(isServing), facts),
    ...connectionProblems(units, facts, options),
  ];
}
