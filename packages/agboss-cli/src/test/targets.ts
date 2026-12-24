import { existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { commandLineOf } from "../cli/command-line.js";
import { coverageOf } from "../analysis/test-coverage.js";
import { testFilesOf } from "../analysis/test-files.js";
import { closestName } from "../cli/did-you-mean.js";
import { CliError } from "../cli/errors.js";
import { openProjectSource } from "../cli/project-source.js";
import { matchesOf, targetsOf, type ComponentTarget } from "../targets/component-targets.js";

/**
 * The tests a `agboss test <target…>` runs (#1625): a target that is a file, a folder or a glob goes to the runner
 * as it is; any other is a component or workflow name (kebab-case or class name) read from the source and
 * resolved to the tests that cover it (`coverageOf`, `$0`). A workflow with none is itself the target under
 * `--fuzz` / `--chaos`: those proofs need no test (`run-proofs.ts`).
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
  /** The workflows named that no test covers, for the proofs that need none. */
  readonly untested: readonly ComponentTarget[];
  /** The workflows named that tests cover: proved directly when those tests make no proof of their own. */
  readonly tested: readonly ComponentTarget[];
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

/** What one name resolves to: the tests that cover its matches, and the workflows among them, with a test and without. */
interface Named {
  readonly tests: readonly string[];
  readonly tested: readonly ComponentTarget[];
  readonly untested: readonly ComponentTarget[];
}

/**
 * The tests that cover the component or workflow `typed` names: `test.target-not-found` when it names none,
 * `test.missing` when a match has no test — unless it is a workflow and `isProving`.
 */
function named(known: Known, typed: string, isProving: boolean): Named {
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
  const testsOf = (target: ComponentTarget): readonly string[] =>
    known.coverage.find(
      (entry) => entry.file === target.file && entry.className === target.className,
    )?.tests ?? [];
  const untested = found.filter((target) => testsOf(target).length === 0);
  const missing = untested.find((target) => !isProving || target.decorator !== "Workflow");
  if (missing !== undefined)
    throw new CliError("gate", "test.missing", `${missing.className} has no test that covers it`, {
      nextCommand: commandLineOf("generate test", [missing.file]),
    });
  const tested = found.filter(
    (target) => target.decorator === "Workflow" && !untested.includes(target),
  );
  return { tests: found.flatMap(testsOf), tested, untested };
}

/**
 * The runner's filters for `typed`. `applicationFile` is read only when a target is a name. A component with no
 * test is `test.missing` (exit 7), a target that is nothing is `test.target-not-found` (exit 2). With `isProving`
 * (`--fuzz`, `--chaos`) a workflow with no test is not missing one: it is in `untested`.
 */
export function resolveTargets(
  root: string,
  cwd: string,
  typed: readonly string[],
  applicationFile: () => string,
  isProving = false,
): ResolvedTargets {
  let known: Known | undefined;
  const resolved = typed.map((one): Named => {
    if (GLOB.test(one) || existsSync(resolve(cwd, one)))
      return { tests: [posix(relative(root, resolve(cwd, one)))], tested: [], untested: [] };
    known ??= knownIn(root, applicationFile());
    return named(known, one, isProving);
  });
  return {
    filters: [...new Set(resolved.flatMap((one) => one.tests))],
    untested: [...new Set(resolved.flatMap((one) => one.untested))],
    tested: [...new Set(resolved.flatMap((one) => one.tested))],
  };
}
