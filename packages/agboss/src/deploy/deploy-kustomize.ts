import { posix } from "node:path";
import { DeploySeverity, type DeployProblem, type DeployUnit } from "./deploy-model.js";
import { at, textAt, type Reading } from "./deploy-read.js";
import type { Parsed } from "./manifest-read.js";

/**
 * What a kustomization does to the manifests beside it, as far as its own text says it (#1617). Nothing is rendered: the one field applied is
 * `namespace`, which tells workloads of one name apart, and a field that changes a workload is said to be unread.
 */

/** Fields that change what the resources say, or add some: with none of them the resources are applied as they are written. */
const CHANGES = [
  "replicas",
  "patches",
  "patchesStrategicMerge",
  "patchesJson6902",
  "images",
  "replacements",
  "components",
  "helmCharts",
  "generators",
  "transformers",
] as const;

const FILE_NAMES = new Set(["kustomization.yaml", "kustomization.yml"]);

/** A kustomization by its kind, or by the name of its file: the tool asks for no kind. Flux's object of the same kind is another tool's. */
export const isKustomization = ({ document, file }: Located): boolean => {
  const kind = textAt(document, "kind");
  if (kind === undefined) return FILE_NAMES.has(posix.basename(file));
  const api = textAt(document, "apiVersion") ?? "kustomize.config.k8s.io/";
  return (
    ["Kustomization", "Component"].includes(kind) && api.startsWith("kustomize.config.k8s.io/")
  );
};

const isGiven = (value: Parsed | undefined): boolean =>
  value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0);

const isFile = (resource: string): boolean =>
  /\.(ya?ml|json)$/.test(resource) && !resource.includes("://");

const RENDER = 'check what "kubectl kustomize <folder>" prints';

/** What of a kustomization is not in the manifests given: a change it makes, a folder or an address it takes more from. */
export function noteKustomization(
  document: Parsed,
  reading: Reading,
  files: ReadonlySet<string>,
): void {
  const changes = CHANGES.filter((field) => isGiven(at(document, field)));
  const folder = posix.dirname(reading.file);
  const resources = reading.words(document, "resources");
  const elsewhere = resources.filter((one) => !isFile(one));
  const missing = resources.filter((one) => isFile(one) && !files.has(posix.join(folder, one)));
  if (changes.length > 0)
    reading.note(
      "deploy.overrides-not-applied",
      DeploySeverity.Unverified,
      `the kustomization ${reading.file} changes the manifests before they are applied (${changes.join(", ")}), and that is not done here: ${RENDER}`,
    );
  if (elsewhere.length > 0)
    reading.note(
      "deploy.overrides-not-applied",
      DeploySeverity.Unverified,
      `the kustomization ${reading.file} takes resources that are not read here (${elsewhere.join(", ")}): ${RENDER}`,
    );
  if (missing.length > 0)
    reading.note(
      "deploy.resource-not-given",
      DeploySeverity.Warning,
      `the kustomization ${reading.file} lists ${missing.join(", ")}, which the manifests given do not hold`,
    );
}

/** A document with its file. */
export interface Located {
  readonly file: string;
  readonly document: Parsed;
}

/** The namespaces the kustomizations give each file they list: more than one when several list it. */
function namespacesGiven(kustomizations: readonly Located[]) {
  const given = new Map<string, Set<string | undefined>>();
  for (const { file, document } of kustomizations) {
    const resources = at(document, "resources");
    for (const resource of Array.isArray(resources) ? resources : []) {
      if (typeof resource !== "string") continue;
      const path = posix.join(posix.dirname(file), resource);
      given.set(path, (given.get(path) ?? new Set()).add(textAt(document, "namespace")));
    }
  }
  return given;
}

/** What the kustomizations say of the namespaces. */
export interface Namespaces {
  /** The one a document ends in: that of the one kustomization that lists its file, else its own. */
  readonly namespaceOf: (one: Located) => string | undefined;
  /** What is said of the units whose file ends in several. */
  readonly severalOf: (units: readonly DeployUnit[]) => readonly DeployProblem[];
}

export function namespacesOf(kustomizations: readonly Located[]): Namespaces {
  const given = namespacesGiven(kustomizations);
  return {
    namespaceOf: ({ file, document }: Located): string | undefined => {
      const [first, ...others] = given.get(posix.normalize(file)) ?? [];
      return (others.length === 0 ? first : undefined) ?? textAt(document, "metadata", "namespace");
    },
    severalOf: (units: readonly DeployUnit[]): readonly DeployProblem[] =>
      units.flatMap(({ file, name }) => {
        const namespaces = [...(given.get(posix.normalize(file)) ?? [])];
        if (namespaces.length < 2) return [];
        return [
          {
            code: "deploy.overrides-not-applied",
            severity: DeploySeverity.Unverified,
            file,
            message: `${name} of ${file} is applied by ${String(namespaces.length)} kustomizations, into ${namespaces.map((one) => one ?? "a namespace not said").join(" and ")}: check each environment by what "kubectl kustomize <folder>" prints`,
          },
        ];
      }),
  };
}
