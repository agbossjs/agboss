import { existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { commandLineOf } from "../cli/command-line.js";
import { coverageOf } from "../analysis/test-coverage.js";
import { testFilesOf } from "../analysis/test-files.js";
import { closestName } from "../cli/did-you-mean.js";
import { CliError } from "../cli/errors.js";
import { openProjectSource } from "../cli/project-source.js";
import { matchesOf, targetsOf } from "../targets/component-targets.js";

/**
 * The tests a `agboss test <target…>` runs (#1625): a target that is a file, a folder or a glob goes to the runner
 * as it is; any other is a component or workflow name (kebab-case or class name) read from the source and
 * resolved to the tests that cover it (`coverageOf`, `$0`).
 */

const GLOB = /[*?{}[\]]/;

/** The folder of the nearest `package.json` from `dir` up, else `fallback`. */
function rootFrom(dir: string, fallback: string): string {
  if (existsSync(join(dir, "package.json"))) return dir;
  return dirname(dir) === dir ? fallback : rootFrom(dirname(dir), fallback);
}

/** The folder of the nearest `package.json` from `cwd`: the project's root. */
export function projectRootOf(cwd: string): string {
  return rootFrom(resolve(cwd), resolve(cwd));
}

const posix = (path: string): string => path.split(sep).join("/");

/** What the runner is given. */
export interface ResolvedTargets {
  /** The filters for the runner, relative to the root: the files and globs named, and the covering tests found. */
  readonly filters: readonly string[];
}

/** The project's components and what covers them, read from the application's source once. */
interface Known {
  readonly coverage: ReturnType<typeof coverageOf>;
  readonly names: ReturnType<typeof targetsOf>;
}

function knownIn(root: string, applicationFile: string): Known {
  const start = posix(relative(root, applicationFile));
  const tests = testFilesOf(root);
  const project = openProjectSource({ root, files: [start, ...tests] });
  return { coverage: coverageOf(project, start, tests), names: targetsOf(project) };
}

/** The tests that cover the component or workflow `typed` names: `test.target-not-found` when it names none, `test.missing` when a match has no test. */
function testsOfName(known: Known, typed: string): readonly string[] {
  const found = matchesOf(known.names, typed);
  if (found.length === 0) {
    const closest = closestName(
      typed,
      known.names.flatMap((name) => [name.name, name.className]),
    );
    throw new CliError(
      "usage",
      "test.target-not-found",
      `${typed} is no file, glob, component or workflow of the application`,
      closest === undefined ? {} : { hint: `did you mean ${closest}?`, details: { closest } },
    );
  }
  return found.flatMap((target) => {
    const row = known.coverage.find(
      (entry) => entry.file === target.file && entry.className === target.className,
    );
    if (row === undefined || row.tests.length === 0)
      throw new CliError("gate", "test.missing", `${target.className} has no test that covers it`, {
        nextCommand: commandLineOf("generate test", [target.file]),
      });
    return row.tests;
  });
}

/**
 * The runner's filters for `typed`. `applicationFile` is read only when a target is a name. A component with no
 * test is `test.missing` (exit 7), a target that is nothing is `test.target-not-found` (exit 2).
 */
export function resolveTargets(
  root: string,
  cwd: string,
  typed: readonly string[],
  applicationFile: () => string,
): ResolvedTargets {
  let known: Known | undefined;
  const filters = typed.flatMap((one) => {
    if (GLOB.test(one) || existsSync(resolve(cwd, one)))
      return [posix(relative(root, resolve(cwd, one)))];
    known ??= knownIn(root, applicationFile());
    return testsOfName(known, one);
  });
  return { filters: [...new Set(filters)] };
}
