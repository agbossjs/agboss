import { readdirSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import ts from "typescript";
import { strictConfigOf } from "./source-config.js";

export { SourceConfigError, type SourceConfigFailure } from "./source-config.js";

/**
 * The source analysis every static check reads (#997, wave 1a): a project's TypeScript sources
 * opened as one program — read, never run. The effect check (#1459), the statelessness check
 * (#1460), the component source digest (#1466) and the build manifests (#863, #1461) are built on
 * it, so none of them parses the project again or invents its own idea of "in the project".
 */

/** How a project is opened. */
export interface SourceProjectOptions {
  /** The project's root directory: every path the analysis tells is POSIX and relative to it. */
  readonly root: string;
  /** The `tsconfig` to take compiler options and files from, relative to `root`; default `tsconfig.json` when present. */
  readonly tsconfig?: string;
  /** The files to start from, relative to `root`; default: the `tsconfig`'s, else every `.ts` under `root`. */
  readonly files?: readonly string[];
  /**
   * Fail closed (a digest a trust decision stands on): the project's own `tsconfig` (the one named, else the one in `root`, never one
   * above it) has to be there, be read and be parsed, else a `SourceConfigError`; left out, a missing or unreadable one reads as an
   * empty config and the compiler's defaults, for the checks that only warn.
   */
  readonly requireConfig?: boolean;
}

/** A project's sources: its program, its checker and which files are its own. */
export interface SourceProject {
  readonly root: string;
  readonly program: ts.Program;
  readonly checker: ts.TypeChecker;
  readonly options: ts.CompilerOptions;
  readonly host: ts.ModuleResolutionHost;
  /** The project's own sources (no `node_modules`, no declaration files), POSIX relative to `root`, sorted. */
  readonly files: readonly string[];
  /** The source file at a project path; undefined for none. */
  readonly sourceFile: (path: string) => ts.SourceFile | undefined;
  /** The project path of a source file; undefined for a file that is not the project's own. */
  readonly pathOf: (file: ts.SourceFile) => string | undefined;
}

const DEFAULT_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  experimentalDecorators: true,
  skipLibCheck: true,
  noEmit: true,
  types: [],
};

const isSkipped = (name: string): boolean =>
  name === "node_modules" || name === "dist" || name.startsWith(".");

/** Every `.ts` source under `dir`, absolute. */
function walk(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (isSkipped(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, found);
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) found.push(path);
  }
  return found;
}

/** The compiler options and root files of the `tsconfig` at `path`, else the defaults; strictly, none of that is guessed. */
function configOf(
  root: string,
  path: string | undefined,
  required: boolean,
): Pick<ts.ParsedCommandLine, "options" | "fileNames"> {
  if (required) return strictConfigOf(root, path ?? "tsconfig.json");
  const found =
    path === undefined
      ? ts.findConfigFile(root, (file) => ts.sys.fileExists(file))
      : resolve(root, path);
  if (found === undefined) return { options: DEFAULT_OPTIONS, fileNames: walk(root) };
  // a file that cannot be read, or is no JSON, reads as an empty config: the compiler says so in its diagnostics
  const { config } = ts.readConfigFile(found, (file) => ts.sys.readFile(file)) as {
    config: object;
  };
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, dirname(found), undefined, found);
  return { ...parsed, options: { ...parsed.options, noEmit: true } };
}

/** The path of `name` from `root`, POSIX. */
export const fromRoot = (root: string, name: string): string =>
  relative(root, name).split("\\").join("/");

/** Whether a POSIX path from the root lies outside it, or under a `node_modules`. */
export const isOutside = (path: string): boolean =>
  isAbsolute(path) || path.startsWith("..") || path.split("/").includes("node_modules");

/** The name of a declaration file: `a.d.ts`, `a.d.mts`, `a.d.cts`. */
const DECLARATION_FILE = /\.d\.[cm]?ts$/;

/** Whether a file is a TypeScript source (not a declaration) outside `root` or under `node_modules`. */
function isForeignSource(root: string, name: string): boolean {
  if (DECLARATION_FILE.test(name) || !/\.[cm]?tsx?$/.test(name)) return false;
  return isOutside(fromRoot(root, name));
}

/** The compiler options a parsed and bound source file depends on (the compiler's own list, plus `strict`; the target is in the file's own parse options). */
const FILE_AFFECTING: readonly (keyof ts.CompilerOptions)[] = [
  "module",
  "jsx",
  "importHelpers",
  "alwaysStrict",
  "strict",
  "noFallthroughCasesInSwitch",
  "moduleResolution",
  "jsxImportSource",
  "allowUnusedLabels",
  "allowUnreachableCode",
  "moduleDetection",
];

/**
 * Every source file a program of this process parsed, by its name and what its parse depends on,
 * kept with the text it was parsed from — what a language service's document registry does. A file
 * whose text is the same is not parsed (nor bound) again: the lib and `@types/node` are ~3 MB of
 * declarations against a few kB of a project's own source, and a process that opens several
 * programs (`agboss check` run in-process by the tests, the framework's own fixtures) would parse
 * them on every check (#1460). A file whose text changed is parsed again and replaces its entry.
 */
const PARSED = new Map<string, { readonly text: string; readonly file: ts.SourceFile }>();

function parsedKey(
  name: string,
  options: ts.CompilerOptions,
  file: ts.ScriptTarget | ts.CreateSourceFileOptions,
): string {
  const settings = FILE_AFFECTING.map((key) => options[key]);
  // the version a file is parsed for, alone or with the format of its module and how its comments are read
  return JSON.stringify([name, settings, file]);
}

/** A compiler host that never parses a foreign source, and parses any other file once per text. */
function hostOf(root: string, options: ts.CompilerOptions): ts.CompilerHost {
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (name, file, onError) => {
    // a source outside the project (a sibling package's, a dependency's) is never analysed: it is
    // not parsed either, which keeps a project that imports a framework from its sources cheap
    if (isForeignSource(root, name)) return undefined;
    const text = host.readFile(name);
    if (text === undefined) {
      onError?.(`cannot read ${name}`);
      return undefined;
    }
    const key = parsedKey(name, options, file);
    const known = PARSED.get(key);
    if (known?.text === text) return known.file;
    const parsed = ts.createSourceFile(name, text, file, true);
    PARSED.set(key, { text, file: parsed });
    return parsed;
  };
  return host;
}

/** Whether a file is the project's own source, as `pathOf` tells it: inside `root`, not under `node_modules`, not a declaration file. */
const isOwnSource = (root: string, name: string): boolean =>
  !DECLARATION_FILE.test(name) && !isOutside(fromRoot(root, name));

/** The module specifiers a text writes, read without parsing it. */
const specifiersIn = (text: string): readonly string[] =>
  ts.preProcessFile(text, true, true).importedFiles.map((one) => one.fileName);

/**
 * Every module specifier written in the project's own sources the start files reach, read without
 * parsing them (`ts.preProcessFile`) and resolved as the import graph resolves them — every import,
 * re-export, `import type`, dynamic `import("…")` and `require("…")`, so what the source analysis
 * reaches is in it. A check that needs only a project that imports something asks this first and
 * opens no program for one that does not (#1460): parsing, binding and checking a project costs
 * ten times more.
 */
export function reachedSpecifiers(options: SourceProjectOptions): ReadonlySet<string> {
  const root = resolve(options.root);
  const config = configOf(root, options.tsconfig, options.requireConfig === true);
  const starts = options.files?.map((file) => resolve(root, file)) ?? config.fileNames;
  const cache = ts.createModuleResolutionCache(root, (name) => name, config.options);
  const found = new Set<string>();
  const seen = new Set(starts);
  for (const file of seen) {
    const text = ts.sys.readFile(file);
    if (text === undefined) continue;
    for (const fileName of specifiersIn(text)) {
      found.add(fileName);
      const resolved = ts.resolveModuleName(
        fileName,
        file,
        config.options,
        ts.sys,
        cache,
      ).resolvedModule;
      const next = resolved?.resolvedFileName;
      if (next !== undefined && isOwnSource(root, next)) seen.add(next);
    }
  }
  return found;
}

/** Opens the project at `root`. */
export function openSourceProject(options: SourceProjectOptions): SourceProject {
  const root = resolve(options.root);
  const config = configOf(root, options.tsconfig, options.requireConfig === true);
  const roots = options.files?.map((file) => resolve(root, file)) ?? config.fileNames;
  const host = hostOf(root, config.options);
  const program = ts.createProgram({ rootNames: roots, options: config.options, host });
  const pathOf = (file: ts.SourceFile): string | undefined => {
    const path = fromRoot(root, file.fileName);
    const own = !isOutside(path) && !file.isDeclarationFile;
    return own && !program.isSourceFileFromExternalLibrary(file) ? path : undefined;
  };
  const files = program
    .getSourceFiles()
    .flatMap((file) => pathOf(file) ?? [])
    .sort();
  return {
    root,
    program,
    // the checker binds and merges every file's declarations: made on the first look only
    get checker(): ts.TypeChecker {
      return program.getTypeChecker();
    },
    options: config.options,
    host,
    files,
    sourceFile: (path) => program.getSourceFile(resolve(root, path)),
    pathOf,
  };
}
