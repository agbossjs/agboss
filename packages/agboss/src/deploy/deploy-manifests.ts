import { posix } from "node:path";
import { besideOf, noteNoKind, type Beside, type BesideFound } from "./deploy-kinds.js";
import {
  isKustomization,
  namespacesOf,
  noteKustomization,
  type Located,
} from "./deploy-kustomize.js";
import { labelOf, noWorkload, sideLines, unnamed, unsureOf } from "./deploy-left-out.js";
import { DeploySeverity, type DeployProblem, type DeployUnit } from "./deploy-model.js";
import { isLeftOut, isMarked, isServingUnit, mayBeGivenRoleIn, oursOf } from "./deploy-ours.js";
import { at, Reading, textAt } from "./deploy-read.js";
import {
  repeatedUnits,
  scaleBoundsOf,
  scaledUnit,
  unmatchedBounds,
  type ScaleBounds,
} from "./deploy-scaling.js";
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

/** One document of the manifests, read: a workload, an autoscaler, or something beside them. */
interface ReadDocument extends Beside {
  readonly unit?: DeployUnit | undefined;
  readonly bounds?: ScaleBounds | undefined;
  readonly namespace?: string | undefined;
  /** It says that it is no instance of the application. */
  readonly isLeftOut: boolean;
}

function readDocument(
  { document, file }: Located,
  namespaceOf: (one: Located) => string | undefined,
): ReadDocument {
  const reading = new Reading(file);
  const one = {
    document,
    reading,
    kind: textAt(document, "kind") ?? "TaskDefinition",
    name: textAt(document, "family") ?? nameOf(document),
    isMarked: isMarked(document),
    mayHaveRole: mayBeGivenRoleIn(document),
  };
  const namespace = namespaceOf({ file, document });
  if (isLeftOut(document)) return { ...one, namespace, isLeftOut: true };
  const unit =
    kubernetesUnit(document, reading) ??
    cloudRunUnit(document, reading) ??
    ecsUnit(document, reading);
  if (unit !== undefined)
    return {
      ...one,
      isLeftOut: false,
      unit: { ...unit, namespace, isMarked: one.isMarked },
    };
  const bounds = scaleBoundsOf(document, reading);
  return {
    ...one,
    isLeftOut: false,
    bounds: bounds === undefined ? undefined : { ...bounds, namespace },
  };
}

/** The documents of the files, and what is no manifest among them. */
function parsedFiles(files: readonly ManifestFile[]) {
  const problems: DeployProblem[] = [];
  const documents = files.flatMap(({ path, text }) => {
    const read = readManifests(text);
    if (read.problem !== undefined)
      problems.push({
        code: "deploy.manifest-unreadable",
        severity: DeploySeverity.Error,
        file: path,
        message: `${path} is not a manifest agboss reads: ${read.problem}`,
      });
    return read.documents.flatMap(flattened).map((document) => ({ file: path, document }));
  });
  return { documents, problems };
}

/** Whether nothing of `one` is a workload or an autoscaler, or is said to be unreadable already: what is left to tell. */
const isBeside = ({ unit, bounds, isLeftOut: out, reading }: ReadDocument): boolean =>
  unit === undefined && bounds === undefined && !out && reading.problems.length === 0;

function kustomizationProblems(one: Located, files: readonly ManifestFile[]) {
  const reading = new Reading(one.file);
  noteKustomization(one.document, reading, new Set(files.map(({ path }) => posix.normalize(path))));
  return reading.problems;
}

/** The documents that are not the application's: its own word, another's workload, containers of another image; and the kinds nobody knows. */
function leftOutOf(
  read: readonly ReadDocument[],
  units: readonly DeployUnit[],
  ours: readonly DeployUnit[],
  unsure: readonly DeployUnit[],
): BesideFound {
  const others = units.filter((unit) => !ours.includes(unit));
  const names = new Set(others.map(({ name }) => name));
  const found = read.filter(isBeside).map((one): BesideFound => {
    if (at(one.document, "kind") !== undefined) return besideOf(one, ours, names);
    noteNoKind(one.reading);
    return { foreign: [], unknown: [] };
  });
  return {
    foreign: [
      ...[
        ...others.filter((unit) => !unsure.includes(unit)),
        ...read.filter((one) => one.isLeftOut),
      ].map(labelOf),
      ...found.flatMap(({ foreign }) => foreign),
    ],
    unknown: found.flatMap(({ unknown }) => unknown),
  };
}

/** What `agboss deploy check` is told of the manifests. */
export interface ReadDeploymentOptions {
  /** The names of the application's workloads (`orders`, `prod/orders`), when no label says which they are. */
  readonly workloads?: readonly string[];
}

/**
 * The workloads of the application in `files` (Kubernetes, Cloud Run, ECS; YAML or JSON), each with the replicas of the autoscaler that names
 * it, and what could not be read of them. Those of others are left out, in one line; manifests with no workload of the application that
 * serves — a migration alone — are no deployment.
 */
export function readDeployment(
  files: readonly ManifestFile[],
  { workloads: names = [] }: ReadDeploymentOptions = {},
): ReadDeployment {
  const { documents, problems } = parsedFiles(files);
  const kustomizations = documents.filter((one) => isKustomization(one));
  problems.push(...kustomizations.flatMap((one) => kustomizationProblems(one, files)));
  const { namespaceOf, severalOf } = namespacesOf(kustomizations);
  const read = documents
    .filter((one) => !kustomizations.includes(one))
    .map((one) => readDocument(one, namespaceOf));
  const units = read.flatMap(({ unit }) => unit ?? []);
  const bounds = read.flatMap((one) => one.bounds ?? []);
  const ours = oursOf(units, names);
  const unsure = unsureOf(units, ours, names);
  const aside = leftOutOf(read, units, ours, unsure);
  // what is wrong with another's workload is not the application's to repair
  problems.push(
    ...read
      .filter(({ unit }) => unit === undefined || ours.includes(unit))
      .flatMap(({ reading }) => reading.problems),
    ...severalOf(ours),
    ...repeatedUnits(ours),
    ...unmatchedBounds(bounds, [...units, ...read.filter((one) => one.isLeftOut)]),
  );
  const path = files[0]?.path ?? "";
  const isKnown = problems.some(({ severity }) => severity === DeploySeverity.Error);
  if (!ours.some(isServingUnit) && !isKnown)
    problems.push(noWorkload(path, units.filter(isServingUnit), names));
  else problems.push(...unnamed(path, units, names));
  problems.push(...sideLines(path, aside, unsure));
  return { units: ours.map((unit) => scaledUnit(unit, bounds)), problems };
}
