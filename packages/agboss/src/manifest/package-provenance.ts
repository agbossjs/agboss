import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { compareCodePoints } from "../infrastructure/latest-by-step.js";
import { BuildCode, type BuildProblem } from "./build-error.js";
import type { PackageProvenanceSummary } from "./build-status.js";
import type { BuildManifest, PackageProvenance } from "./manifest-types.js";

/**
 * What start does with `packageProvenance` (#1485, ADR-0042): the gate verified the Sigstore provenance of
 * every `@agboss/*` package of the lockfile and sealed what it found; start compares the packages it runs
 * with to that, offline — it reads `package.json` files, no network and no key. A package of another version
 * than the sealed one, or one that is sealed, is not development-only and is not installed, is no attested
 * build. A development-only package (the CLI, pruned by `npm ci --omit=dev`) may be absent; when it is there
 * its version must match all the same.
 */

/** One sealed package, as start reads it. */
export type SealedPackage = PackageProvenance["packages"][string];

const STATUSES = new Set<unknown>(["verified", "overridden"]);
const TEXT_FIELDS = [
  "version",
  "integrity",
  "repository",
  "workflow",
  "commitHash",
  "transparencyLogEntry",
  "verifiedAt",
] as const;

const problem = (message: string): BuildProblem => ({
  code: BuildCode.PackageProvenance,
  message,
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether `name` is the name of a package of the scope. */
const isFrameworkName = (name: string): boolean => /^@agboss\/[a-z0-9][a-z0-9._-]*$/u.test(name);

/** Why a sealed entry is not one the gate writes; none when it is. */
function malformedOf(name: string, entry: unknown): string | undefined {
  if (!isFrameworkName(name))
    return `packageProvenance names "${name.slice(0, 60)}", which is no @agboss/* package`;
  if (!isRecord(entry)) return `packageProvenance of ${name} is not an entry`;
  const bad = TEXT_FIELDS.filter(
    (field) => typeof entry[field] !== "string" || entry[field] === "",
  );
  if (bad.length > 0) return `packageProvenance of ${name} lacks ${bad.join(", ")}`;
  if (typeof entry.developmentOnly !== "boolean")
    return `packageProvenance of ${name} lacks developmentOnly`;
  if (!STATUSES.has(entry.status)) return `packageProvenance of ${name} has a status of no kind`;
  if (entry.status === "overridden" && typeof entry.overrideReason !== "string")
    return `packageProvenance of ${name} is overridden with no reason`;
  return undefined;
}

/**
 * The version of `name` as Node would find it from `from`: the nearest `node_modules/<name>/package.json` up the
 * tree. `exports` does not hide a `package.json` from a file read, and a link (pnpm) is followed.
 */
export function installedVersionOf(name: string, from: string): string | undefined {
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    const file = path.join(dir, "node_modules", name, "package.json");
    if (existsSync(file)) return versionIn(file);
    if (path.dirname(dir) === dir) return undefined;
  }
}

/** The `version` a `package.json` states; undefined when the file is not one. */
function versionIn(file: string): string | undefined {
  try {
    // Stryker disable next-line StringLiteral: equivalent: with no encoding the file is read as a Buffer, which `JSON.parse` reads as the same text
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isRecord(parsed) && typeof parsed.version === "string" ? parsed.version : undefined;
  } catch {
    // not readable: no version
  }
  return undefined;
}

/** What differs between one sealed package and what is installed. */
function differenceOf(
  name: string,
  entry: SealedPackage,
  installed: string | undefined,
): BuildProblem[] {
  if (installed === undefined)
    return entry.developmentOnly
      ? []
      : [problem(`${name} is sealed as a dependency of the build and is not installed`)];
  return installed === entry.version
    ? []
    : [problem(`${name} is ${installed}, the build was attested with ${entry.version}`)];
}

/**
 * Every way the installed `@agboss/*` packages differ from `packageProvenance`; none when the manifest
 * seals none (a build the gate did not attest keeps it `null`). `core` is the running core's own version.
 */
export function packageProvenanceProblemsOf(
  manifest: BuildManifest,
  directory: string,
  core: string | undefined,
): BuildProblem[] {
  const sealed: unknown = manifest.packageProvenance;
  if (sealed === null || sealed === undefined) return [];
  if (!isRecord(sealed) || !isRecord(sealed.packages))
    return [problem("packageProvenance is not a table of packages")];
  return Object.entries(sealed.packages).flatMap(([name, entry]) => {
    const malformed = malformedOf(name, entry);
    if (malformed !== undefined) return [problem(malformed)];
    const installed = name === "@agboss/core" ? core : installedVersionOf(name, directory);
    return differenceOf(name, entry as SealedPackage, installed);
  });
}

/** The sealed packages as a sorted list for the log and the health report. */
export function provenanceSummaryOf(
  provenance: PackageProvenance | null,
): readonly PackageProvenanceSummary[] {
  if (provenance === null) return [];
  const entries = Object.entries(provenance.packages);
  // code units, not the locale: the sealed and the reported order are the same on every machine
  entries.sort(([left], [right]) => compareCodePoints(left, right));
  return entries.map(([name, entry]) => ({
    name,
    version: entry.version,
    status: entry.status,
    commitHash: entry.commitHash,
    ...(entry.overrideReason === undefined ? {} : { overrideReason: entry.overrideReason }),
  }));
}
