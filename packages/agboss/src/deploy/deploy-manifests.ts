import { DeploySeverity, type DeployProblem, type DeployUnit } from "./deploy-model.js";
import { at, Reading, textAt } from "./deploy-read.js";
import { scaleBoundsOf, scaledUnit, strayBounds, type ScaleBounds } from "./deploy-scaling.js";
import { cloudRunUnit, ecsUnit } from "./deploy-units-cloud.js";
import { kubernetesUnit, nameOf } from "./deploy-units.js";
import { readManifests, type Parsed } from "./manifest-read.js";

/** A manifest file as the CLI read it. */
export interface ManifestFile {
  readonly path: string;
  readonly text: string;
}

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

/** Where the other kinds that run pods (a `DaemonSet`, a `CronJob`, a `Pod`, an operator's own) keep their containers. */
const POD_SPECS = [
  ["spec"],
  ["spec", "template", "spec"],
  ["spec", "jobTemplate", "spec", "template", "spec"],
  ["spec", "template", "spec", "template", "spec"],
] as const;

const runsPods = (document: Parsed): boolean =>
  POD_SPECS.some((path) => at(document, ...path, "containers") !== undefined);

/** What one document of a file is: a workload, an autoscaler, or neither — said when it runs containers nobody checks. */
function readDocument(document: Parsed, reading: Reading): DeployUnit | ScaleBounds | undefined {
  const known = reading.problems.length;
  const found =
    kubernetesUnit(document, reading) ??
    cloudRunUnit(document, reading) ??
    ecsUnit(document, reading) ??
    scaleBoundsOf(document, reading);
  if (found !== undefined || reading.problems.length > known) return found;
  const kind = textAt(document, "kind");
  if (kind === undefined || runsPods(document))
    reading.note(
      "deploy.workload-not-checked",
      DeploySeverity.Warning,
      kind === undefined
        ? `a document of ${reading.file} has no kind and is no ECS task definition: it is not checked`
        : `${kind} ${nameOf(document)} runs containers and is not checked`,
    );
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
  for (const { file, target } of strayBounds(bounds, units))
    problems.push({
      code: "deploy.workload-not-checked",
      severity: DeploySeverity.Warning,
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
