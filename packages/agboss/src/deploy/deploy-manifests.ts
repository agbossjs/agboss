import { DeploySeverity, type DeployProblem, type DeployUnit } from "./deploy-model.js";
import { cloudRunUnit, ecsUnit, kubernetesUnit, scaledBounds } from "./deploy-units.js";
import { readManifests } from "./yaml-read.js";

/** A manifest file as the CLI read it. */
export interface ManifestFile {
  readonly path: string;
  readonly text: string;
}

export interface ReadDeployment {
  readonly units: readonly DeployUnit[];
  readonly problems: readonly DeployProblem[];
}

const error = (code: string, file: string, message: string): DeployProblem => ({
  code,
  severity: DeploySeverity.Error,
  file,
  message,
});

/** The workloads of `files` (Kubernetes, Cloud Run, ECS; YAML or JSON), and the files that could not be read. */
export function readDeployment(files: readonly ManifestFile[]): ReadDeployment {
  const units: DeployUnit[] = [];
  const problems: DeployProblem[] = [];
  const parsed = files.map(({ path, text }) => ({ path, ...readManifests(text) }));
  // a ScaledObject may sit in a file of its own
  const bounds = scaledBounds(parsed.flatMap(({ documents }) => documents));
  for (const { path, documents, problem } of parsed) {
    if (problem !== undefined) {
      problems.push(
        error(
          "deploy.manifest-unreadable",
          path,
          `${path} is not a manifest agboss reads: ${problem}`,
        ),
      );
      continue;
    }
    for (const document of documents) {
      const unit =
        kubernetesUnit(document, path) ?? cloudRunUnit(document, path) ?? ecsUnit(document, path);
      const scaled = unit === undefined ? undefined : bounds.get(unit.name);
      if (unit !== undefined)
        units.push(
          scaled === undefined
            ? unit
            : { ...unit, minReplicas: scaled.min, maxReplicas: scaled.max },
        );
    }
  }
  if (units.length === 0 && problems.length === 0)
    problems.push(
      error(
        "deploy.no-workload",
        files[0]?.path ?? "",
        "no Deployment, Cloud Run Service or WorkerPool, or ECS task definition in the manifests given",
      ),
    );
  return { units, problems };
}
