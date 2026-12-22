import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import type { SourceProject } from "../analysis/source-project.js";
import { isOutside } from "../analysis/source-project.js";
import type { ComponentTarget } from "../targets/component-targets.js";
import type { Edit } from "./edits.js";
import type { VirtualWorkspace } from "./virtual-workspace.js";

/**
 * The edits that rename a component's class and every reference to it (#1625), found by the TypeScript language
 * service over the project's files as the workspace holds them (`findRenameLocations`): imports, exports, type
 * positions, decorators, tests, eval suites. Nothing is written.
 */

/** The project files the rename searches: the program's own sources. */
export function renameEdits(
  project: SourceProject,
  workspace: VirtualWorkspace,
  target: ComponentTarget,
  newClassName: string,
): readonly Edit[] {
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
  const where = abs(target.file);
  const locations =
    service.findRenameLocations(where, identifier.getStart(), false, false, {
      providePrefixAndSuffixTextForRename: false,
    }) ?? [];
  const known = new Set(project.files);
  return locations.flatMap((location): Edit[] => {
    const path = location.fileName.slice(project.root.length + 1);
    if (!known.has(path)) return [];
    return [
      {
        file: path,
        start: location.textSpan.start,
        end: location.textSpan.start + location.textSpan.length,
        text: `${location.prefixText ?? ""}${newClassName}${location.suffixText ?? ""}`,
      },
    ];
  });
}
