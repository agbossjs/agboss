import { ExecutionRole } from "../app/execution-role.js";
import {
  DeploySeverity,
  DeployTarget,
  LIVENESS_PATHS,
  READINESS_PATHS,
  type DeployProbe,
  type DeployProblem,
  type DeployUnit,
} from "./deploy-model.js";

interface ProbeRule {
  readonly name: "liveness" | "readiness";
  readonly paths: readonly string[];
  /** What goes wrong without it. */
  readonly without: string;
}

const LIVENESS: ProbeRule = {
  name: "liveness",
  paths: LIVENESS_PATHS,
  without: "an instance that hangs is never restarted",
};
const READINESS: ProbeRule = {
  name: "readiness",
  paths: READINESS_PATHS,
  without: "an instance that is stopping or busy goes on getting requests",
};

/**
 * One probe of a workload: missing is an error for a role callers reach over HTTP and a warning for a worker; a path the
 * adapter does not answer is an error; a probe that is no `httpGet` is a warning, since what it asks is not known.
 */
function problemOf(
  unit: DeployUnit,
  probe: DeployProbe | undefined,
  { name, paths, without }: ProbeRule,
): DeployProblem | undefined {
  const { file } = unit;
  if (probe === undefined)
    return {
      code: "deploy.probe-missing",
      severity: unit.role === ExecutionRole.Worker ? DeploySeverity.Warning : DeploySeverity.Error,
      file,
      message: `${unit.name} has no ${name} probe: ${without}`,
    };
  if (probe.path === undefined)
    return {
      code: "deploy.probe-not-checked",
      severity: DeploySeverity.Warning,
      file,
      message: `${unit.name}'s ${name} probe asks no HTTP path: whether the application answers it is not checked`,
    };
  if (paths.includes(probe.path)) return undefined;
  return {
    code: "deploy.probe-path-mismatch",
    severity: DeploySeverity.Error,
    file,
    message: `${unit.name}'s ${name} probe asks ${probe.path}; the adapter answers ${paths.join(" and ")}`,
  };
}

/** R4: the probes of a workload. ECS has no readiness probe: its load balancer's target group asks, which no task definition holds. */
export function probeProblems(unit: DeployUnit): readonly DeployProblem[] {
  const found = [
    problemOf(unit, unit.liveness, LIVENESS),
    unit.target === DeployTarget.Ecs ? undefined : problemOf(unit, unit.readiness, READINESS),
  ];
  return found.flatMap((problem) => problem ?? []);
}
