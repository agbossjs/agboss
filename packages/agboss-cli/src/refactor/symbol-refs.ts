import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import type { SourceProject } from "../analysis/source-project.js";
import { isOutside } from "../analysis/source-project.js";
import type { ComponentTarget } from "../targets/component-targets.js";
import type { VirtualWorkspace } from "./virtual-workspace.js";

/** One resolved reference to a component class symbol, found by the TypeScript language service (#1625). */
export interface SymbolReference {
  readonly file: string;
  readonly start: number;
  readonly end: number;
  readonly prefixText: string;
  readonly suffixText: string;
}

/**
 * Every reference to `target`'s class symbol across `project`'s files as `workspace` holds them. Uses
 * `ts.LanguageService.findRenameLocations`, so another workflow's class sharing the same bare name is never matched.
 */
export function findTargetReferences(
  project: SourceProject,
  workspace: VirtualWorkspace,
  target: ComponentTarget,
): readonly SymbolReference[] {
  const abs = (path: string): string => join(project.root, path);
  const files = project.files.map(abs);
  const textOf = (file: string): string | undefined => {
    if (!file.startsWith(`${project.root}/`)) return undefined;
    const path = file.slice(project.root.length + 1);
    return isOutside(path) ? undefined : workspace.read(path);
  };
  const host: ts.LanguageServiceHost = {
    getScriptFileNames: () => files,
    getScriptVersion: () => "1",
    getScriptSnapshot: (file) => {
      const text = textOf(file) ?? (existsSync(file) ? readFileSync(file, "utf8") : undefined);
      return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
    },
    getCurrentDirectory: () => project.root,
    getCompilationSettings: () => project.options,
    getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
    fileExists: (file) => textOf(file) !== undefined || ts.sys.fileExists(file),
    readFile: (file) => textOf(file) ?? ts.sys.readFile(file),
    directoryExists: (dir) => ts.sys.directoryExists(dir),
    getDirectories: (dir) => ts.sys.getDirectories(dir),
  };
  const service = ts.createLanguageService(host, ts.createDocumentRegistry());
  const identifier = target.declaration.name;
  if (identifier === undefined) return [];
  const locations =
    service.findRenameLocations(abs(target.file), identifier.getStart(), false, false, {
      providePrefixAndSuffixTextForRename: false,
    }) ?? [];
  const known = new Set(project.files);
  return locations.flatMap((location): SymbolReference[] => {
    const path = location.fileName.slice(project.root.length + 1);
    if (!known.has(path)) return [];
    return [
      {
        file: path,
        start: location.textSpan.start,
        end: location.textSpan.start + location.textSpan.length,
        prefixText: location.prefixText ?? "",
        suffixText: location.suffixText ?? "",
      },
    ];
  });
}
