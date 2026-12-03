import { readdirSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import ts from "typescript";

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
function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (isSkipped(entry.name)) return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return walk(path);
    return /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts") ? [path] : [];
  });
}

/** The compiler options and root files of the `tsconfig` at `path`, else the defaults. */
function configOf(root: string, path: string | undefined): ts.ParsedCommandLine {
  const found =
    path === undefined
      ? ts.findConfigFile(root, (file) => ts.sys.fileExists(file))
      : resolve(root, path);
  const read =
    found === undefined ? undefined : ts.readConfigFile(found, (file) => ts.sys.readFile(file));
  if (found === undefined || read?.config === undefined)
    return { options: DEFAULT_OPTIONS, fileNames: walk(root), errors: [] };
  const parsed = ts.parseJsonConfigFileContent(
    read.config,
    ts.sys,
    dirname(found),
    undefined,
    found,
  );
  return { ...parsed, options: { ...parsed.options, noEmit: true } };
}

/** Whether a file is a TypeScript source (not a declaration) outside `root` or under `node_modules`. */
function isForeignSource(root: string, name: string): boolean {
  if (/\.d\.[cm]?ts$/.test(name) || !/\.[cm]?tsx?$/.test(name)) return false;
  const path = relative(root, name).split("\\").join("/");
  return isAbsolute(path) || path.startsWith("..") || path.split("/").includes("node_modules");
}

/** The compiler options a parsed and bound source file depends on (the compiler's own list, plus `strict`). */
const FILE_AFFECTING: readonly (keyof ts.CompilerOptions)[] = [
  "target",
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
  const parse =
    typeof file === "number"
      ? [file]
      : [file.languageVersion, file.impliedNodeFormat, file.jsDocParsingMode];
  return JSON.stringify([name, settings, parse]);
}

/** A compiler host that never parses a foreign source, and parses any other file once per text. */
function hostOf(root: string, options: ts.CompilerOptions): ts.CompilerHost {
  const host = ts.createCompilerHost(options, true);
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
function isOwnSource(root: string, name: string): boolean {
  const path = relative(root, name).split("\\").join("/");
  return (
    !/\.d\.[cm]?ts$/.test(name) &&
    !isAbsolute(path) &&
    !path.startsWith("..") &&
    !path.split("/").includes("node_modules")
  );
}

/** The specifiers each file was last read to write, with its text: a file read again unchanged is not scanned again. */
const SCANNED = new Map<
  string,
  { readonly text: string; readonly specifiers: readonly string[] }
>();

function specifiersIn(file: string, text: string): readonly string[] {
  const known = SCANNED.get(file);
  if (known?.text === text) return known.specifiers;
  const specifiers = ts.preProcessFile(text, true, true).importedFiles.map((one) => one.fileName);
  SCANNED.set(file, { text, specifiers });
  return specifiers;
}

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
  const config = configOf(root, options.tsconfig);
  const starts = options.files?.map((file) => resolve(root, file)) ?? config.fileNames;
  const cache = ts.createModuleResolutionCache(root, (name) => name, config.options);
  const found = new Set<string>();
  const seen = new Set(starts);
  for (const file of seen) {
    const text = ts.sys.readFile(file);
    if (text === undefined) continue;
    for (const fileName of specifiersIn(file, text)) {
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
  const config = configOf(root, options.tsconfig);
  const roots = options.files?.map((file) => resolve(root, file)) ?? config.fileNames;
  const host = hostOf(root, config.options);
  const program = ts.createProgram({ rootNames: roots, options: config.options, host });
  const pathOf = (file: ts.SourceFile): string | undefined => {
    const path = relative(root, file.fileName).split("\\").join("/");
    const own =
      !isAbsolute(path) &&
      !path.startsWith("..") &&
      !path.split("/").includes("node_modules") &&
      !file.isDeclarationFile;
    return own && !program.isSourceFileFromExternalLibrary(file)
      ? posix.normalize(path)
      : undefined;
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
