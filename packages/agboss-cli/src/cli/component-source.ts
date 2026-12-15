import { existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { CommandContext } from "./context.js";
import { componentsOf, isFramework, type SourceComponent } from "../analysis/components.js";
import { reachableFiles } from "../analysis/module-graph.js";
import type { SourceProject } from "../analysis/source-project.js";
import { openProjectSource, reachedInProject } from "./project-source.js";

/**
 * The source of the components an application reaches, read once for every check of the language that
 * reads it (#1651): the statelessness check (#1460) and the effect check (#1459) look at the same
 * components of the same program, so the program is opened, its import graph walked and its components
 * found once per `agboss check`, not once per check.
 */
export interface ComponentSource {
  readonly project: SourceProject;
  /** The project files the application reaches at run time (`reachableFiles` from it). */
  readonly reached: ReadonlySet<string>;
  /** Every component class of the program, reached or not. */
  readonly components: readonly SourceComponent[];
  /** A project path as a problem names it: relative to the command's folder. */
  readonly shown: (file: string) => string;
}

/** The folder of the nearest `package.json` above the file; undefined when there is none. */
function projectRootOf(file: string): string | undefined {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * The component source of the application, or undefined when it has none: no `package.json` above it,
 * or no source it reaches imports the framework. A component's decorator is imported from the framework,
 * so with no such import there is no component and no program is opened — the framework's own fixtures
 * reach its every source, ~1,400 files a program would parse, bind and walk on every `agboss check`.
 */
export function componentSourceOf(
  context: CommandContext,
  applicationFile: string,
): ComponentSource | undefined {
  const root = projectRootOf(applicationFile);
  if (root === undefined) return undefined;
  const start = relative(root, applicationFile).split("\\").join("/");
  if (![...reachedInProject({ root, files: [start] })].some(isFramework)) return undefined;
  const project = openProjectSource({ root, files: [start] });
  return {
    project,
    reached: new Set(reachableFiles(project, start)),
    components: componentsOf(project),
    shown: (file) => relative(context.io.cwd, resolve(root, file)),
  };
}
