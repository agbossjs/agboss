import type { SourceProject } from "../analysis/source-project.js";
import type { ComponentTarget } from "../targets/component-targets.js";
import type { Edit } from "./edits.js";
import { findTargetReferences } from "./symbol-refs.js";
import type { VirtualWorkspace } from "./virtual-workspace.js";

/**
 * The edits that rename a component's class and every reference to it (#1625), found by the TypeScript language
 * service over the project's files as the workspace holds them (`findRenameLocations`). Nothing is written.
 */
export function renameEdits(
  project: SourceProject,
  workspace: VirtualWorkspace,
  target: ComponentTarget,
  newClassName: string,
): readonly Edit[] {
  return findTargetReferences(project, workspace, target).map((ref) => ({
    file: ref.file,
    start: ref.start,
    end: ref.end,
    text: `${ref.prefixText}${newClassName}${ref.suffixText}`,
  }));
}
