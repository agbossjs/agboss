import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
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

/** The first lockfile at `root` or above it, the nearest folder first: a workspace's lockfile is at its repository's root. */
function lockfileOf(root: string): string | undefined {
  for (let dir = root; ; dir = dirname(dir)) {
    const found = LOCKFILES.map((name) => join(dir, name)).find((path) => existsSync(path));
    if (found !== undefined) return found;
    if (dirname(dir) === dir) return undefined;
  }
}

/** The digest of a lockfile's text with the line ends of every OS read as one, so Windows and Linux agree. */
function lockfileDigestOf(path: string): string {
  const text = readFileSync(path, "utf8").replaceAll("\r\n", "\n");
  return createHash("sha256").update(text).digest("hex");
}

/** The runtime identity of the project at `root`; a part it cannot read is left out, never guessed. */
export function runtimeIdentityOf(root: string): BaselineRuntime {
  const coreVersion = skillsSourceOf(root)?.version;
  const lockfile = lockfileOf(root);
  return {
    ...(coreVersion === undefined ? {} : { coreVersion }),
    ...(lockfile === undefined ? {} : { lockfileDigest: lockfileDigestOf(lockfile) }),
  };
}
