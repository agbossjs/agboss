import { posix } from "node:path";
import {
  DeploySeverity,
  type DeployFacts,
  type DeployProblem,
  type DeployStorage,
  type DeployUnit,
  type SqliteFile,
} from "./deploy-model.js";

type Found = Pick<DeployProblem, "code" | "message">;

const isUnder = (file: string, mount: string): boolean =>
  posix.normalize(file).startsWith(posix.join(mount, "/"));

const lost = (unit: DeployUnit, why: string): Found => ({
  code: "deploy.sqlite-without-volume",
  message: `the application stores in SQLite and ${unit.name} ${why}: a restart begins with an empty file — its executions, leases, fenced effects and costs are gone, and an effect already made can be made again`,
});

/** The file the instance opens, as far as the manifest and the source say it. */
const pathOf = (file: SqliteFile, storage: DeployStorage): string | undefined => {
  if ("path" in file) return file.path;
  return "variable" in file ? storage.environment.get(file.variable) : undefined;
};

/** Why it is not known whether the file is on the volume. */
function unknownOf(file: SqliteFile | undefined, path: string | undefined): string {
  if (path !== undefined) return `its path (${path}) is relative to the image's working directory`;
  return file !== undefined && "variable" in file
    ? `the manifest gives no value of ${file.variable}, which names it`
    : "the application does not say where it is";
}

/** Whether the database outlives the pod: a claim is mounted, and the file is on it. */
function keepsItsFile(unit: DeployUnit, file: SqliteFile | undefined): Found | undefined {
  const { storage } = unit;
  if (storage === undefined)
    return lost(unit, "runs on a platform with no disk that outlives an instance");
  if (file !== undefined && "isTemporary" in file)
    return lost(unit, "keeps it in a temporary file");
  if (storage.mounts.length === 0) return lost(unit, "mounts no persistent volume");
  const path = file === undefined ? undefined : pathOf(file, storage);
  if (path === undefined || !posix.isAbsolute(path))
    return {
      code: "deploy.sqlite-path-unknown",
      message: `${unit.name} mounts a persistent volume at ${storage.mounts.join(", ")}, and whether the SQLite file is on it is not checked: ${unknownOf(file, path)}`,
    };
  return storage.mounts.some((mount) => isUnder(path, mount))
    ? undefined
    : lost(unit, `keeps it at ${path}, outside its volume (${storage.mounts.join(", ")})`);
}

const overlaps = (unit: DeployUnit): Found | undefined =>
  unit.storage?.overlapsOnUpdate === true
    ? {
        code: "deploy.sqlite-rolling-update",
        message: `the application stores in SQLite, a file of one instance, and an update of ${unit.name} starts the new pod beside the old one: set strategy.type to Recreate`,
      }
    : undefined;

const isWide = (unit: DeployUnit): boolean => (unit.maxReplicas ?? unit.minReplicas ?? 1) > 1;

function sharedProblem(pods: readonly DeployUnit[]): DeployProblem | undefined {
  const wide = pods.find(isWide);
  const found = wide ?? pods[1];
  if (found === undefined) return undefined;
  return {
    code: "deploy.sqlite-shared-across-pods",
    severity: DeploySeverity.Error,
    file: found.file,
    message:
      wide === undefined
        ? "the application stores in SQLite, a file of one instance, and the manifests run more than one workload"
        : `the application stores in SQLite, a file of one instance, and ${wide.name} may run ${String(wide.maxReplicas)} replicas`,
  };
}

/** R2: a SQLite file is one instance's own, on a volume that outlives it, and never two pods' at once. */
export function sqliteProblems(
  pods: readonly DeployUnit[],
  facts: DeployFacts,
): readonly DeployProblem[] {
  if (facts.backend !== "sqlite") return [];
  const own = pods.flatMap((unit) =>
    [keepsItsFile(unit, facts.sqliteFile), overlaps(unit)].flatMap((found) =>
      found === undefined
        ? []
        : [
            {
              ...found,
              file: unit.file,
              severity:
                found.code === "deploy.sqlite-path-unknown"
                  ? DeploySeverity.Warning
                  : DeploySeverity.Error,
            },
          ],
    ),
  );
  const shared = sharedProblem(pods);
  return shared === undefined ? own : [shared, ...own];
}
