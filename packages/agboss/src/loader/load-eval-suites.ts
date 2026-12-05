import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { applicationDeclarationOf } from "../application/application.js";
import { startsOfApplication } from "../application/application-starts.js";
import type { Class } from "../components/injection.js";
import { evalSuiteOf } from "../eval/suite/eval-suite.decorator.js";
import { loadDatasetCases } from "./eval-datasets.js";
import { registerTypeScript } from "./typescript.js";
import { lazyLoad } from "../infrastructure/clock.js";

/**
 * The eval suites of an application (#396 PR 2): every `eval-suites/*.eval-suite.ts` under the
 * folder of its `@Application` file (any depth; `node_modules` and dot folders skipped), each
 * module's exported `@EvalSuite` classes whose start is one of the application's (a suite of another
 * application in the same folder is its own; a suite of one node, #862, belongs to the application
 * whose folder holds it), in file order — also the `eval-suites/` folder at the project's root (the
 * nearest folder with a `package.json` above the application file), in file order — what `agboss eval run --suite <name>`
 * chooses from and `agboss check` checks.
 */

/** One suite found: its file, its class and its `name`. */
export interface FoundEvalSuite {
  readonly file: string;
  readonly suite: Class;
  readonly name: string;
}

const SUITE_FILE = /\.eval-suite\.(ts|mts|js|mjs)$/;
const SUITE_FOLDER = "eval-suites";

const isSkipped = (name: string): boolean => name === "node_modules" || name.startsWith(".");

/** The suite files under `dir`, sorted. */
function suiteFilesIn(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (isSkipped(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...suiteFilesIn(path));
    else if (basename(dir) === SUITE_FOLDER && SUITE_FILE.test(entry.name)) files.push(path);
  }
  return files;
}

/** The exported suites of one module. */
async function suitesOf(file: string, starts: ReadonlySet<Class>): Promise<FoundEvalSuite[]> {
  const module = (await lazyLoad(import(pathToFileURL(file).href))) as Readonly<
    Record<string, unknown>
  >;
  return [...new Set(Object.values(module))].flatMap((value) => {
    if (typeof value !== "function") return [];
    const meta = evalSuiteOf(value as Class);
    // a suite of one node has no start to tell its application by (#862): it is the application's whose folder holds it
    if (meta === undefined || (meta.start !== undefined && !starts.has(meta.start))) return [];
    loadDatasetCases(value as Class, file, projectRootOf(dirname(file)));
    return [{ file, suite: value as Class, name: meta.name }];
  });
}

/** The nearest folder at or above `from` with a `package.json`: the project; `from` itself when there is none. */
function projectRootOf(from: string): string {
  for (let dir = from; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return dir;
    if (dirname(dir) === dir) return from;
  }
}

/** The suite files of the `eval-suites/` folder at the project's root, when it is not under the application's folder. */
function projectRootSuiteFiles(applicationRoot: string): string[] {
  let dir = applicationRoot;
  while (!existsSync(join(dir, "package.json"))) {
    const parent = dirname(dir);
    if (parent === dir) return [];
    dir = parent;
  }
  const folder = join(dir, SUITE_FOLDER);
  const isInside = !relative(applicationRoot, folder).startsWith("..");
  return isInside || !existsSync(folder) ? [] : suiteFilesIn(folder);
}

/**
 * The suite files of an application whose folder is `root`: the `eval-suites/` folders under it and the one at the project's
 * root. A gate that loads none of the project's code finds the suites by the same rule (#1467).
 */
export const evalSuiteFilesOf = (root: string): readonly string[] => [
  ...new Set([...suiteFilesIn(root), ...projectRootSuiteFiles(root)]),
];

/** Every suite of the application; none when its file is not known (a class built in a test). */
export async function loadEvalSuites(
  application: Class,
  options: { readonly typescript?: boolean } = {},
): Promise<readonly FoundEvalSuite[]> {
  const source = applicationDeclarationOf(application)?.source;
  if (source === undefined) return [];
  const root = dirname(source);
  if (!existsSync(root)) return [];
  const files = evalSuiteFilesOf(root);
  if (files.length > 0 && options.typescript !== false) await registerTypeScript();
  const starts = new Set(startsOfApplication(application).map((start) => start.component));
  const found: FoundEvalSuite[] = [];
  for (const file of files) found.push(...(await suitesOf(file, starts)));
  return found;
}
