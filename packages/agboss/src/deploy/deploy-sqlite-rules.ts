import { posix } from "node:path";
import {
  DeploySeverity,
  type DeployFacts,
  type DeployProblem,
  type DeployStorage,
  type DeployUnit,
  type SqliteFile,
} from "./deploy-model.js";

type Found = Pick<DeployProblem, "code" | "message" | "severity">;

const lost = (unit: DeployUnit, why: string): Found => ({
  code: "deploy.sqlite-without-volume",
  severity: DeploySeverity.Error,
  message: `the application stores in SQLite and ${unit.name} ${why}: a restart begins with an empty file — its executions, leases, fenced effects and costs are gone, and an effect already made can be made again`,
});

const unknown = (unit: DeployUnit, why: string): Found => ({
  code: "deploy.sqlite-path-unknown",
  severity: DeploySeverity.Unverified,
  message: `whether the SQLite file of ${unit.name} is on its persistent volume is not known: ${why}`,
});

/** The file the instance opens, an absolute path, or what is wrong with it. */
function fileOf(unit: DeployUnit, file: SqliteFile | undefined, storage: DeployStorage) {
  if (file === undefined) return unknown(unit, "the application does not say where it is");
  if ("isTemporary" in file) return lost(unit, "keeps it in a temporary file");
  const path = "path" in file ? file.path : storage.environment.get(file.variable);
  if (path === undefined)
    return unknown(
      unit,
      // prettier-ignore
      `the manifest gives no value of ${"variable" in file ? file.variable :
        // Stryker disable next-line StringLiteral: path === undefined after line 28 guarantees "variable" in file
        ""}, which names it`,
    );
  if (posix.isAbsolute(path)) return posix.normalize(path);
  if (storage.workingDir !== undefined && posix.isAbsolute(storage.workingDir))
    return posix.join(storage.workingDir, path);
  return {
    code: "deploy.sqlite-path-relative",
    severity: DeploySeverity.Error,
    message: `the SQLite file of ${unit.name} is at ${path}, relative to a working directory that the manifest does not say: give an absolute path on the volume, or the container's workingDir`,
  };
}

/** Whether the database outlives the pod: the innermost mount that covers the file is a claim the container writes to. */
function keepsItsFile(unit: DeployUnit, sqliteFile: SqliteFile | undefined): Found | undefined {
  const { storage } = unit;
  if (storage === undefined)
    return lost(unit, "runs on a platform with no disk that outlives an instance");
  const kept = storage.mounts.filter(({ keeps }) => keeps !== false);
  if (kept.length === 0) return lost(unit, "mounts no persistent volume it can write to");
  const file = fileOf(unit, sqliteFile, storage);
  if (typeof file !== "string") return file;
  const mounts = storage.mounts.map((mount) => ({ ...mount, path: posix.join(mount.path, "/") }));
  if (mounts.some(({ path }) => path === `${file}/`))
    return lost(unit, `mounts the file ${file} alone, without the journal SQLite writes beside it`);
  const [innermost] = mounts
    .filter(({ path }) => file.startsWith(path))
    .sort((one, other) => other.path.length - one.path.length);
  if (innermost === undefined)
    return lost(
      unit,
      `keeps it at ${file}, outside its volume (${kept.map(({ path }) => path).join(", ")})`,
    );
  const where = `${innermost.what} mounted at ${innermost.path}`;
  if (innermost.keeps === undefined) return unknown(unit, `${file} is on ${where}`);
  return innermost.keeps ? undefined : lost(unit, `keeps it at ${file}, on ${where}`);
}

const overlaps = (unit: DeployUnit): Found | undefined =>
  unit.storage?.overlapsOnUpdate === true
    ? {
        code: "deploy.sqlite-rolling-update",
        severity: DeploySeverity.Error,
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
      found === undefined ? [] : [{ ...found, file: unit.file }],
    ),
  );
  const shared = sharedProblem(pods);
  return shared === undefined ? own : [shared, ...own];
}
