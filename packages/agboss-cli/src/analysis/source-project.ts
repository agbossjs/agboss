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

/** Opens the project at `root`. */
export function openSourceProject(options: SourceProjectOptions): SourceProject {
  const root = resolve(options.root);
  const config = configOf(root, options.tsconfig);
  const roots = options.files?.map((file) => resolve(root, file)) ?? config.fileNames;
  const host = ts.createCompilerHost(config.options, true);
  // a source outside the project (a sibling package's, a dependency's) is never analysed: it is not
  // parsed either, which keeps a project that imports a framework from its sources cheap
  const read = host.getSourceFile.bind(host);
  host.getSourceFile = (name, ...rest) =>
    isForeignSource(root, name) ? undefined : read(name, ...rest);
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
    checker: program.getTypeChecker(),
    options: config.options,
    host,
    files,
    sourceFile: (path) => program.getSourceFile(resolve(root, path)),
    pathOf,
  };
}
