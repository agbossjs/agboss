import { DeploySeverity, type DeployProblem, type DeployUnit } from "./deploy-model.js";
import { cloudRunUnit, ecsUnit, kubernetesUnit, scaledBounds } from "./deploy-units.js";
import { readManifests } from "./yaml-read.js";
import type { Parsed } from "./yaml-scalar.js";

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

/** The workload of one document, its replicas those of the ScaledObject that names it. */
function unitOf(
  document: Parsed,
  path: string,
  bounds: ReturnType<typeof scaledBounds>,
): DeployUnit | undefined {
  const unit =
    kubernetesUnit(document, path) ?? cloudRunUnit(document, path) ?? ecsUnit(document, path);
  const scaled = unit === undefined ? undefined : bounds.get(unit.name);
  return unit === undefined || scaled === undefined
    ? unit
    : { ...unit, minReplicas: scaled.min, maxReplicas: scaled.max };
}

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
    units.push(...documents.flatMap((document) => unitOf(document, path, bounds) ?? []));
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
