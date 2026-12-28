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
  readonly name: "liveness" | "readiness" | "startup";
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

const STARTUP: ProbeRule = {
  name: "startup",
  paths: [...LIVENESS_PATHS, ...READINESS_PATHS],
  // Stryker disable next-line StringLiteral: equivalent: STARTUP is checked only when unit.startup is defined
  without: "",
};

/**
 * One probe of a workload: missing is an error for a role callers reach over HTTP and a warning for a worker; a path the
 * adapter does not answer is an error; a probe that is no `httpGet`, or asks a port that is not known, is unverified.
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
  const unsure = probe.path === undefined ? "asks no HTTP path" : probe.elsewhere;
  if (probe.path === undefined || unsure !== undefined)
    return {
      code: "deploy.probe-not-checked",
      severity: DeploySeverity.Unverified,
      file,
      message: `${unit.name}'s ${name} probe ${
        unsure ??
        // Stryker disable next-line StringLiteral: line 55 ensures unsure is always defined here
        ""
      }: whether the application answers it is not checked. Ask ${paths.join(" or ")} by httpGet on a port the container names`,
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
    unit.startup === undefined ? undefined : problemOf(unit, unit.startup, STARTUP),
  ];
  return found.flatMap((problem) => problem ?? []);
}
