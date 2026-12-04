import { lstatSync, realpathSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { evalSuiteFilesOf } from "@agboss/core/internal";
import { componentsOf } from "../../analysis/components.js";
import { openSourceProject, type SourceProject } from "../../analysis/source-project.js";
import { digestJudges } from "./judge-digests.js";
import { opaqueOf } from "./opaque.js";
import { decoratorOptionsOf, stringOf, valueOf } from "./suite-options.js";
import { digestSuite, type SuiteSource } from "./suite-digests.js";
import { problemOf, type Run, type StaticDigests } from "./types.js";

export { sourceDigestOf, type SourceProblem, type StaticDigests } from "./types.js";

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
  for (const component of componentsOf(run.project)) {
    if (component.decorator !== "EvalSuite" || !paths.has(component.file)) continue;
    const options = decoratorOptionsOf(component.decoratorNode);
    const name = options === undefined ? undefined : stringOf(valueOf(options, "name"));
    if (options === undefined || name === undefined) {
      problemOf(
        run,
        component.file,
        `${component.className}: @EvalSuite is not called with an object literal that has a literal name, so its items are not known`,
      );
    } else if (names.has(name)) {
      problemOf(run, component.file, `two suites are named ${name}`);
    } else {
      names.add(name);
      found.push({ component, options, name, path: resolve(run.project.root, component.file) });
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
    const file = run.project.sourceFile(path);
    if (file !== undefined && run.project.program.getSyntacticDiagnostics(file).length > 0)
      problemOf(run, path, "the file has syntax errors");
  }
}

const runOf = (project: SourceProject): Run => ({
  project,
  realRoot: realpathSync(project.root),
  problems: [],
  items: new Map(),
  dynamicSuites: new Map(),
  opaque: opaqueOf(project),
  files: new Set(),
  judgeDirs: new Map(),
});

/** The static digests of the project at `root` whose application is `applicationFile`. */
export function staticDigestsOf(input: {
  readonly root: string;
  readonly applicationFile: string;
}): StaticDigests {
  const files = evalSuiteFilesOf(dirname(input.applicationFile));
  const empty: StaticDigests = { items: new Map(), dynamicSuites: new Map(), problems: [] };
  if (files.length === 0) return empty;
  const project = openSourceProject({
    root: input.root,
    files: files.map((file) => relative(resolve(input.root), file)),
  });
  const run = runOf(project);
  const kept = refusedFiles(run, files);
  const paths = new Set(kept.map((file) => posix(relative(project.root, file))));
  for (const suite of suitesOf(run, paths)) digestSuite(run, suite);
  digestJudges(run);
  checkSyntax(run);
  return { items: run.items, dynamicSuites: run.dynamicSuites, problems: run.problems };
}
