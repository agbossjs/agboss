import type { BesideFound } from "./deploy-kinds.js";
import { DeploySeverity, type DeployProblem, type DeployUnit } from "./deploy-model.js";
import { isNamed, isServingUnit } from "./deploy-ours.js";
import { CLOUD_RUN_ROLE_LABEL, LEFT_OUT, ROLE_LABEL } from "./generate-types.js";

/** How a workload is named in a list: `Deployment/orders`. */
export const labelOf = ({ kind, name }: { readonly kind: string; readonly name: string }): string =>
  `${kind}/${name}`;

const listed = (names: readonly string[]): string => [...new Set(names)].join(", ");

/**
 * The workloads that keep running and that nothing says are another's: neither a sign of the application on them, nor
 * `agboss.dev/role: none`, nor a list in `--workload` that does without them. One may be a worker of another image.
 */
export const unsureOf = (
  units: readonly DeployUnit[],
  ours: readonly DeployUnit[],
  names: readonly string[],
): readonly DeployUnit[] =>
  // with none of ours known, `deploy.workload-not-recognised` names them all
  names.length > 0 || !ours.some(isServingUnit)
    ? []
    : units.filter((unit) => isServingUnit(unit) && !ours.includes(unit));

/** The line that says a workload is none of the application's, as its platform writes it. */
const LEFT_OUT_LINES: ReadonlyMap<string, string> = new Map([
  ["TaskDefinition", `{ "key": "${ROLE_LABEL}", "value": "${LEFT_OUT}" } to its tags`],
  ["Service", `${CLOUD_RUN_ROLE_LABEL}: ${LEFT_OUT} to its metadata.labels`],
  ["WorkerPool", `${CLOUD_RUN_ROLE_LABEL}: ${LEFT_OUT} to its metadata.labels`],
]);

const leftOutLineOf = ({ kind }: DeployUnit): string =>
  LEFT_OUT_LINES.get(kind) ?? `${ROLE_LABEL}: ${LEFT_OUT} to its metadata.labels`;

/** The names of `--workload` that no workload has, beside others that have one. */
export const unnamed = (
  file: string,
  units: readonly DeployUnit[],
  names: readonly string[],
): readonly DeployProblem[] =>
  names
    .filter((name) => !units.some((unit) => isNamed([name], unit)))
    .map((name) => ({
      code: "deploy.workload-not-recognised",
      severity: DeploySeverity.Unverified,
      file,
      message: `no workload is called ${name}, which --workload names: it was not checked. Give its name as the manifest writes it, or the file that holds it`,
    }));

/** One line for each workload nobody can tell, one for those that are left out, and one for the kinds that are not known. */
export function sideLines(
  file: string,
  { foreign, unknown }: BesideFound,
  unsure: readonly DeployUnit[],
): readonly DeployProblem[] {
  const line = (code: string, message: string): DeployProblem => ({
    code,
    severity: DeploySeverity.Warning,
    file,
    message,
  });
  return [
    ...unsure.map((unit) => ({
      ...line(
        "deploy.workload-left-out",
        `${labelOf(unit)} is left out, and its connections not counted, since nothing says whose it is. Another's: add ${leftOutLineOf(unit)}. The application's: give it its role there (${ROLE_LABEL}: worker), or name it in --workload`,
      ),
      severity: DeploySeverity.Unverified,
    })),
    ...(foreign.length === 0
      ? []
      : [
          line(
            "deploy.workload-left-out",
            `left out, and their connections not counted, as none of the application's: ${listed(foreign)}. One that is needs the label ${ROLE_LABEL}, or its name in --workload`,
          ),
        ]),
    ...(unknown.length === 0
      ? []
      : [
          line(
            "deploy.kind-not-known",
            `of a kind that is not known, with no container and no workload named: ${listed(unknown)}`,
          ),
        ]),
  ];
}

/** Why no workload is held to the rules: there is none, or none that is known to be the application's. */
export function noWorkload(
  file: string,
  serving: readonly DeployUnit[],
  names: readonly string[],
): DeployProblem {
  if (serving.length === 0)
    return {
      code: "deploy.no-workload",
      severity: DeploySeverity.Error,
      file,
      message:
        "no Deployment, StatefulSet, Cloud Run Service or WorkerPool, or ECS task definition of the application in the manifests given",
    };
  return {
    code: "deploy.workload-not-recognised",
    severity: DeploySeverity.Unverified,
    file,
    message: `none of the workloads is known to be the application's (${listed(serving.map(labelOf))})${names.length === 0 ? "" : `, and none is called ${names.join(" or ")}`}: nothing was checked. Label its workloads ${ROLE_LABEL}: <role>, or name them with --workload`,
  };
}
