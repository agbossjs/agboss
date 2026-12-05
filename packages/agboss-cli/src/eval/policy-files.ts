import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { areaOf, fail } from "./policy-area.js";
import { gitListOf, walkOf } from "./policy-git.js";

/**
 * The files of the project's policy area (#1466, decision 113, ADR-0038): every file of the project
 * outside a fixed set of working directories (code, tests, suites), ephemeral output and secrets — path to
 * the sha256 of its bytes. No file is read as code: a config the test runner loads, a lockfile, a script,
 * a CI definition are in the digest because they are files, not because anything understood them. A link
 * in the area, a name the scan cannot say and a git that cannot list the files fail closed.
 */

/** The sha256 of a file's raw bytes: no normalisation (a lone CR and an LF stay different; CRLF churn is `.gitattributes`' job). */
const digestOf = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** A tracked file in output the area leaves out is code a run could load: refused, unless `policy.include` takes it in. */
function refuseTrackedOutput(area: ReturnType<typeof areaOf>, path: string): void {
  if (area.isOutput(path) && !area.isForced(path))
    throw fail(path, "a tracked file in a folder the policy area leaves out as output");
}

const secretFail = (path: string) => fail(path, "a secrets file tracked in git");

/** A tracked `.env` is a leak and a policy input at once: refused, never silently left out. */
function refuseTrackedSecret(area: ReturnType<typeof areaOf>, path: string): void {
  if (area.isSecret(path)) throw secretFail(path);
}

/** The digest of one listed path; none for one removed from the working tree (absent from the map, which is the change). */
function fileDigestOf(root: string, path: string): string | undefined {
  let stat;
  try {
    stat = lstatSync(join(root, path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw fail(path, "a file that cannot be read");
  }
  if (stat.isSymbolicLink()) throw fail(path, "a symbolic link in the policy area");
  if (!stat.isFile()) throw fail(path, "an entry in the policy area that is not a file");
  return digestOf(readFileSync(join(root, path)));
}

/**
 * The path to the sha256 of every file of the policy area of `root`, sorted by path (decision 113). A link
 * or an entry that is neither file nor folder in the area is a `SurfaceError`, so is a git that cannot list. In git, the files directly in each folder above the project up to the git top-level are in too, as `../x` (outside git the scan stops at the project root).
 */
export function policyFilesOf(root: string, gates: unknown): Record<string, string> {
  const area = areaOf(root, gates);
  const git = gitListOf(root);
  const listed = git?.all ?? walkOf(root, (folder) => area.hasInclude || !area.isOutput(folder));
  const digests: Record<string, string> = {};
  addAreaDigests(digests, root, area, git, listed);
  addAncestorDigests(digests, root, area, git);
  return digests;
}

type Area = ReturnType<typeof areaOf>;
type GitList = ReturnType<typeof gitListOf>;

/** The digest of each listed path that is in the area (a tracked output or secret there is refused). */
function addAreaDigests(
  digests: Record<string, string>,
  root: string,
  area: Area,
  git: GitList,
  listed: readonly string[],
): void {
  for (const path of listed.map((one) => one.split(sep).join("/")).sort()) {
    // an untracked file there is output; a tracked one is code of the project that a run could load: never silently left out
    if (git?.tracked.has(path) === true) {
      refuseTrackedOutput(area, path);
      refuseTrackedSecret(area, path);
    }
    if (!area.isIn(path)) continue;
    const digest = fileDigestOf(root, path);
    if (digest !== undefined) digests[path] = digest;
  }
}

/** Monorepo: what a config of the project can reach above it, not parsed — the files directly in each ancestor folder. */
function addAncestorDigests(
  digests: Record<string, string>,
  root: string,
  area: Area,
  git: GitList,
): void {
  // outside git the scan stops at the project root
  if (git === undefined) return;
  for (const path of git.ancestors.sort()) {
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (area.isSecret(name)) {
      if (git.trackedAncestors.has(path)) throw secretFail(path);
      continue;
    }
    const digest = fileDigestOf(root, path);
    if (digest !== undefined) digests[path] = digest;
  }
}
