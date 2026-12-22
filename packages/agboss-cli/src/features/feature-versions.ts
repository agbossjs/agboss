import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFINE_FEATURES, featuresDefinedInText } from "../analysis/feature-literals.js";
import { CliError } from "../cli/errors.js";
import { runTrustedGit } from "../eval/policy-git.js";

/**
 * The versions of the decision features a project defines (#1703), by id: each `defineFeatures` set read as
 * data from the working tree or from a git ref. A feature's version is the core's own content hash.
 */

/** One feature as a tree defines it. */
export interface FeatureVersion {
  readonly hash: string;
  readonly file: string;
  readonly line: number;
}

/** What a tree holds of feature sets: the versions by id, and what could not be read as data. */
export interface FeatureVersions {
  readonly versions: ReadonlyMap<string, FeatureVersion>;
  readonly problems: readonly {
    readonly file: string;
    readonly line: number;
    readonly message: string;
  }[];
}

/** A source file and its text. */
export interface SourceText {
  readonly name: string;
  readonly text: string;
}

/** The versions of the features the sources define; an id two sets share is a problem, the first stays. */
export function featureVersionsOf(sources: readonly SourceText[]): FeatureVersions {
  const versions = new Map<string, FeatureVersion>();
  const problems: { file: string; line: number; message: string }[] = [];
  for (const source of [...sources].sort((left, right) => left.name.localeCompare(right.name))) {
    for (const defined of featuresDefinedInText(source.name, source.text)) {
      for (const problem of defined.problems) problems.push({ file: source.name, ...problem });
      for (const [id, hash] of Object.entries(defined.set?.hashes ?? {})) {
        if (versions.has(id)) {
          problems.push({
            file: source.name,
            line: defined.line,
            message: `feature "${id}" is defined twice`,
          });
          continue;
        }
        versions.set(id, { hash, file: source.name, line: defined.line });
      }
    }
  }
  return { versions, problems };
}

const SOURCES = ["--", "*.ts", "*.mts", "*.tsx"];

const listed = (output: string): string[] => output.split("\0").filter((name) => name !== "");

/** The files that mention `defineFeatures`; none where git finds none (it exits 1 for no match). */
const filesMentioning = (
  cwd: string,
  flags: readonly string[],
  tree: readonly string[],
): string[] => {
  try {
    return listed(
      runTrustedGit(cwd, ["grep", "-l", "-z", ...flags, DEFINE_FEATURES, ...tree, ...SOURCES]),
    );
  } catch {
    return [];
  }
};

/** The working tree's sources that define sets: tracked and untracked, ignored ones left out. */
export function treeSources(cwd: string): SourceText[] {
  return filesMentioning(cwd, ["--untracked"], [])
    .filter((name) => !name.endsWith(".d.ts"))
    .map((name) => ({ name, text: readFileSync(join(cwd, name), "utf8") }));
}

/** The sources of a git ref that define sets; a ref git does not know is an `Error` naming it. */
export function refSources(cwd: string, ref: string): SourceText[] {
  try {
    runTrustedGit(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  } catch {
    throw new CliError(
      "usage",
      "features.unknown-ref",
      `${ref} is not a commit, branch or tag of this repository`,
    );
  }
  return filesMentioning(cwd, [], [ref])
    .map((name) => name.slice(ref.length + 1))
    .filter((name) => !name.endsWith(".d.ts"))
    .map((name) => ({ name, text: runTrustedGit(cwd, ["show", `${ref}:${name}`]) }));
}
