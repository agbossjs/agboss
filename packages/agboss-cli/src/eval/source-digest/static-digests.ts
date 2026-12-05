import { lstatSync, realpathSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { evalSuiteFilesOf } from "@agboss/core/internal";
import { present } from "../../analysis/present.js";
import { componentsOf } from "../../analysis/components.js";
import { checkSuiteFiles } from "./suite-files.js";
import {
  openSourceProject,
  SourceConfigError,
  type SourceConfigFailure,
  type SourceProject,
} from "../../analysis/source-project.js";
import { digestJudges } from "./judge-digests.js";
import { opaqueOf } from "./opaque.js";
import { decoratorOptionsOf, stringOf, valueOf } from "./suite-options.js";
import { digestSuite, type SuiteSource } from "./suite-digests.js";
import { LIMITS, problemOf, type Run, type StaticDigests } from "./types.js";

export { deferralOf, sourceDigestOf, type SourceProblem, type StaticDigests } from "./types.js";

/**
 * The static source digests of a project (#1467, ADR-0038): the second hash the approvals of cases, suites and judges are held to.
 * The suites are found by the loader's own rule (`eval-suites/*.eval-suite.ts` under the application's folder and at the project's
 * root), read as TypeScript text, and digested — nothing is imported, required or run, and no data file is read through a symbolic
 * link or from outside the project. Whatever the analyzer cannot vouch for is a problem, never a quiet digest.
 */

const posix = (path: string): string => path.split("\\").join("/");

/** The suites of the files: a class decorated `@EvalSuite({ name: "…", … })`; a suite whose name is not written out is a problem. */
function suitesOf(run: Run, paths: ReadonlySet<string>): readonly SuiteSource[] {
  const found: SuiteSource[] = [];
  const names = new Set<string>();
  for (const component of run.components) {
    if (component.decorator !== "EvalSuite" || !paths.has(component.file)) continue;
    const options = decoratorOptionsOf(component.decoratorNode);
    const name = options === undefined ? undefined : stringOf(valueOf(options, "name"));
    if (name === undefined) {
      problemOf(
        run,
        component.file,
        `${component.className}: @EvalSuite is not called with an object literal that has a literal name, so its items are not known`,
      );
    } else if (names.has(name)) {
      problemOf(run, component.file, `two suites are named ${name}`);
    } else {
      names.add(name);
      found.push({
        component,
        // a suite with a name has options
        options: present(options),
        name,
        path: resolve(run.project.root, component.file),
      });
    }
  }
  return found;
}

/** Suite files that are links, or are not the project's, are refused: the loader would follow them, the digest does not. */
function refusedFiles(run: Run, files: readonly string[]): readonly string[] {
  return files.filter((file) => {
    const path = posix(relative(run.project.root, file));
    const reason = lstatSync(file).isSymbolicLink()
      ? "is a symbolic link"
      : path.startsWith("..")
        ? "is outside the project"
        : undefined;
    if (reason !== undefined) problemOf(run, path, `the suite file ${reason}`);
    return reason === undefined;
  });
}

/** The syntax errors of the files the digests read: a file that does not parse is not vouched for. */
function checkSyntax(run: Run): void {
  for (const path of [...run.files].sort()) {
    // every file the digests read is a file of the program
    const file = present(run.project.sourceFile(path));
    if (run.project.program.getSyntacticDiagnostics(file).length > 0)
      problemOf(run, path, "the file has syntax errors");
  }
}

function runOf(project: SourceProject, suiteFiles: ReadonlySet<string>): Run {
  const components = componentsOf(project);
  return {
    project,
    realRoot: realpathSync(project.root),
    problems: [],
    items: new Map(),
    dynamicSuites: new Map(),
    deferred: new Map(),
    components,
    opaque: opaqueOf(project, components, suiteFiles),
    files: new Set(),
    judgeDirs: new Map(),
  };
}

/** The options of a tsconfig that change how an import resolves: the runtime is not assumed to read them the same way. */
const RESOLUTION_OPTIONS = [
  "paths",
  "baseUrl",
  "moduleSuffixes",
  "customConditions",
  "rootDirs",
] as const;

/** What the whole project says that no suite file does: resolution options, and an @EvalSuite class that is in no suite file. */
function checkProject(run: Run, suiteFiles: ReadonlySet<string>): void {
  for (const option of RESOLUTION_OPTIONS)
    if (run.project.options[option] !== undefined)
      problemOf(
        run,
        "tsconfig.json",
        `${option} changes how imports resolve: the runtime is not assumed to resolve them the same way, so the closure is not vouched for`,
      );
  for (const one of run.components)
    if (one.decorator === "EvalSuite" && !suiteFiles.has(one.file))
      problemOf(
        run,
        one.file,
        `${one.className} is an @EvalSuite class outside the suite files: no suite digest covers it`,
      );
}

const refusedOutright = (file: string, message: string): StaticDigests => ({
  items: new Map(),
  dynamicSuites: new Map(),
  deferred: new Map(),
  problems: [{ file, message }],
});

/** What a project's config that cannot be taken says, by the code the gate reads it under, and what to do. */
const CONFIG_REFUSALS: Readonly<Record<SourceConfigFailure, string>> = {
  missing:
    "[source.tsconfig-missing] the project has no tsconfig.json at its root: add one, the options its code is read with are not known",
  unreadable:
    "[source.tsconfig-unreadable] the project's tsconfig.json cannot be read: the options its code is read with are not known",
  invalid:
    "[source.tsconfig-invalid] the project's tsconfig.json cannot be parsed: the options its code is read with are not known",
};

/** The project of the suites opened with its own tsconfig, or the refusal for one that cannot be taken. */
function openProject(root: string, files: readonly string[]): SourceProject | StaticDigests {
  try {
    return openSourceProject({
      root,
      tsconfig: "tsconfig.json",
      files: files.map((file) => relative(resolve(root), file)),
      requireConfig: true,
    });
  } catch (error) {
    if (!(error instanceof SourceConfigError)) throw error;
    return refusedOutright(error.file, `${CONFIG_REFUSALS[error.failure]} (${error.message})`);
  }
}

function digestsOf(input: {
  readonly root: string;
  readonly applicationFile: string;
}): StaticDigests {
  const files = evalSuiteFilesOf(dirname(input.applicationFile));
  if (files.length === 0)
    return { items: new Map(), dynamicSuites: new Map(), deferred: new Map(), problems: [] };
  if (files.length > LIMITS.suiteFiles)
    return refusedOutright(
      ".",
      `the project has ${String(files.length)} suite files, more than the ${String(LIMITS.suiteFiles)} the gate reads`,
    );
  // the compiler options are the project's own: a tsconfig above the checkout is not the checkout's, and one that is missing, cannot
  // be read or parsed is no reason to read the code with other options: the digest would cover something else
  const opened = openProject(input.root, files);
  if ("problems" in opened) return opened;
  const project = opened;
  const suiteFiles = new Set<string>();
  const run = runOf(project, suiteFiles);
  const kept = refusedFiles(run, files);
  const paths = kept.map((file) => posix(relative(project.root, file)));
  for (const path of paths) suiteFiles.add(path);
  checkProject(run, suiteFiles);
  checkSuiteFiles(run, paths);
  for (const suite of suitesOf(run, new Set(paths))) digestSuite(run, suite);
  digestJudges(run);
  if (run.files.size > LIMITS.closureFiles)
    problemOf(
      run,
      ".",
      `the suites reach ${String(run.files.size)} files, more than the ${String(LIMITS.closureFiles)} the gate reads`,
    );
  else checkSyntax(run);
  return {
    items: run.items,
    dynamicSuites: run.dynamicSuites,
    deferred: run.deferred,
    problems: run.problems,
  };
}

/**
 * The static digests of the project at `root` whose application is `applicationFile`. Whatever the analyzer cannot get through (a
 * tree nested past what it can walk, a file it cannot read) is a problem of the result, never an exception: the gate says exit 7.
 */
export function staticDigestsOf(input: {
  readonly root: string;
  readonly applicationFile: string;
}): StaticDigests {
  try {
    return digestsOf(input);
  } catch (error) {
    const kind = (error as Error).name;
    return refusedOutright(
      ".",
      `the analyzer failed (${kind}): the source of the suites cannot be digested`,
    );
  }
}
