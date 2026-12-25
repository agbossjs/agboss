import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import type { SourceProject } from "../analysis/source-project.js";
import { testFilesOf } from "../analysis/test-files.js";
import { applicationPathOf } from "../cli/application-path.js";
import type { CommandContext } from "../cli/context.js";
import { openProjectSource } from "../cli/project-source.js";
import { projectRootOf } from "../test/targets.js";
import { targetsOf, type ComponentTarget } from "../targets/component-targets.js";
import { safeWalk } from "./safe-fs.js";

/** The project a refactor reads (#1625): its root, its files, its source program and the components in it. */

export const isSource = (path: string): boolean => /\.[cm]?tsx?$/u.test(path);

/** Every file of `src/`, `tests/` and `eval-suites/`, project paths; refuses symbolic links. */
export function projectFiles(root: string): readonly string[] {
  return ["src", "tests", "eval-suites"].flatMap((dir) => {
    if (!existsSync(join(root, dir))) return [];
    return safeWalk(root, dir, new Set(["node_modules"]));
  });
}

export interface RefactorProject {
  readonly root: string;
  readonly files: readonly string[];
  readonly project: SourceProject;
  readonly targets: readonly ComponentTarget[];
}

/** The project of the command's working directory, opened with its own tsconfig. */
export function refactorProjectOf(context: CommandContext): RefactorProject {
  const root = projectRootOf(context.io.cwd);
  const app = relative(root, applicationPathOf(context).file);
  const files = projectFiles(root);
  const project = openProjectSource({
    root,
    files: [...new Set([app, ...testFilesOf(root), ...files.filter(isSource)])],
  });
  return { root, files, project, targets: targetsOf(project) };
}
