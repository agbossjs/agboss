import { createHash } from "node:crypto";
import { featureVersionsOf, treeSources } from "../features/feature-versions.js";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { skillsSourceOf } from "../skills/source.js";
import type { BaselineRuntime } from "./baseline-compact.js";

/**
 * What a baseline's run was made on besides the surfaces (#863, decisions 40 and 80 of #1453): the
 * `@agboss/core` the project resolves and the digest of its lockfile. A dependency bump changes what the
 * agents do, yet it must never ask for a signature, so neither is in a surface: `eval run --affected` and the
 * eval cache's key read them from here.
 */

const LOCKFILES = [
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
];

/**
 * Every lockfile of every kind from `root` up to the top of the repository (the folder with a `.git`; the filesystem's
 * root when there is none), the nearest first. A copy of an old lockfile placed in the project hides nothing: the
 * repository's own is read too.
 */
function lockfilesOf(root: string): string[] {
  const found: string[] = [];
  for (let dir = root; ; dir = dirname(dir)) {
    found.push(...LOCKFILES.map((name) => join(dir, name)).filter((path) => existsSync(path)));
    if (existsSync(join(dir, ".git")) || dirname(dir) === dir) return found;
  }
}

/** The digest of a lockfile's text with the line ends of every OS read as one, so Windows and Linux agree. */
function lockfileDigestOf(path: string): string {
  const text = readFileSync(path, "utf8").replaceAll("\r\n", "\n");
  return createHash("sha256").update(text).digest("hex");
}

/** One lockfile's digest as it is; several (by folder and name, so a copy and the original differ from either alone) as one. */
function lockfilesDigestOf(root: string, paths: readonly string[]): string {
  const digests = paths.map(lockfileDigestOf);
  if (digests.length === 1) return String(digests[0]);
  const lines = paths.map((path, at) => `${relative(root, path)}\n${String(digests[at])}`);
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

/** The version of every decision feature the project's sources define, read as data (#1703); none where it defines none. */
function featuresPartOf(root: string): Pick<BaselineRuntime, "features"> {
  const hashes = Object.fromEntries(
    [...featureVersionsOf(treeSources(root)).versions].map(([id, one]) => [id, one.hash]),
  );
  return Object.keys(hashes).length === 0 ? {} : { features: hashes };
}

/** The runtime identity of the project at `root`; a part it cannot read is left out, never guessed. */
export function runtimeIdentityOf(root: string): BaselineRuntime {
  const coreVersion = skillsSourceOf(root)?.version;
  const lockfiles = lockfilesOf(root);
  return {
    ...(coreVersion === undefined ? {} : { coreVersion }),
    ...(lockfiles.length === 0 ? {} : { lockfileDigest: lockfilesDigestOf(root, lockfiles) }),
    ...featuresPartOf(root),
  };
}
