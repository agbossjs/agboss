import { runOf } from "./deploy-command.js";
import { commandOf } from "./deploy-containers.js";
import { containersIn } from "./deploy-kinds.js";
import { at, Reading, textAt } from "./deploy-read.js";
import { isGivenOurRole, mayBeGivenOurRole } from "./deploy-role.js";
import type { DeployUnit } from "./deploy-model.js";
import { CLOUD_RUN_ROLE_LABEL, LEFT_OUT, ROLE_LABEL } from "./generate-types.js";
import type { Parsed } from "./manifest-read.js";

/**
 * Which workloads of a folder are the application's (#1617): the rules are held to those, and to no other's. A workload is the application's when
 * the manifest says so — an `agboss.dev/` label, annotation or tag, a `--role` of ours or `agboss db migrate` in its command, its name in `--workload` — or when it runs the
 * image of one that does. With nothing said, the only workload there is one, and so are several of one image.
 */

/** The labels, annotations and tags of a document, by their keys. */
const marksOf = (document: Parsed): ReadonlyMap<string, Parsed | undefined> =>
  new Map([
    ...[at(document, "metadata", "labels"), at(document, "metadata", "annotations")].flatMap(
      (one) =>
        typeof one === "object" && one !== null && !Array.isArray(one) ? Object.entries(one) : [],
    ),
    ...[at(document, "tags")].flatMap((tags) =>
      Array.isArray(tags)
        ? tags.map((tag) => [textAt(tag, "key") ?? "", at(tag, "value")] as const)
        : [],
    ),
  ]);

/** The words of each container; what is wrong with them is said where the workload is read. */
const commandsIn = (document: Parsed): readonly (readonly string[])[] =>
  // Stryker disable next-line StringLiteral: the discarded Reading's file name is never read
  containersIn(document).map((one) => commandOf(one, new Reading("")));

/** The words of the process each container starts, a shell's script read through. */
const processesIn = (document: Parsed): readonly (readonly string[])[] =>
  commandsIn(document).map((words) => {
    const run = runOf(words);
    return run.kind === "process" ? run.words : words;
  });

const isGivenRoleIn = (document: Parsed): boolean => processesIn(document).some(isGivenOurRole);

/** Whether a container may be given a role of ours: one of them, or a variable. */
export const mayBeGivenRoleIn = (document: Parsed): boolean =>
  processesIn(document).some(mayBeGivenOurRole);

const migratesIn = (document: Parsed): boolean =>
  commandsIn(document).some((words) => {
    const run = runOf(words);
    return run.kind === "migration" || (run.kind === "process" && run.migratesFirst);
  });

/** Whether a document says it is the application's. */
export const isMarked = (document: Parsed): boolean =>
  isGivenRoleIn(document) ||
  migratesIn(document) ||
  [...marksOf(document).keys()].some(
    (key) => key.startsWith("agboss.dev/") || key === CLOUD_RUN_ROLE_LABEL,
  );

/** Whether a document is said to be no instance of the application (`agboss.dev/role: none`); a command with a role says the contrary, and wins. */
export const isLeftOut = (document: Parsed): boolean => {
  const marks = marksOf(document);
  const isSaid = [ROLE_LABEL, CLOUD_RUN_ROLE_LABEL].some((key) => marks.get(key) === LEFT_OUT);
  return isSaid && !isGivenRoleIn(document);
};

export const isServingUnit = (unit: DeployUnit): boolean => unit.role !== "migrate";

/** Whether `names` (`orders`, `prod/orders`) has the workload. */
export const isNamed = (
  names: readonly string[],
  { name, namespace }: Pick<DeployUnit, "name" | "namespace">,
): boolean =>
  names.includes(name) || (namespace !== undefined && names.includes(`${namespace}/${name}`));

const imagesOf = (units: readonly DeployUnit[]): ReadonlySet<string> =>
  new Set(units.flatMap(({ image }) => image ?? []));

/** The workloads of the application among `units`: none when nothing tells them from the others. */
export function oursOf(
  units: readonly DeployUnit[],
  names: readonly string[],
): readonly DeployUnit[] {
  const known = units.filter((unit) => unit.isMarked === true || isNamed(names, unit));
  const images = imagesOf(known);
  const isOurs = (unit: DeployUnit): boolean =>
    known.includes(unit) || unit.image === undefined || images.has(unit.image);
  const serving = units.filter(isServingUnit);
  if (known.length > 0 && (serving.length === 0 || serving.some(isOurs)))
    return units.filter(isOurs);
  return serving.length === 1 || (serving.length > 0 && imagesOf(serving).size <= 1) ? units : [];
}
