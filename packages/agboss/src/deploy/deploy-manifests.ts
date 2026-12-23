import { noteUnchecked } from "./deploy-kinds.js";
import { DeploySeverity, type DeployProblem, type DeployUnit } from "./deploy-model.js";
import { at, Reading, textAt } from "./deploy-read.js";
import { scaleBoundsOf, scaledUnit, strayBounds, type ScaleBounds } from "./deploy-scaling.js";
import { cloudRunUnit, ecsUnit } from "./deploy-units-cloud.js";
import { kubernetesUnit, nameOf } from "./deploy-units.js";
import { ROLLOUT_FILE, type GeneratedFile } from "./generate-types.js";
import { readManifests, type Parsed } from "./manifest-read.js";

/** A manifest file as the CLI read it. */
export interface ManifestFile {
  readonly path: string;
  readonly text: string;
}

/** The generated files that are manifests: all but the text on how they are released. */
export const manifestsOf = (files: readonly GeneratedFile[]): readonly ManifestFile[] =>
  files
    .filter(({ path }) => path !== ROLLOUT_FILE)
    .map(({ path, content }) => ({ path, text: content }));

export interface ReadDeployment {
  readonly units: readonly DeployUnit[];
  readonly problems: readonly DeployProblem[];
}

/** The documents a document stands for: the items of a Kubernetes `List`, at any depth, or itself. */
function flattened(document: Parsed): readonly Parsed[] {
  const items = at(document, "items");
  return textAt(document, "kind")?.endsWith("List") === true && Array.isArray(items)
    ? items.flatMap(flattened)
    : [document];
}

/** What one document of a file is: a workload, an autoscaler, or neither — said, unless its kind is known to be inert. */
function readDocument(document: Parsed, reading: Reading): DeployUnit | ScaleBounds | undefined {
  const known = reading.problems.length;
  const found =
    kubernetesUnit(document, reading) ??
    cloudRunUnit(document, reading) ??
    ecsUnit(document, reading) ??
    scaleBoundsOf(document, reading);
  if (found !== undefined || reading.problems.length > known) return found;
  noteUnchecked(document, nameOf(document), reading);
  return undefined;
}

const isUnit = (found: DeployUnit | ScaleBounds): found is DeployUnit => "role" in found;

function readFile({ path, text }: ManifestFile) {
  const reading = new Reading(path);
  const { documents, problem } = readManifests(text);
  if (problem !== undefined)
    reading.note(
      "deploy.manifest-unreadable",
      DeploySeverity.Error,
      `${path} is not a manifest agboss reads: ${problem}`,
    );
  const found = documents
    .flatMap(flattened)
    .flatMap((document) => readDocument(document, reading) ?? []);
  return { found, problems: reading.problems };
}

/**
 * The workloads of `files` (Kubernetes, Cloud Run, ECS; YAML or JSON), each with the replicas of the autoscaler that names it,
 * and what could not be read of them. Manifests with no workload that serves — a migration alone — are no deployment.
 */
export function readDeployment(files: readonly ManifestFile[]): ReadDeployment {
  const read = files.map(readFile);
  const found = read.flatMap((one) => one.found);
  const problems = read.flatMap((one) => one.problems);
  // an autoscaler may sit in a file of its own
  const bounds = found.flatMap((one) => (isUnit(one) ? [] : [one]));
  const units = found.filter(isUnit).map((unit) => scaledUnit(unit, bounds));
  for (const { replicasUnknown, file } of units)
    if (replicasUnknown !== undefined)
      problems.push({
        code: "deploy.replicas-not-verified",
        severity: DeploySeverity.Unverified,
        file,
        message: replicasUnknown,
      });
  for (const { file, target } of strayBounds(bounds, units))
    problems.push({
      code: "deploy.workload-not-checked",
      severity: DeploySeverity.Unverified,
      file,
      message: `an autoscaler scales ${target}, which is in none of the manifests: its replicas are not counted`,
    });
  const isEmpty = units.every(({ role }) => role === "migrate");
  if (isEmpty && !problems.some(({ severity }) => severity === DeploySeverity.Error))
    problems.push({
      code: "deploy.no-workload",
      severity: DeploySeverity.Error,
      file: files[0]?.path ?? "",
      message:
        "no Deployment, StatefulSet, Cloud Run Service or WorkerPool, or ECS task definition of the application in the manifests given",
    });
  return { units, problems };
}
