import { posix } from "node:path";
import { ExecutionRole } from "../app/execution-role.js";
import {
  DeploySeverity,
  DeployTarget,
  type DeployFacts,
  type DeployProblem,
  type DeployRole,
} from "./deploy-model.js";
import { kedaProblemsOf, kedaWarningsOf, writeKeda } from "./generate-keda.js";
import { cloudRunProblemOf, isOverCloudRun } from "./deploy-stop.js";
import { writeCloudRun } from "./generate-cloud-run.js";
import { writeEcs } from "./generate-ecs.js";
import { writeRollout } from "./generate-rollout.js";
import {
  DATABASE_CLAIM_SIZE,
  databaseClaimNameOf,
  isSqlite,
  kubernetesNameOf,
  migrationNameOf,
  writeDatabaseClaim,
  writeKubernetes,
} from "./generate-kubernetes.js";
import {
  argsOf,
  rolesOf,
  type DeployRequest,
  type DeployWorkload,
  type GeneratedDeployment,
  type GeneratedFile,
  type WorkloadWriter,
} from "./generate-types.js";

const WRITERS: Readonly<Record<DeployTarget, WorkloadWriter>> = {
  [DeployTarget.Kubernetes]: writeKubernetes,
  [DeployTarget.CloudRun]: writeCloudRun,
  [DeployTarget.Ecs]: writeEcs,
};

const workloadOf = (
  facts: DeployFacts,
  request: DeployRequest,
  role: DeployRole,
): DeployWorkload => ({
  role,
  name: `${kubernetesNameOf(facts.applicationName)}-${role}`,
  args: argsOf(role),
  // the autoscaler rests the workload it wakes; nothing wakes another one
  minReplicas:
    request.keda === true && role === ExecutionRole.Ingress
      ? Math.max(1, request.minReplicas)
      : request.minReplicas,
});

/**
 * The longest name of an application that leaves room for the suffix of its workloads (`-migrate`): in the 49 characters of a Cloud Run
 * service, else in a label's 63 with a release's digest.
 */
const MAX_NAME_LENGTH: Readonly<Record<DeployTarget, number>> = {
  [DeployTarget.Kubernetes]: 52,
  [DeployTarget.CloudRun]: 41,
  [DeployTarget.Ecs]: 52,
};

/** Why no platform takes the application's name, once spelled as an object's: nothing is left of it, or it is too long. */
function nameProblems(facts: DeployFacts, target: DeployTarget): readonly DeployProblem[] {
  const name = kubernetesNameOf(facts.applicationName);
  const most = MAX_NAME_LENGTH[target];
  if (/^[a-z]/.test(name) && name.length <= most) return [];
  return [
    {
      code: "deploy.name-unusable",
      severity: DeploySeverity.Error,
      file: "",
      message: `the application is named "${facts.applicationName}", which as an object's name is "${name}": it needs a Latin letter first and ${String(most)} characters at most`,
    },
  ];
}

/** Why a SQLite file cannot be put on the volume: a relative path is the image's working directory's, which no manifest of ours says. */
function sqliteProblemsOf(facts: DeployFacts, target: DeployTarget): readonly DeployProblem[] {
  const file = facts.sqliteFile;
  if (!isSqlite(facts) || target !== DeployTarget.Kubernetes) return [];
  if (file === undefined || !("path" in file) || posix.isAbsolute(file.path)) return [];
  return [
    {
      code: "deploy.sqlite-path-relative",
      severity: DeploySeverity.Error,
      file: "",
      message: `the SQLite file is at ${file.path}, relative to the working directory of the image, which is not known: the volume could be mounted beside it. Give the driver an absolute path in a folder of its own (/data/agboss.db), or a variable that names it`,
    },
  ];
}

/** What the reader of the manifests has to know or to do before they are applied. */
function warningsOf(facts: DeployFacts, request: DeployRequest): readonly string[] {
  const { target } = request;
  const claim = `the SQLite database is kept on the PersistentVolumeClaim ${databaseClaimNameOf(facts)} (${DATABASE_CLAIM_SIZE}, the cluster's default storage class): size it, back it up, and expect a pause at each update, which stops the one pod before it starts the next. The volume is mounted over the folder of the file, and what the image holds there is hidden: the file needs a folder of its own, not the one of the code`;
  const settings =
    "the manifests hold no setting of the database and no key: give the containers their environment (a Secret) before you apply them";
  return [
    ...(target === DeployTarget.CloudRun && isOverCloudRun(facts)
      ? [
          `${cloudRunProblemOf(facts)}. Lower executionLimits.shutdownTimeout (a profile can) and drainTimeout — agboss deploy check fails [deploy.cloud-run-grace-exceeded] until they fit.`,
        ]
      : []),
    ...(isSqlite(facts) ? [claim] : [settings]),
    ...kedaWarningsOf(facts, request, kubernetesNameOf(facts.applicationName)),
  ];
}

/** The manifests of the workloads the request names, and what the generator had to say about them. */
export function generateDeployment(
  facts: DeployFacts,
  request: DeployRequest,
): GeneratedDeployment {
  const problems = [
    ...nameProblems(facts, request.target),
    ...sqliteProblemsOf(facts, request.target),
    ...kedaProblemsOf(facts, request),
  ];
  if (problems.length > 0) return { files: [], warnings: [], problems };
  const write = WRITERS[request.target];
  // a SQLite file is the instance's own: it migrates it as it opens it, no Job can reach it
  const roles: readonly DeployRole[] = isSqlite(facts)
    ? rolesOf(request)
    : [...rolesOf(request), "migrate"];
  const workloads = roles.map((role) => workloadOf(facts, request, role));
  const manifests = workloads.map((workload) => ({
    ...workload,
    ...write(facts, request, workload),
  }));
  const application = kubernetesNameOf(facts.applicationName);
  const scalers = workloads.flatMap((one) => writeKeda(facts, request, one, application));
  const files: GeneratedFile[] = [
    ...manifests.map(({ path, content }) => ({ path, content })),
    ...scalers,
  ];
  const migration = manifests.find(({ role }) => role === "migrate");
  if (migration !== undefined)
    files.push(
      writeRollout({
        target: request.target,
        migration:
          request.target === DeployTarget.Kubernetes
            ? migrationNameOf(facts, request, migration.name)
            : migration.name,
        workloads: manifests.filter((one) => one !== migration),
        scalers: scalers.map(({ path }) => path),
      }),
    );
  const hasClaim = isSqlite(facts) && request.target === DeployTarget.Kubernetes;
  return {
    files: hasClaim ? [writeDatabaseClaim(facts), ...files] : files,
    warnings: warningsOf(facts, request),
    problems,
  };
}

/** The image a manifest names when `--image` does not: `<application>:<version>`, as a container registry spells it. */
export const defaultImageOf = (facts: DeployFacts): string =>
  `${kubernetesNameOf(facts.applicationName)}:${facts.applicationVersion.replaceAll(/[^A-Za-z0-9_.-]/g, "-")}`;
