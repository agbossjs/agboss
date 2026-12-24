import type { BesideFound } from "./deploy-kinds.js";
import { DeploySeverity, type DeployProblem, type DeployUnit } from "./deploy-model.js";
import { ROLE_LABEL } from "./generate-types.js";

/** How a workload is named in a list: `Deployment/orders`. */
export const labelOf = ({ kind, name }: { readonly kind: string; readonly name: string }): string =>
  `${kind}/${name}`;

const listed = (names: readonly string[]): string => [...new Set(names)].join(", ");

/** One line for the workloads that are left out, and one for the kinds that are not known. */
export function sideLines(
  file: string,
  { foreign, unknown }: BesideFound,
): readonly DeployProblem[] {
  const line = (code: string, message: string): DeployProblem => ({
    code,
    severity: DeploySeverity.Warning,
    file,
    message,
  });
  return [
    ...(foreign.length === 0
      ? []
      : [
          line(
            "deploy.workload-left-out",
            `left out, and their connections not counted, since nothing says they are the application's: ${listed(foreign)}. One that is needs the label ${ROLE_LABEL}, or its name in --workload`,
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
