import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { areaOf, fail, type PolicyScanOptions } from "./policy-area.js";
import { gitListOf, walkOf } from "./policy-git.js";

/**
 * The files of the project's policy area (#1466, decision 113, ADR-0038): every file of the project
 * outside a fixed set of working directories (code, tests, suites), ephemeral output and secrets — path to
 * the sha256 of its bytes. No file is read as code: a config the test runner loads, a lockfile, a script,
 * a CI definition are in the digest because they are files, not because anything understood them. A link
 * in the area, a name the scan cannot say and a git that cannot list the files fail closed.
 */

export type { PolicyScanOptions } from "./policy-area.js";

/** `\r\n` and `\r` as `\n` in a text file, byte for byte otherwise; a file with a zero byte is binary, kept as it is. */
function digestOf(bytes: Buffer): string {
  const text = bytes.includes(0)
    ? bytes
    : Buffer.from(bytes.toString("latin1").replace(/\r\n?/gu, "\n"), "latin1");
  return createHash("sha256").update(text).digest("hex");
}

/** A tracked file in output the area leaves out is code a run could load: refused, unless `policy.include` takes it in. */
function refuseTrackedOutput(area: ReturnType<typeof areaOf>, path: string): void {
  if (area.isOutput(path) && !area.isForced(path))
    throw fail(path, "a tracked file in a folder the policy area leaves out as output");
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
 * or an entry that is neither file nor folder in the area is a `SurfaceError`, so is a git that cannot list.
 */
export function policyFilesOf(
  root: string,
  gates: unknown,
  options: PolicyScanOptions = {},
): Record<string, string> {
  const area = areaOf(root, gates, options);
  const git = gitListOf(root);
  const listed = git?.all ?? walkOf(root, area.isIn, area.hasInclude);
  const digests: Record<string, string> = {};
  for (const path of listed.map((one) => one.split(sep).join("/")).sort()) {
    // an untracked file there is output; a tracked one is code of the project that a run could load: never silently left out
    if (git?.tracked.has(path) === true) refuseTrackedOutput(area, path);
    if (!area.isIn(path)) continue;
    const digest = fileDigestOf(root, path);
    if (digest !== undefined) digests[path] = digest;
  }
  return digests;
}
