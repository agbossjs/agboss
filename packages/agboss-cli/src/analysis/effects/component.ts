import ts from "typescript";
import type { SourceComponent } from "../components.js";
import type { SourceProject } from "../source-project.js";
import { allowsAmbient, ambientIo, closureOf, usedIoModules } from "./code.js";
import { depsOf, statedEffect, type Dep } from "./declared.js";
import { mcpServerOf } from "./mcp.js";
import { at, isReadOnlyKind, isStep, WRITING, type EffectFinding } from "./model.js";

/**
 * `[effect.ambient-io]` and `[effect.read-only-kind]`: what a tool, an action or a read-only kind
 * does itself — I/O outside an injected service, or a service that writes among its `deps`.
 */

/** A component's own ambient I/O: names and Node I/O modules, through its closure, unless it carries the hatch. */
export function ambientFindings(
  project: SourceProject,
  component: SourceComponent,
): EffectFinding[] {
  if (!isStep(component) && !isReadOnlyKind(component)) return [];
  if (allowsAmbient(component.declaration)) return [];
  const { statements } = closureOf(project, component.declaration);
  const used = [...ambientIo(project, statements), ...usedIoModules(project, statements)];
  if (used.length === 0) return [];
  return [
    {
      code: "effect.ambient-io",
      component,
      ...at(project, component.decoratorNode),
      message: `${component.className} does I/O outside an injected service (${used.join(", ")}), itself or through a helper it imports — move it into a service that declares its effect, or mark it @AllowAmbientEffects({ reason })`,
    },
  ];
}

function projectWritingDep(
  project: SourceProject,
  declaration: ts.Declaration,
  name: string,
): string | undefined {
  if (ts.isClassDeclaration(declaration)) {
    const mcp = mcpServerOf(project, declaration);
    if (mcp !== undefined)
      return !mcp.isMixed && WRITING.has(mcp.effectiveOverall) ? name : undefined;
  }
  const stated = statedEffect(declaration, project);
  return stated !== undefined && WRITING.has(stated) ? name : undefined;
}

/** The name of a dependency that writes (a service, port or token that says so, or the framework's own write stores; a mixed MCP server is checked per call in `writes.ts`). */
export function writingDep(project: SourceProject, dep: Dep): string | undefined {
  if (dep.kind === "framework")
    return dep.name === "Idempotency" || dep.name === "FencedEffectRepository"
      ? dep.name
      : undefined;
  return dep.kind === "project" ? projectWritingDep(project, dep.declaration, dep.name) : undefined;
}

/** Read-only by kind (decision 73): the component injects nothing that writes. */
export function kindFindings(project: SourceProject, component: SourceComponent): EffectFinding[] {
  if (!isReadOnlyKind(component)) return [];
  const writing = depsOf(project, component).flatMap((one) => writingDep(project, one) ?? []);
  if (writing.length === 0) return [];
  return [
    {
      code: "effect.read-only-kind",
      component,
      ...at(project, component.decoratorNode),
      message: `${component.className} is a ${component.decorator}, read-only by kind, but injects ${[...new Set(writing)].join(", ")}, which write — a ${component.decorator} reads`,
    },
  ];
}
